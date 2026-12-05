"""Shared worker transport. Callers own retries and reconciliation."""

import io
import json
import os
import time
from http.client import HTTPConnection, HTTPSConnection, HTTPException, RemoteDisconnected
from random import uniform
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit


NETWORK_ERRORS = (URLError, TimeoutError, ConnectionError, HTTPException)
IDLE_KEEPALIVE_SECONDS = 20.0
STALE_SOCKET_ERRORS = (RemoteDisconnected, ConnectionResetError, BrokenPipeError)


def is_transient(error, *, retry_rate_limit=True):
    if isinstance(error, HTTPError):
        return (retry_rate_limit and error.code == 429) or 500 <= error.code < 600
    return isinstance(error, NETWORK_ERRORS)


def problem(error):
    return f"HTTP {error.code}" if isinstance(error, HTTPError) else type(error).__name__


def backoff_delay(attempt, *, base=2.0, cap=60.0, jitter=1.5):
    return min(cap, base * (2 ** attempt)) + uniform(0.0, jitter)


class JsonConnection:
    """One keep-alive connection per origin for a synchronous worker."""

    def __init__(self, origin):
        target = urlsplit(origin)
        if (target.scheme not in ("http", "https") or not target.hostname or target.path
                or target.query or target.fragment or target.username is not None):
            raise ValueError("Invalid HTTP origin")
        factory = HTTPSConnection if target.scheme == "https" else HTTPConnection
        self.connection = factory(target.hostname, target.port)
        self._last_used = 0.0

    def request(self, method, path, payload, headers, timeout):
        connection = self.connection
        now = time.monotonic()
        if connection.sock is not None and self._last_used and (now - self._last_used) >= IDLE_KEEPALIVE_SECONDS:
            connection.close()

        body = None if payload is None else json.dumps(payload).encode()
        for attempt in range(2):
            was_reused = connection.sock is not None
            connection.timeout = timeout
            if connection.sock is not None:
                connection.sock.settimeout(timeout)
            try:
                connection.request(method, path, body, headers)
                with connection.getresponse() as response:
                    data = response.read()
                    self._last_used = time.monotonic()
                    if not 200 <= response.status < 300:
                        raise HTTPError("", response.status, "", response.headers, io.BytesIO(data))
            except HTTPError:
                raise
            except STALE_SOCKET_ERRORS as error:
                connection.close()
                self._last_used = 0.0
                # Safely retry an idempotent GET once if an idle keep-alive socket was closed.
                # Never replay ambiguous writes (POST/PATCH).
                if attempt == 0 and was_reused and method == "GET":
                    continue
                raise URLError(type(error).__name__) from None
            except (OSError, HTTPException) as error:
                connection.close()
                self._last_used = 0.0
                # An interrupted write may have committed. The transport never replays it.
                raise URLError(type(error).__name__) from None
            # Let malformed JSON raise ValueError directly instead of masking it as a network error.
            return json.loads(data) if data else None


class Supabase:
    def __init__(self):
        origin = os.environ["SUPABASE_URL"].rstrip("/")
        if urlsplit(origin).scheme != "https":
            raise ValueError("SUPABASE_URL debe ser la dirección HTTPS del proyecto.")
        self.http = JsonConnection(origin)
        key = os.environ["SUPABASE_SECRET_KEY"]
        self.headers = {"apikey": key, "Content-Type": "application/json"}
        if not key.startswith("sb_secret_"):
            self.headers["Authorization"] = f"Bearer {key}"

    def send(self, method, path, payload=None):
        headers = {**self.headers, "Prefer": "return=representation"} if method == "PATCH" else self.headers
        return self.http.request(method, "/rest/v1/" + path, payload, headers, timeout=15)

    def rpc(self, name, payload=None):
        return self.send("POST", "rpc/" + name, payload or {})
