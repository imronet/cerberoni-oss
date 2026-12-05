<img src="../public/cerberoni-192.png" width="48" height="48" alt="" />

**Español** · [English](en/qa.md)

# Guía de QA y Activación Operativa

Checklist de validación antes y después de cada Pull Request, junto con las guías de activación de **AI Monitor** y **Step-up MFA (AAL2)**.

---

## 1. Validación automatizada

Antes de mergear cambios de frontend o librerías compartidas:

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm qa:export-csv -- --check
```

Para generar un reporte JUnit XML o exportar la matriz de trazabilidad ISTQB ([`docs/qa/test-traceability-matrix.md`](qa/test-traceability-matrix.md)) a CSV compatible con Jira/Xray:

```bash
pnpm test:junit
pnpm qa:export-csv -- --out qa-traceability.csv
```

Para cambios en workers Python del homeserver (`server/music/` y `server/library/`):

```bash
python -m unittest discover -s server/music -p "test_*.py"
python -m unittest discover -s server/library -p "test_*.py"
```

En PRs de frontend revisa también el **Preview de Vercel** en escritorio (`1440p` / `1080p`) y móvil (`<= 760px`).

---

## 2. Checklist manual por módulo

Empieza por lo que cambió en el PR usando una cuenta autorizada (y contenido prescindible para pruebas de borrado o descarga):

| Área | Qué probar | Qué debes ver |
| --- | --- | --- |
| **Login y permisos** | Inicia sesión con Google en ventana privada con propietario e invitado. | Cada cuenta ve solo sus módulos y acciones autorizadas; los controles no permitidos no se muestran o bloquean también en SQL. |
| **The Gate (Chat)** | Pide recomendaciones con filtro ("películas de comedia de 2025"), sigue el hilo ("parecidas a la cuarta"), pide lanzamientos de un artista y crea/elimina un hilo desde el icono junto a `+`. | Respuestas fundamentadas sin saludos repetidos, seguimiento ordinal correcto, sin huecos negros en conversaciones cortas y borrado limpio del hilo seleccionado. |
| **The Cinema (Explorar y Biblioteca)** | Busca un título, revisa **Tu cine** (Jellyfin + Letterboxd), prueba **Descubre cine** incluyendo **De tu biblioteca** (`Todo \| Películas \| Series`) y abre una revisión de borrado en **Biblioteca**. | Breadcrumb completo (`CERBERONI > The Cinema > Explorar / Biblioteca`), títulos sin ver de Jellyfin sin botón de pedir en **De tu biblioteca**, tarjetas derechas a su altura natural sin cortes, borrado bloqueado hasta escribir el título exacto y torrents asociados con toggle, estimación hardlink-aware y badge de `Paquete compartido` cuando aplique. |
| **The Muse (Música)** | Busca una canción por título y artista, reproduce la muestra de 30 s y verifica la consulta por enlace directo. Mezcla Quick y Curated en **Descubre música**. | Hasta cuatro resultados del catálogo público y cinco recomendaciones cuando hay suficientes coincidencias. Elegir un resultado muestra metadatos y enlace sin descargas automáticas. |
| **The Courier (Telegram)** | Envía una entrega local de prueba a tu Telegram vinculado y revisa estado en **The Archive**. | Carátula con ficha, MP3/M4A como audio reproducible, otros formatos como archivo y limpieza confirmada del directorio temporal. |
| **The Archive (Actividad)** | Alterna `Todo \| Cine \| Música \| Consultas`, filtra por estado y expande una fila. | Las consultas de disco, biblioteca y revisión aparecen en Consultas desde la primera página. Cine y Música muestran pedidos. |
| **Card Engine y Mythic Signal 02** | Revisa escritorio (sidebar abierto y colapsado) y móvil (drawer, tarjetas plegables, `+` y `Esc`). | Cruce exacto sin escalón entre header del sidebar y topbar (`58px`), composer acotado a la columna izquierda en escritorio, botón submit hueso unificado, scrollbar delgado oscuro y retorno de foco tras cerrar `+`. |
| **The Throne (Admin + 2FA)** | Abre **Ajustes → Administración** con sesión recién iniciada y prueba invitados, limpieza y AI Monitor. | Solicita código TOTP de 6 dígitos (`AAL2`) antes de mostrar Administración; tarjetas unificadas en `#111111`; The Garden sigue operando sin exigir segundo factor. |

