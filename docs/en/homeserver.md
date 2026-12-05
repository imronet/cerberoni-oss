<img src="../../public/cerberoni-192.png" width="48" height="48" alt="" />

[Español](../homeserver.md) · **English**

# The Homeserver Side (*The Beast*)

Technical and operational guide for the execution plane: target hardware, Docker and `systemd` services, serialized global slot, history synchronization, and scoped SSH boundaries.

- **Hardware:** Intel Pentium N3530 (4 cores / 4 threads, ~8 GB RAM, 7.5W TDP), Ubuntu 24.04 LTS, 2.4 GHz Wi-Fi.
- **Network rule:** strictly **outbound HTTPS** traffic to Supabase. Local helper services (Apple Music wrapper and Telegram Bot API) bind exclusively to `127.0.0.1`.

---

## Service map

```mermaid
flowchart LR
    S[(Supabase · HTTPS)]

    subgraph B[The Beast · Ubuntu 24.04]
        M[agent-worker · Docker]
        F[homelab-music-worker · systemd]
        T[cerberoni-telegram-worker · systemd]
        Y[cerberoni-muse-sync.timer · systemd]
        W["homelab-music-wrapper · 127.0.0.1:12340"]
        API["cerberoni-telegram-api · 127.0.0.1:8082"]
        STG["/home/cerberoni-delivery/job-id"]
    end

    M <-->|Independent Media queue| S
    F <-->|Music Single Global Slot| S
    T <-->|Independent Telegram queue| S
    Y <-->|Jellyfin 1 min / LB 15 min| S

    M --> ARR[Seerr · Radarr · Sonarr · qBittorrent]
    F --> W
    F --> STG
    STG --> T
    T --> API
    Y --> LB[ListenBrainz API]
    Y --> JF[Jellyfin API]
```

| Service | Runtime | Reference code | Responsibility |
| --- | --- | --- | --- |
| **Media** (`agent-worker`) | Docker Compose (`/opt/stacks/agent-worker`) | [`server/auth/worker.py`](../../server/auth/worker.py), [`library_actions.py`](../../server/auth/library_actions.py), [`permissions.py`](../../server/auth/permissions.py) | Claims `public.jobs`, re-verifies permissions, and operates Seerr, Radarr, Sonarr, and qBittorrent. Executes unified signed deletions with deterministic `downloadId` correlation, `shared_pack` protection, and immediate Supabase pruning (`cinema_prune_jellyfin_item`). |
| **The Forge / The Muse** (`cerberoni-muse-sync`) | `systemd` (isolated timer) | [`muse_sync.py`](../../server/music/muse_sync.py), [`music_conversion.py`](../../server/music/music_conversion.py) | Syncs listening history from ListenBrainz and provides generic local FFmpeg transcoding (`-threads 1`), verifying every track with `ffprobe`. |
| **The Courier** (`cerberoni-telegram-worker`) | `systemd` (isolated user) | [`telegram_worker.py`](../../server/telegram/telegram_worker.py), [`telegram_presentation.py`](../../server/telegram/telegram_presentation.py), [`delivery_files.py`](../../server/music/delivery_files.py) | Re-verifies linked destination (`worker_telegram_destination`) before every send, presents cover metadata, sends local M4A/MP3 files as playable audio and other formats as document via local Bot API (`127.0.0.1:8082`), persists receipts, and cleans staging. |
| **Sync** (`cerberoni-muse-sync.timer`) | `systemd` timer + service | [`muse_sync.py`](../../server/music/muse_sync.py), [`cerberoni-muse-sync.timer`](../../server/music/cerberoni-muse-sync.timer) | Syncs recent listens from **ListenBrainz** (The Muse, every 15 min) and the full paginated **Jellyfin** library (watched and unwatched, with `sync_token` pruning and 1-minute SHA-256 fingerprint checks to skip unchanged Supabase writes). |

---

## Music Single Global Slot, local parallelism & resilience

The shared global serialized turn across all users (`homelab_private.try_start_music_job()`, transactional advisory lock `pg_try_advisory_xact_lock(918202, 2)` in [`06-music-only-single-slot.sql`](../../server/security/06-music-only-single-slot.sql)) applies **exclusively to The Forge (`public.music_jobs`)** so FFmpeg and local resources are never saturated. **Media** (`public.jobs`: disk, search, library), **The Courier** (serialized only among Telegram deliveries via `pg_advisory_xact_lock(724031, 1)`), and local **Jellyfin sync** run in parallel without being blocked by Music or long artificial cooldowns.

