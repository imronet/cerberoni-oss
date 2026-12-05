<img src="../public/cerberoni-192.png" width="48" height="48" alt="" />

**Español** · [English](en/homeserver.md)

# El lado del homeserver (*The Beast*)

Guía técnica y operativa del plano de ejecución: hardware objetivo, servicios Docker y `systemd`, turno global serializado, sincronización de historial y límites de operación por SSH.

- **Hardware:** Intel Pentium N3530 (4 núcleos / 4 hilos, ~8 GB RAM, 7.5W TDP), Ubuntu 24.04 LTS, Wi-Fi 2.4 GHz.
- **Principio de red:** tráfico estrictamente **HTTPS saliente** hacia Supabase. Los servicios locales auxiliares (wrapper de Apple Music y Telegram Bot API) escuchan únicamente en `127.0.0.1`.

---

## Mapa de servicios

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

    M <-->|Cola independiente Media| S
    F <-->|Single Global Slot Musica| S
    T <-->|Cola independiente Telegram| S
    Y <-->|Jellyfin 1 min / LB 15 min| S

    M --> ARR[Seerr · Radarr · Sonarr · qBittorrent]
    F --> W
    F --> STG
    STG --> T
    T --> API
    Y --> LB[ListenBrainz API]
    Y --> JF[Jellyfin API]