### Catálogo y muestras de Apple Music

1. Aplica [`14-apple-music-search-quota.sql`](../server/music/14-apple-music-search-quota.sql) en el Supabase que usa Preview. Con una cuenta autorizada, verifica que la solicitud 11 en un minuto recibe el mensaje de cuota y que otra cuenta puede buscar. Verifica que una cuenta sin permiso recibe `403`.
2. En The Gate, pide un EP por artista y año, luego un título concreto y un enlace de canción con `?i=`. Abre los resultados guardados y verifica la región, los metadatos y la muestra de 30 segundos en Música.
3. En Safari de iPhone y en la app instalada, revisa que el primer toque reproduzca la muestra y que cambiar de tarjeta o de pantalla detenga la anterior. Comprueba pausa, fin antes de superar 30 segundos, segundo plano, recuperación con otro toque, VoiceOver y ausencia de audio antes del toque. Los álbumes y las recomendaciones sin muestra conservan sus enlaces.
4. En The Muse, confirma que la búsqueda, la carga y los errores ocupan el espacio de **Envíos recientes**. Durante una búsqueda y durante una muestra, cierra con el botón de cabecera o con `Esc` desde la tarjeta y comprueba que vuelve el foco al compositor.
5. Deja resultados abiertos en The Muse y navega desde The Gate con un resultado de catálogo. Comprueba que la bienvenida sigue arriba, que cerrar la vista previa vacía el compositor, detiene la muestra de 30 segundos y devuelve **Envíos recientes**.

### Cómo reportar un fallo
Incluye **pantalla + pasos + qué esperabas + qué pasó** junto con navegador, hora e ID del trabajo si aparece. Oculta siempre correos ajenos, enlaces de vinculación y credenciales en capturas o logs.

---

## 3. Activar el AI Monitor (`OracleMonitor`)

1. Aplica [`03-oracle-monitor.sql`](../server/cerberoni/03-oracle-monitor.sql) en Supabase después de las migraciones de Administración (`01`, `02`). Genera una clave exclusiva y su hash SHA-256 en PowerShell 7:

   ```powershell
   $oracleWriter = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
   $oracleDigest = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($oracleWriter))).ToLowerInvariant()
   $oracleWriter
   $oracleDigest
   ```

2. Guarda `$oracleWriter` en Vercel como variable de servidor `ORACLE_USAGE_WRITE_KEY`. En Supabase registra solo `$oracleDigest`:

   ```sql
   update homelab_private.oracle_monitor_settings
   set writer_digest = decode('PEGA_AQUI_EL_HASH', 'hex')
   where singleton;
   ```

3. Despliega el frontend, lanza una consulta en **The Gate** o una corrida nueva de **Curated** y actualiza **Ajustes → Administración → AI Monitor**.

En Free Tier el costo estimado es cero. Si activas facturación en el proyecto de The Gate, define `ORACLE_GATE_PLAN=paid` y pasa las tarifas por modelo en `ORACLE_USAGE_RATES` (`input`, `output`, `cached` en USD por millón de tokens; `search` en USD por búsqueda). [Tarifas oficiales de Gemini](https://ai.google.dev/gemini-api/docs/pricing)

---

## 4. Activar Step-up MFA (`AAL2`) en The Throne

1. Aplica [`04-inner-sanctum-mfa.sql`](../server/cerberoni/04-inner-sanctum-mfa.sql) en **Supabase → SQL Editor** después de `01`, `02` y `03` en `server/cerberoni/`.
2. Despliega el frontend y abre **Ajustes → Administración** con la cuenta propietaria.
3. Si aún no tienes autenticador registrado, pulsa **Configurar autenticador**, escanea el QR (o copia la clave manual) en tu app TOTP e ingresa el código de 6 dígitos.
4. Cierra sesión, vuelve a entrar con Google y abre **Ajustes → Administración**: debe pedir el código de 6 dígitos antes de mostrar cuentas, limpieza o el AI Monitor.

[Arquitectura de CERBERONI](architecture.md) · [Guía del Card Engine](card-engine.md) · [Guía del Homeserver](homeserver.md)
