"""Client for the official Telegram Bot API server on loopback."""

import json
import re
from urllib.error import HTTPError
from urllib.parse import urlsplit

from supabase_client import JsonConnection


LOCAL_API = "http://127.0.0.1:8082"
CLOUD_API = "https://api.telegram.org"
MAX_DOCUMENT = 2_000_000_000


class TelegramError(Exception):
    def __init__(self, code, retry_after=0):
        super().__init__(f"Telegram {code}")
        self.code = code
        self.retry_after = retry_after


class TelegramAPI:
    def __init__(self, token, endpoint=LOCAL_API, *, allow_cloud_logout=False):
        if not re.fullmatch(r"[0-9]+:[A-Za-z0-9_-]{25,}", token):
            raise ValueError("Token de Telegram inválido")
        self._logout_only = False
        if allow_cloud_logout and endpoint == CLOUD_API:
            self._logout_only = True
        elif urlsplit(endpoint).hostname not in ("127.0.0.1", "::1"):
            raise ValueError("Telegram Bot API must use loopback")
        self.path = f"/bot{token}/"
        self.http = JsonConnection(endpoint)

    @classmethod
    def cloud_logout(cls, token):
        return cls(token, endpoint=CLOUD_API, allow_cloud_logout=True).call("logOut")

    def call(self, method, payload=None, timeout=15):
        if self._logout_only and method != "logOut":
            raise ValueError("Cloud Telegram endpoint is restricted to logOut")
        try:
            body = self.http.request("POST", self.path + method, payload or {},
                                     {"Content-Type": "application/json"}, timeout)
        except HTTPError as error:
            with error:
                try:
                    body = json.load(error)
                except (OSError, ValueError):
                    raise TelegramError(error.code) from None
        except (OSError, ValueError):
            raise TelegramError("connection") from None
        if not isinstance(body, dict) or body.get("ok") is not True:
            if isinstance(body, dict):
                params = body.get("parameters")
                retry = params.get("retry_after") if isinstance(params, dict) else None
                code = body.get("error_code")
                raise TelegramError(code if type(code) is int else "response", retry if type(retry) is int else 0)
            raise TelegramError("response")
        return body.get("result")