```

| Servicio | Runtime | Código de referencia | Qué hace |
| --- | --- | --- | --- |
| **Media** (`agent-worker`) | Docker Compose (`/opt/stacks/agent-worker`) | [`server/auth/worker.py`](../server/auth/worker.py), [`library_actions.py`](../server/auth/library_actions.py), [`permissions.py`](../server/auth/permissions.py) | Reclama `public.jobs`, revalida permisos y opera Seerr, Radarr, Sonarr y qBittorrent. Ejecuta borrados unificados con correlación determinista (`downloadId`), protección `shared_pack`, firma HMAC y poda inmediata en Supabase (`cinema_prune_jellyfin_item`). |
| **The Forge / The Muse** (`cerberoni-muse-sync`) | `systemd` (timer aislado) | [`muse_sync.py`](../server/music/muse_sync.py), [`music_conversion.py`](../server/music/music_conversion.py) | Sincroniza el historial de escucha desde ListenBrainz y provee transcodificación local genérica con FFmpeg (`-threads 1`) validando cada pista con `ffprobe`. |
| **The Courier** (`cerberoni-telegram-worker`) | `systemd` (usuario aislado) | [`telegram_worker.py`](../server/telegram/telegram_worker.py), [`telegram_presentation.py`](../server/telegram/telegram_presentation.py), [`delivery_files.py`](../server/music/delivery_files.py) | Revalida el destino vinculado (`worker_telegram_destination`) antes de cada envío, presenta portada, envía archivos locales M4A/MP3 como audio y otros formatos como documento vía Bot API (`127.0.0.1:8082`), guarda acuses y limpia staging. |
| **Sync** (`cerberoni-muse-sync.timer`) | `systemd` timer + service | [`muse_sync.py`](../server/music/muse_sync.py), [`cerberoni-muse-sync.timer`](../server/music/cerberoni-muse-sync.timer) | Sincroniza escuchas recientes de **ListenBrainz** (The Muse, cada 15 min) y la biblioteca completa paginada de **Jellyfin** (vistos y sin ver, con poda por `sync_token` y huella SHA-256 cada 1 min para evitar escrituras redundantes en Supabase). |

---

## Single Global Slot de Música, paralelismo local y resiliencia

El turno global serializado entre todos los usuarios (`homelab_private.try_start_music_job()`, lock transaccional `pg_try_advisory_xact_lock(918202, 2)` en [`06-music-only-single-slot.sql`](../server/security/06-music-only-single-slot.sql)) aplica **exclusivamente a The Forge (`public.music_jobs`)** para no saturar FFmpeg ni los recursos locales. **Media** (`public.jobs`: disco, búsquedas, biblioteca), **The Courier** (serializado solo entre entregas de Telegram mediante `pg_advisory_xact_lock(724031, 1)`) y **Jellyfin sync** operan en paralelo sin bloquearse por Música ni imponer cooldowns largos artificiales.

- **Errores transitorios vs. permanentes:** los workers distinguen cortes de Wi-Fi, DNS, timeouts y HTTP `429`/`5xx` (reintento acotado con backoff exponencial + jitter) de errores `4xx`, permisos revocados o archivos corruptos (fallo limpio y liberación inmediata del turno).
- **Entrega segura en Telegram:** cada pedido usa `/home/cerberoni-delivery/<job-id>`. Si se interrumpe a mitad de entrega, los reintentos reutilizan los acuses guardados sin duplicar pistas. Si falla la limpieza local después de confirmar envío, `worker_defer_telegram_cleanup` libera el turno y reintenta solo la limpieza.
- **Verificación estricta de destino:** The Courier ejecuta `destination()` antes de la presentación y antes de cada archivo; si la persona desvincula Telegram o pierde acceso, la entrega se detiene al instante.

---

## Media en Docker (`/opt/stacks/agent-worker`)

**Actualización BE v1.12.1.** Aplica [la finalización de Jellyfin](../server/cinema/10-jellyfin-sync-finalization.sql) antes de desplegar Muse. Los lotes parciales invalidan la huella anterior. El lote final registra historial, poda el catálogo y publica la huella en una sola transacción. El primer escaneo tras el despliegue vuelve a validar el catálogo completo. [La limpieza SQL](../server/security/07-redundant-index-and-wrappers.sql) comprueba el índice y las referencias instaladas antes de quitar los objetos redundantes.

Música conserva el resultado terminal en su directorio de estado hasta confirmarlo en Supabase. Media conserva el resultado pendiente durante reconexiones y reintenta únicamente su publicación. Telegram reconcilia reclamos interrumpidos y revalida el destino también al reintentar un envío. Para actualizar Media, usa el flujo de Docker de esta sección. Los ZIP planos de Música, Telegram y Muse usan las listas del [protocolo de despliegue](../.agents/rules/pentium-workers.md).

El código de Media en [`server/auth/`](../server/auth/) (`worker.py`, `library_actions.py`, `permissions.py`) ya integra extracción de pósters, sanitización de logs, lectura configurable de montaje (`DISK_USAGE_PATH` / `LIBRARY_MEDIA_ROOT` / `QBIT_DOWNLOAD_ROOT`) y borrado unificado Media + qBittorrent (con poda inmediata en Supabase y refresh opcional de Jellyfin si se definen `JELLYFIN_URL` y `JELLYFIN_API_KEY` en `.env`). Las plantillas de contenedor viven en [`server/media/`](../server/media/).

Para construir la imagen desde la raíz del repositorio sin tocar la instalación actual:

```bash
docker build -f server/media/Dockerfile -t cerberoni-media-worker .
```

Comprobación en servidor:

```bash
cd /opt/stacks/agent-worker
docker compose ps
docker logs --tail 20 agent-worker
```

---

## The Forge, The Courier y Sync (`systemd`)

- **Instalación inicial y endurecimiento:** consulta [`server/security/LEEME.txt`](../server/security/LEEME.txt) (endurecimiento del homelab y red doméstica) y [`server/telegram/LEEME.txt`](../server/telegram/LEEME.txt) (Bot API local y reversión).
- **Actualización de The Forge y The Courier:** usa el despliegue por ZIP plano (`sudo /usr/local/sbin/cerberoni-workers deploy music` / `deploy telegram`) o [`server/telegram/install.sh`](../server/telegram/install.sh) al actualizar unidades `systemd` (que incluyen `MemoryMax`, `CPUQuota` y `TasksMax`).
- **Actualización del sincronizador (ListenBrainz + Jellyfin):** ejecuta `sudo bash server/music/install_muse_sync.sh`. Lee `/etc/cerberoni/music.env` para Supabase y admite `/etc/cerberoni/jellyfin.env` (`EnvironmentFile=-/etc/cerberoni/jellyfin.env`, modo `0600`) para aislar `JELLYFIN_URL` y `JELLYFIN_API_KEY` de Música y Telegram.

Comprobación rápida de salud:

```bash
systemctl is-active homelab-music-wrapper homelab-music-worker
systemctl is-active cerberoni-telegram-api cerberoni-telegram-worker
systemctl list-timers cerberoni-muse-sync.timer
sudo journalctl -u cerberoni-telegram-worker -n 20 --no-pager
sudo journalctl -u cerberoni-muse-sync.service -n 20 --no-pager
```

---

## Operación remota acotada por SSH

Desde la máquina de desarrollo, toda inspección u operación sobre *The Beast* usa exclusivamente dos alias preconfigurados fuera del repositorio (nunca se guardan IPs de LAN, llaves SSH ni `.env` en Git):

| Alias SSH | Alcance | Qué permite |
| --- | --- | --- |
| `ssh cerberoni-ag-inspect` | Solo lectura (forzado en servidor) | Tamaños y huellas SHA-256 del worker de Media. |
| `ssh cerberoni-ag-ops` | Lista blanca estricta en `sudo /usr/local/sbin/cerberoni-workers` | `status`, `logs {music\|telegram\|muse}` y `deploy {music\|telegram\|muse}`. |

**Regla de despliegue:** todo `deploy` sobre *The Beast* se ejecuta solo tras confirmación explícita del propietario, seguido siempre de verificación de `status` y `logs`. Nunca se leen `.env` ni `~/.ssh` y nunca se toca `/DATA`.

[Arquitectura de CERBERONI](architecture.md) · [Historial y Descubrimiento](muse-listening-history.md) · [Guía de QA](qa.md)
