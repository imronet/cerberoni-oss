<img src="../public/cerberoni-192.png" width="48" height="48" alt="" />

**Español** · [English](en/muse-listening-history.md)

# Historial y Descubrimiento (The Muse y The Cinema)

Guía práctica y operativa para activar las fuentes de perfil (**Spotify**, **ListenBrainz**, **Jellyfin** y **Letterboxd**) y los motores de descubrimiento **Quick** y **Curated** en CERBERONI.

---

## Arquitectura compartida: Retrieve-First (`lib/discovery/core.ts`)

Tanto **The Muse** como **The Cinema** comparten el mismo núcleo modular de descubrimiento para mantener latencia baja, cero alucinaciones de catálogo y consumo mínimo de tokens:

```mermaid
flowchart LR
    P[Perfil multi-horizonte en Supabase] --> R[Recuperación determinista]
    R -->|Música: ListenBrainz + iTunes CO| C[Pool de candidatos verificados]
    R -->|Cine: TMDB + historial Jellyfin/Letterboxd| C
    C --> M{Motor activo}
    M -->|Quick · 0 tokens IA| O[Selección paginada y mezcla sin reconsulta]
    M -->|Curated · Free Tier| G[Gemini reordena y redacta motivo]
    G -->|Fallback automático ante error/cuota| O
    O --> UI[Tarjeta Descubre + The Gate]
```

- **Quick Discovery:** corre 100% en código determinista (`0` tokens de Gemini). Construye un pool paginado para que **Mezclar** entregue tandas nuevas al instante sin repetir consultas externas.
- **Curated Discovery:** exclusivo del piloto administrador con clave de Free Tier (`ORACLE_FREE_API_KEY`). Recibe candidatos reales ya filtrados contra el historial del usuario y nunca inventa títulos ni enlaces; si falla o agota cuota, cae de vuelta a **Quick** de forma transparente.

---

## 1. The Muse — Spotify, ListenBrainz y Descubrimiento Musical

### Migraciones SQL en orden (`server/music/`)

Ejecuta en **Supabase → SQL Editor** las migraciones pendientes en orden estricto:

| Migración | Qué habilita |
| --- | --- |
| [`05-listening-history.sql`](../server/music/05-listening-history.sql) y [`06-listening-summary-preview.sql`](../server/music/06-listening-summary-preview.sql) | Tablas privadas con RLS para historial de Spotify y ListenBrainz, limpieza automática y tarjeta **Tu escucha**. |
| [`07-muse-recommendations.sql`](../server/music/07-muse-recommendations.sql) | Afinidades, feedback (`Más como este` / `Ocultar`), filtro de historial y ventana de 45 días para cargas manuales. |
| [`08-muse-curation.sql`](../server/music/08-muse-curation.sql) y [`09-muse-queue-actions.sql`](../server/music/09-muse-queue-actions.sql) | Instantánea de afinidades para Curated, métricas de comparación y envío directo por lotes (hasta 5 temas). |
| [`10-muse-taste-catalog.sql`](../server/music/10-muse-taste-catalog.sql) y [`11-muse-pool-and-curated-v2.sql`](../server/music/11-muse-pool-and-curated-v2.sql) | Caché de catálogo de artistas, perfil multi-horizonte v2 (`reciente + medio + histórico`), pool paginado y Curated v2. |
| [`12-muse-quota-and-catalog-index.sql`](../server/music/12-muse-quota-and-catalog-index.sql) y [`13-muse-gate-v2.sql`](../server/music/13-muse-gate-v2.sql) | Ajuste de cuota Curated, índices de catálogo e integración de novedades musicales con **The Gate v2**. |

### Edge Function y temporizador en The Beast

1. En **Supabase → Edge Functions**, despliega `muse-listenbrainz-link` con el código de [`server/music/muse-listenbrainz-link.ts`](../server/music/muse-listenbrainz-link.ts). Verifica la sesión del usuario antes de validar el token de ListenBrainz.
2. En *The Beast*, instala o actualiza el temporizador (el mismo servicio sincroniza también **Jellyfin** cuando sus variables están configuradas):

```bash
sudo bash server/music/install_muse_sync.sh
systemctl list-timers cerberoni-muse-sync.timer
sudo journalctl -u cerberoni-muse-sync.service -n 15 --no-pager
```

### Uso desde la cuenta

