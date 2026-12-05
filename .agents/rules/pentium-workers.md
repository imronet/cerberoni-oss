---
trigger: glob
globs: "server/**/*.py, server/**/*.sh, server/**/*.service, server/**/*.timer, server/media/*"
description: "Restricciones de hardware Pentium N3530, Single Global Slot de Música, paralelismo local y reglas de seguridad para workers del homeserver."
---

# Reglas para workers y scripts del homeserver (Pentium N3530)

## Restricciones de hardware y red (The Beast)

- Hardware objetivo: Intel Pentium N3530 (4 núcleos / 4 hilos, ~8 GB RAM, 7.5W TDP) con Ubuntu 24.04 y Wi-Fi 2.4 GHz modesto.
- Priorizar ejecución conservadora y predecible sin pools de hilos agresivos ni pipelines intensivos en RAM. La serialización global estricta (un trabajo a la vez entre todos los usuarios) aplica exclusivamente a trabajos de procesamiento de audio (The Forge) para no saturar FFmpeg ni los recursos locales; las operaciones locales livianas (Media, consulta de disco, biblioteca, sincronización de Jellyfin) y entregas de Telegram pueden ejecutarse en paralelo.
- Los workers se comunican exclusivamente por HTTPS saliente hacia Supabase. Los servicios auxiliares locales (wrapper de Apple Music en `127.0.0.1:12340` y Telegram Bot API en `127.0.0.1:8082`) deben permanecer enlazados solo a loopback.

## Single Global Slot de Música, paralelismo local y recuperación

- Preservar el **Single Global Slot exclusivo para The Forge (`homelab-music-worker`)** en Supabase (`homelab_private.try_start_music_job()` con `pg_try_advisory_xact_lock(918202, 2)` en `server/security/06-music-only-single-slot.sql`). Nunca ejecutar dos pedidos de `public.music_jobs` simultáneamente.
- **Media (`agent-worker`) y The Courier (`cerberoni-telegram-worker`) operan en paralelo a The Forge:** `public.claim_next_job()` reclama trabajos de Media/Disco/Biblioteca de forma independiente y `public.worker_claim_telegram_delivery()` serializa únicamente entregas de Telegram entre sí (`pg_advisory_xact_lock(724031, 1)`). Evitar cooldowns largos en operaciones puramente locales en LAN (disco, biblioteca, sincronización de Jellyfin).
- Evitar bloquear el turno indefinidamente:
  - Clasificar errores **transitorios** (red, DNS, timeouts, HTTP 429/5xx) frente a errores **permanentes** (permiso revocado, entrada inválida, archivo corrupto o ausente, tamaño excedido, destino inválido).
  - Usar reintentos acotados con backoff exponencial y jitter para errores transitorios; fallar con estado limpio y liberar el turno ante errores permanentes.
  - Mantener recuperación y reconciliación seguras tras caídas o reinicios (reutilización de acuses guardados en Telegram, diferimiento de limpieza local mediante `worker_defer_telegram_cleanup` sin reenviar archivos entregados, idempotencia al reportar finalización).

## Subprocesos, FFmpeg/FFprobe y manejo de archivos

- Ejecutar subprocesos (`ffmpeg`, `ffprobe` y comandos externos) siempre con lista de argumentos (sin `shell=True`), `stdin=subprocess.DEVNULL`, rutas validadas y `timeout` explícito.
- En conversiones de audio (`server/music/music_conversion.py`):
  - Conservar límites de CPU (`-threads 1`, `-filter_threads 1`) y `-protocol_whitelist file,pipe`.
  - Verificar espacio libre en disco antes y después de cada pista y validar la salida con `ffprobe` (códec, duración, propiedades lossless) antes de publicar el resultado de forma atómica.
- Aislar archivos intermedios con directorios temporales (`TemporaryDirectory`) y garantizar su limpieza tanto en éxito como en error. Comprobar que no existan symlinks ni enlaces duros inseguros (`is_symlink`, `regular_file`) antes de leer o eliminar carpetas.

## The Courier (Telegram) y Sync (`cerberoni-muse-sync.timer`)

- Conservar la verificación de destino vinculado (`destination()` -> RPC `worker_telegram_destination`) antes de cada envío (presentación del álbum y cada archivo individual). Si la cuenta se desvincula o pierde permisos a mitad de un envío, detener la entrega de inmediato.
- Eliminar `/home/cerberoni-delivery/<job-id>` y el archivo de acuses solo después de confirmar en Supabase que Telegram aceptó todos los archivos.
- En `server/music/muse_sync.py` (`cerberoni-muse-sync.timer`), mantener estrictamente HTTPS saliente con `timeout` explícito tanto para ListenBrainz (The Muse) como para Jellyfin (The Cinema), leyendo claves de Supabase desde `/etc/cerberoni/music.env` y admitiendo aislamiento de `JELLYFIN_URL`/`JELLYFIN_API_KEY` en `/etc/cerberoni/jellyfin.env` (`EnvironmentFile=-/etc/cerberoni/jellyfin.env`) sin exponer credenciales ni fallar el temporizador completo ante cortes transitorios de una fuente.

