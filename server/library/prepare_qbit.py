#!/usr/bin/env python3
"""Start the existing qBittorrent container, then stop all transfers via its API.

On any failure or interruption, stop the container again. No torrent is deleted.
"""
import json
import subprocess
import sys

CHECK = '''
import json, time
from library_actions import Qbit, LibraryError
client = None
deadline = time.monotonic() + 25
try:
    while client is None:
        try:
            client = Qbit.from_environment()
        except LibraryError as error:
            if str(error).startswith("No se pudo conectar") and time.monotonic() < deadline:
                time.sleep(1)
            else:
                raise
    client.stop_all()
    for attempt in range(20):
        torrents = client.torrents()
        stopped = all(str(t.get("state", "")).startswith(("paused", "stopped")) or t.get("state") in ("error", "missingFiles") for t in torrents)
        if stopped:
            print(json.dumps({"ready": True, "torrents": len(torrents)}))
            break
        time.sleep(0.5)
    else:
        raise LibraryError("No se confirmó la pausa de todas las transferencias.")
except LibraryError as error:
    print(json.dumps({"ready": False, "error": str(error)}))
    raise SystemExit(1)
except Exception:
    print(json.dumps({"ready": False, "error": "No se pudo verificar qBittorrent."}))
    raise SystemExit(1)
finally:
    if client:
        client.close()
'''


def main():
    ready = False
    try:
        print('Starting qBittorrent and stopping transfers. Please wait...')
        subprocess.run(['docker', 'start', 'qbittorrent'], check=True, capture_output=True, text=True, timeout=30)
        result = subprocess.run(['docker', 'exec', 'agent-worker', 'python', '-c', CHECK], capture_output=True, text=True, timeout=50)
        report = json.loads(result.stdout.strip())
        ready = result.returncode == 0 and report.get('ready') is True
        if not ready:
            print(report.get('error', 'Verification failed.'))
            return 1
        print('qBittorrent is accessible with all ' + str(report['torrents']) + ' transfers stopped.')
        print('No torrent or media file was deleted. Transfers will remain stopped until you resume them.')
        return 0
    except (Exception, KeyboardInterrupt):
        print('Could not verify the stopped transfers.')
        return 1
    finally:
        if not ready:
            try:
                stopped = subprocess.run(['docker', 'stop', 'qbittorrent'], capture_output=True, timeout=40)
                print('qBittorrent container stopped again.' if stopped.returncode == 0 else 'Could not stop qBittorrent. Run: docker stop qbittorrent')
            except Exception:
                print('Could not stop qBittorrent. Run: docker stop qbittorrent')


if __name__ == '__main__':
    sys.exit(main())