- **Spotify Extended Streaming History:** solicita el paquete en [Privacidad de Spotify](https://www.spotify.com/account/privacy/), descomprímelo y sube los JSON juntos en **Ajustes → The Muse**. El navegador extrae solo escuchas musicales (omite sesiones privadas), soporta hasta 32 MB por archivo / 256 MB totales / 500.000 escuchas y permite reanudar si se interrumpe. Los datos se quedan privados en CERBERONI.
- **ListenBrainz:** conecta Spotify en [ListenBrainz](https://listenbrainz.org/settings/music-services/details/), pega tu token en **Ajustes → The Muse** y pulsa **Sincronizar ahora**. El temporizador revisa solicitudes cada minuto y sincroniza automáticamente cada 15 minutos.
- **Descubre música:** alterna entre **Para ti**, **Artistas** y **Profundo**; usa **Enviar todos los temas** para encolar lotes verificados (hasta 5 por lote, 2 envíos por minuto y 10 temas por 24 horas en Supabase).

---

## 2. The Cinema — TMDB, Letterboxd y Jellyfin

### Migraciones SQL en orden (`server/cinema/`)

| Migración | Qué habilita |
| --- | --- |
| [`01-cinema-discovery.sql`](../server/cinema/01-cinema-discovery.sql) | Perfil de cine, importación de Letterboxd CSV, feedback (`Más como esto`, `Ya la vi`, `Ocultar`), caché y cuotas. |
| [`02-cinema-letterboxd-feeds.sql`](../server/cinema/02-cinema-letterboxd-feeds.sql) | Feeds RSS públicos de **Tu círculo** en Letterboxd administrables desde **Ajustes → The Cinema**. |
| [`03-cinema-watching-summary.sql`](../server/cinema/03-cinema-watching-summary.sql) | Resumen para la tarjeta **Tu cine** (`Última vista`, actividad de 7 meses, top géneros, círculo y vistas recientes). |
| [`04-cinema-chat-and-jellyfin.sql`](../server/cinema/04-cinema-chat-and-jellyfin.sql) | Ingesta de historial visto desde **Jellyfin** y recomendaciones de cine integradas en **The Gate**. |
| [`05-gate-v2-chat-reply.sql`](../server/cinema/05-gate-v2-chat-reply.sql) | Persistencia de contexto y respuestas fundamentadas de **The Gate v2**. |

### Fuentes de perfil y variables

- **TMDB (Vercel, servidor):** define `TMDB_READ_ACCESS_TOKEN` (recomendado) o `TMDB_API_KEY`. Sin esta variable, **Descubre cine** informa que falta configuración sin afectar las búsquedas en Seerr.
- **Letterboxd CSV:** abre `+` en **Descubre cine** → **Importar historial de Letterboxd** y sube `watched.csv` o `ratings.csv` (se procesa en lotes de 25 títulos vía `/api/cinema/import-letterboxd`).
- **Círculo Letterboxd (RSS):** en **Ajustes → The Cinema**, agrega usuarios públicos de Letterboxd para sincronizar sus vistas recientes en **Tu cine** (`/api/cinema/sync-letterboxd`).
- **Jellyfin (The Beast):** `server/music/muse_sync.py` lee `JELLYFIN_URL` (URL externa o alcanzable desde el servicio), `JELLYFIN_API_KEY` y el mapeo de usuario desde `/etc/cerberoni/music.env` para publicar vistas recientes hacia Supabase en cada corrida de `cerberoni-muse-sync.timer`.

---

## 3. Variables de servidor para Curated Discovery

| Variable (Vercel) | Uso |
| --- | --- |
| `ORACLE_FREE_API_KEY` | Clave de un proyecto de Gemini mantenido estrictamente en **Free Tier** para Curated Discovery. |
| `ORACLE_MUSE_FREE_MODEL` | Modelo ligero usado por el piloto Curated (por ejemplo `gemini-3.5-flash-lite` o `gemini-3.1-flash-lite`). |
| `ORACLE_MUSE_DAILY_LIMIT` | Tope diario del sitio para ejecuciones nuevas de Curated (entre `1` y `20`/`30` según cuota del proyecto). |
| `MUSE_CATALOG_TOKEN` | Token de ListenBrainz para consultas públicas de catálogo desde Vercel. |
| `TMDB_READ_ACCESS_TOKEN` / `TMDB_API_KEY` | Acceso de solo lectura al catálogo de TMDB para **The Cinema** y **The Gate**. |

> **Frontera de privacidad:** nunca se envían prompts privados ni datos sensibles a `ORACLE_FREE_API_KEY`. Las métricas de uso registran conteos de tokens sin guardar contenido privado.

[Arquitectura de CERBERONI](architecture.md) · [Guía del Card Engine](card-engine.md) · [Guía del Homeserver](homeserver.md) · [Guía de QA](qa.md)