## Acceso SSH acotado y operación en The Beast

El acceso operativo hacia el homeserver se realiza únicamente mediante dos alias SSH preconfigurados en la máquina local (sin guardar IPs de LAN, llaves ni secretos en el repositorio):

1. `ssh cerberoni-ag-inspect`
   - Alias de solo lectura bloqueado del lado del servidor en `/home/<homelab-user>/.ssh/cerberoni-inspect.py`.
   - Usar para verificar tamaños de archivos desplegados y huellas SHA-256 del worker de Media.
2. `ssh cerberoni-ag-ops`
   - Alias operativo para diagnóstico de workers y mantenimiento en lista blanca.
   - El `sudo` sin contraseña en el servidor está restringido estrictamente a estos siete subcomandos exactos:
     - `sudo /usr/local/sbin/cerberoni-workers status`
     - `sudo /usr/local/sbin/cerberoni-workers logs music`
     - `sudo /usr/local/sbin/cerberoni-workers logs telegram`
     - `sudo /usr/local/sbin/cerberoni-workers logs muse`
     - `sudo /usr/local/sbin/cerberoni-workers deploy music`
     - `sudo /usr/local/sbin/cerberoni-workers deploy telegram`
     - `sudo /usr/local/sbin/cerberoni-workers deploy muse`

### Protocolo obligatorio para `cerberoni-workers deploy`

`/usr/local/sbin/cerberoni-workers deploy WORKER` **lee un archivo `.zip` plano desde `stdin` binario** (`cerberoni-workers deploy WORKER < release.zip`). Invocar `deploy` sin alimentar `stdin` deja el comando bloqueado esperando EOF.

- **Contrato del ZIP validado en servidor:**
  - Tamaño máximo del ZIP: **8 MB** (máximo **1 MB por archivo**).
  - Nombres planos en la raíz del ZIP (sin subdirectorios), sintaxis Python válida (`compile()`), y todos los archivos incluidos deben existir previamente en el directorio destino.
- **Archivos en lista blanca por worker:**
  - `music`: `music_worker.py`, `run_music.py`, `music_conversion.py`, `delivery_files.py`, `supabase_client.py`
  - `telegram`: `telegram_worker.py`, `telegram_presentation.py`, `telegram_api.py`, `delivery_files.py`, `supabase_client.py`
  - `muse`: `muse_sync.py`, `supabase_client.py`
- **Flujo en servidor (`deploy muse`):** detiene `cerberoni-muse-sync.timer`, reemplaza archivos de forma atómica (con respaldo en `/var/backups/cerberoni-*` y rollback automático ante fallo), ejecuta `cerberoni-muse-sync.service` una vez de inmediato y reinicia el timer.
- **Envío binario en Windows:** usar `python -c` con `subprocess.run(['ssh', 'cerberoni-ag-ops', 'sudo /usr/local/sbin/cerberoni-workers deploy <worker>'], input=zip_bytes, ...)` o `cmd /c "... < release.zip"`. **Nunca** pasar bytes ZIP por tuberías de texto de PowerShell (`Get-Content ... | ssh ...`), y eliminar siempre el ZIP temporal al terminar.

### Límites operativos estrictos en The Beast

- Nunca leer ni imprimir archivos `.env`, credenciales, claves API, contenido de `~/.ssh` ni datos privados de usuarios en el homeserver.
- Nunca modificar ni eliminar archivos bajo `/DATA`.
- Nunca intentar comandos `sudo` arbitrarios fuera de los subcomandos en lista blanca de `/usr/local/sbin/cerberoni-workers`.
- Tratar siempre cualquier `deploy` como acción de producción: esperar confirmación explícita del propietario antes de ejecutar `deploy`, y verificar `status` y `logs` inmediatamente después.

## Updaters, pruebas ISTQB e higiene

- **Delete-on-replace:** mantener una única fuente de verdad por worker (`server/auth/` para Media, `server/music/` para Música/Sync, `server/telegram/` para Telegram, `server/security/` para unidades endurecidas de Música). Nunca dejar copias muertas ni instaladores de un solo uso tras reemplazarlos; las pruebas de `server/library/test_*.py` deben importar siempre los módulos productivos en `server/auth/`.
- **Pruebas ISTQB:** cubrir particiones de equivalencia, valores límite (timeouts, cuotas de disco, formatos parciales, sockets keep-alive cerrados, JSON malformado) y flujos de riesgo sin llamadas reales a APIs de pago.
- Redactar estrictamente los logs: nunca imprimir tokens de Supabase, secretos del Bot API, credenciales de Seerr/qBittorrent, payloads privados ni datos personales.
- Preservar UTF-8 estricto (cero `?` corruptos) y cero emojis en código Python, scripts Bash, unidades `systemd`, comentarios o salidas de log.