- **Transient vs. permanent failures:** workers distinguish Wi-Fi drops, DNS glitches, timeouts, and HTTP `429`/`5xx` (bounded exponential backoff + jitter) from `4xx`, revoked permissions, or corrupt media (clean failure and immediate slot release).
- **Safe Telegram delivery:** each job stages files under `/home/cerberoni-delivery/<job-id>`. Interrupted deliveries resume using persisted receipts without duplicating tracks. If local cleanup fails after delivery confirmation, `worker_defer_telegram_cleanup` releases the slot and retries cleanup separately.
- **Strict destination check:** The Courier calls `destination()` before the presentation card and before every file; unlinking Telegram or revoking permission stops delivery immediately.

---

## Media in Docker (`/opt/stacks/agent-worker`)

**BE v1.12.1 rollout.** Apply [Jellyfin finalization](../../server/cinema/10-jellyfin-sync-finalization.sql) before deploying Muse. Partial batches invalidate the previous fingerprint. The final batch records watch history, prunes the catalog, and publishes the fingerprint in one transaction. The first scan after rollout revalidates the full catalog. The [SQL cleanup](../../server/security/07-redundant-index-and-wrappers.sql) checks the index and installed references before dropping redundant objects.

Music keeps the terminal outcome in its state directory until Supabase confirms it. Media retains the pending outcome across reconnects and retries only the write. Telegram reconciles interrupted claims and revalidates the destination on send retries. Update Media through the Docker workflow in this section. Use the [deployment whitelist](../../.agents/rules/pentium-workers.md) for the flat Music, Telegram, and Muse ZIPs.

Media worker code in [`server/auth/`](../../server/auth/) (`worker.py`, `library_actions.py`, `permissions.py`) integrates poster extraction, log sanitization, configurable mount resolution (`DISK_USAGE_PATH` / `LIBRARY_MEDIA_ROOT` / `QBIT_DOWNLOAD_ROOT`), and unified Media + qBittorrent deletion (with immediate Supabase pruning and optional Jellyfin refresh if `JELLYFIN_URL` and `JELLYFIN_API_KEY` are set in `.env`). Container templates live in [`server/media/`](../../server/media/).

To build the image cleanly from the repository root without touching the live installation:

```bash
docker build -f server/media/Dockerfile -t cerberoni-media-worker .
```

Health check on server:

```bash
cd /opt/stacks/agent-worker
docker compose ps
docker logs --tail 20 agent-worker
```

---

## The Forge, The Courier & Sync (`systemd`)

- **Initial setup & hardening:** see [`server/security/LEEME.txt`](../../server/security/LEEME.txt) (homelab and home-network hardening) and [`server/telegram/LEEME.txt`](../../server/telegram/LEEME.txt) (local Bot API and rollback).
- **Updating The Forge & The Courier:** use the flat ZIP deployment protocol (`sudo /usr/local/sbin/cerberoni-workers deploy music` / `deploy telegram`) or [`server/telegram/install.sh`](../../server/telegram/install.sh) when updating hardened `systemd` units (`MemoryMax`, `CPUQuota`, `TasksMax`).
- **Updating Sync (ListenBrainz + Jellyfin):** run `sudo bash server/music/install_muse_sync.sh`. Reads `/etc/cerberoni/music.env` for Supabase and supports `/etc/cerberoni/jellyfin.env` (`EnvironmentFile=-/etc/cerberoni/jellyfin.env`, mode `0600`) to isolate `JELLYFIN_URL` and `JELLYFIN_API_KEY` from Music and Telegram.

Quick health checks:

```bash
systemctl is-active homelab-music-wrapper homelab-music-worker
systemctl is-active cerberoni-telegram-api cerberoni-telegram-worker
systemctl list-timers cerberoni-muse-sync.timer
sudo journalctl -u cerberoni-telegram-worker -n 20 --no-pager
sudo journalctl -u cerberoni-muse-sync.service -n 20 --no-pager
```

---

## Scoped remote SSH operations

From the development workstation, all inspection and operations on *The Beast* use strictly two preconfigured SSH aliases outside the repository (LAN IPs, SSH keys, and `.env` are never committed):

| SSH alias | Scope | Allowed commands |
| --- | --- | --- |
| `ssh cerberoni-ag-inspect` | Read-only (server-enforced) | File sizes and SHA-256 digests of the Media worker. |
| `ssh cerberoni-ag-ops` | Strict whitelist in `sudo /usr/local/sbin/cerberoni-workers` | `status`, `logs {music\|telegram\|muse}`, and `deploy {music\|telegram\|muse}`. |

**Deployment rule:** every `deploy` on *The Beast* requires explicit owner confirmation beforehand and `status` + `logs` verification immediately afterward. Never read `.env` or `~/.ssh` and never touch `/DATA`.

[CERBERONI Architecture](architecture.md) · [Listening History & Discovery](muse-listening-history.md) · [QA Guide](qa.md)
