<img src="../public/cerberoni-192.png" width="48" height="48" alt="" />

**Español** · [English](en/architecture.md)

# Arquitectura de CERBERONI

Referencia técnica concisa de cómo está compuesto CERBERONI: planos de ejecución, rutas API, núcleos `lib/`, límites de confianza, persistencia SQL e invariantes estructurales.

---

## 1. Vista de tres planos

```mermaid
flowchart TB
    subgraph P1["Plano 1 · Presentación y Orquestación — Vercel / Next.js 16"]
        UI["App Router + React 19 + Card Engine"]
        API["7 Route Handlers en app/api/"]
        CORE["Núcleo tipado en lib/"]
        UI --> API
        API --> CORE
    end

    subgraph P2["Plano 2 · Control y Seguridad — Supabase"]
        AUTH["Google OAuth PKCE + TOTP AAL2"]
        RLS["RLS + RPCs SECURITY DEFINER"]
        Q["Colas + Single Global Slot"]
        EDGE["Edge Function: muse-listenbrainz-link"]
    end

    subgraph P3["Plano 3 · Ejecución — The Beast / Ubuntu 24.04"]
        W1["agent-worker · Docker · Media"]
        W2["homelab-music-worker · systemd · The Forge"]
        W3["cerberoni-telegram-worker · systemd · The Courier"]
        W4["cerberoni-muse-sync.timer · ListenBrainz + Jellyfin"]
    end

    UI <-->|Sesión authenticated + Realtime| RLS
    API -->|Bearer JWT + server secrets| RLS
    API -->|Chat y Curated| GEM["Gemini API"]
    API -->|Catálogo| EXT["TMDB · ListenBrainz · iTunes"]
    W1 <-->|HTTPS saliente| Q
    W2 <-->|HTTPS saliente| Q
    W3 <-->|HTTPS saliente| Q
    W4 <-->|HTTPS saliente| Q
```

**Principio rector:** *Inteligencia donde hace falta. Código en todo lo demás.* El LLM nunca aplica permisos, cuotas, conversiones FFmpeg, borrados ni envíos; toda operación con efecto secundario pasa por validación tipada, confirmación explícita en UI y ejecución en SQL/worker.

---

## 2. Rutas API (`app/api/`)

Los paneles de Media, Música, Actividad y Administración consultan Supabase directamente bajo la sesión del usuario (protegidos por RLS). Las rutas de servidor en Next.js manejan secretos de servidor, llamadas externas y agregación controlada.

| Ruta | Responsabilidad | Seguridad y dependencias |
| --- | --- | --- |
| [`/api/chat`](../app/api/chat/route.ts) | **The Gate v3** (SSE `POST`): ejecuta `runBoundedOracleLoop` en [`lib/oracle.ts`](../lib/oracle.ts) con herramientas poka-yoke de solo lectura (`lib/gate/agent.ts`), registro de entidades (`chat_threads.working_entities`), sanitización Anti-IPI (`lib/gate/sanitize.ts`) y Grounded Card Collector. | Valida JWT en [`lib/server-auth.ts`](../lib/server-auth.ts), reserva turno/cuota en SQL, propaga `AbortSignal`, persiste acciones diferidas post-bucle y registra telemetría por paso en `OracleMonitor`. |
| [`/api/cinema/recommendations`](../app/api/cinema/recommendations/route.ts) | Motor **Quick** (0 tokens), **Curated** y **De tu biblioteca** (`mix`, `fresh`, `deep`, `library` × `all`, `movie`, `tv`) para **Descubre cine**. | JWT + permiso `seerr:search`; TMDB (`TMDB_READ_ACCESS_TOKEN` / `TMDB_API_KEY`) para modos externos, catálogo sincronizado de Jellyfin para `library` y `ORACLE_FREE_API_KEY` solo en piloto admin. |
| [`/api/cinema/import-letterboxd`](../app/api/cinema/import-letterboxd/route.ts) | Ingesta por lotes (25 títulos) de `watched.csv` / `ratings.csv` de Letterboxd con resolución TMDB. | JWT + permiso `seerr:search`; escribe en perfil privado del usuario vía RPC. |
| [`/api/cinema/sync-letterboxd`](../app/api/cinema/sync-letterboxd/route.ts) | Sincronización de feeds RSS públicos de Letterboxd para **Tu círculo**. | JWT + permiso `seerr:search`; validación estricta de handles y límites en [`lib/letterboxd-rss.ts`](../lib/letterboxd-rss.ts). |
| [`/api/music/recommendations`](../app/api/music/recommendations/route.ts) | Motor v2 **Quick** y **Curated v2** (Retrieve-First) con pool paginado para **Descubre música** (`mix`, `artists`, `deep`). | JWT + permiso `apple_music:download`; ListenBrainz (`MUSE_CATALOG_TOKEN`), iTunes CO y `ORACLE_FREE_API_KEY` en piloto admin. |
| [`/api/music/metadata`](../app/api/music/metadata/route.ts) | Carátula, título, artista y muestra opcional para enlaces de Apple Music. | Validación del enlace y del ID, tipo y región devueltos por Apple. |
| [`POST /api/music/search`](../app/api/music/search/route.ts) | Hasta cuatro canciones o álbumes del catálogo público de iTunes Search, con búsqueda de texto en Colombia y consulta por enlace en su región. | Sin Gemini. Requiere permiso de catálogo musical y la [cuota SQL de 10/minuto y 100/día](../server/music/14-apple-music-search-quota.sql) por cuenta. |
| [`/api/music/listening-artwork`](../app/api/music/listening-artwork/route.ts) | Resolución de carátula de álbum para **Tu escucha** a partir de metadatos de ListenBrainz. | Validación de parámetros y consulta acotada de carátula. |

The Gate prioriza el último mensaje. Usa `apple_music_search` para títulos concretos y enlaces de Apple Music, incluidas consultas breves como «Skrillex VIPs» después de una discografía. Reserva `music_catalog_search` para listas por artista y año sin título concreto. The Gate y The Muse comparten la [búsqueda determinista del catálogo](../lib/apple-music-catalog.ts) con caché de texto de cinco minutos por instancia. Las muestras solo se reproducen tras tocar el control y se transmiten directamente desde `audio-ssl.itunes.apple.com` con un reproductor por documento.

---

## 3. Mapa modular de `lib/` y `app/`

| Capa / Dominio | Archivos clave | Qué encapsula |
| --- | --- | --- |
| **Identidad, permisos y 2FA** | [`lib/access.ts`](../lib/access.ts), [`lib/server-auth.ts`](../lib/server-auth.ts), [`lib/mfa.ts`](../lib/mfa.ts), [`app/access-gate.tsx`](../app/access-gate.tsx), [`app/inner-sanctum-gate.tsx`](../app/inner-sanctum-gate.tsx) | Resolución de acceso por operación (`can`, `canSubmit`), verificación JWT en servidor y flujo TOTP `AAL2` reutilizable para *The Inner Sanctum*. |
| **Navegación, marca, i18n y SemVer** | [`lib/branding.ts`](../lib/branding.ts), [`lib/workspace-navigation.ts`](../lib/workspace-navigation.ts), [`lib/i18n/`](../lib/i18n/), [`lib/version.ts`](../lib/version.ts), [`app/i18n-provider.tsx`](../app/i18n-provider.tsx), [`app/sidebar.tsx`](../app/sidebar.tsx), [`app/workspace.tsx`](../app/workspace.tsx) | Nombres de marca invariables, diccionarios tipados ES/EN con paridad verificada en `pnpm typecheck`/`pnpm test`, versionado SemVer (`FE`/`BE`) y breadcrumbs completos. |
| **Card Engine (UI)** | [`app/workspace-mosaic.tsx`](../app/workspace-mosaic.tsx), [`app/workspace-card.tsx`](../app/workspace-card.tsx), [`app/workspace-ui.tsx`](../app/workspace-ui.tsx), [`app/globals.css`](../app/globals.css) | Mosaico responsivo (`1040 px`), expansión estilo Hyprland con `createPortal` + `inert`, streams top-down, composer anclado y tokens *Mythic Signal 02*. Ver [Guía del Card Engine](card-engine.md). |
| **Núcleo de Descubrimiento** | [`lib/discovery/core.ts`](../lib/discovery/core.ts) | Primitivos compartidos entre The Muse y The Cinema: normalización, deduplicación, pool paginado de mezcla, cuotas y fallback automático `Curated -> Quick`. |
| **The Muse (Música)** | [`lib/music.ts`](../lib/music.ts), [`lib/listening-history.ts`](../lib/listening-history.ts), [`lib/muse-profile.ts`](../lib/muse-profile.ts), [`lib/muse-catalog.ts`](../lib/muse-catalog.ts), [`lib/muse-discovery.ts`](../lib/muse-discovery.ts), [`lib/muse-curation.ts`](../lib/muse-curation.ts), [`lib/muse-recommendations.ts`](../lib/muse-recommendations.ts) | Validación de formatos/enlaces, parser de Spotify Extended History en navegador, perfil multi-horizonte, catálogo y motor Retrieve-First. |
| **The Cinema (Cine/Series)** | [`lib/cinema-profile.ts`](../lib/cinema-profile.ts), [`lib/cinema-catalog.ts`](../lib/cinema-catalog.ts), [`lib/cinema-discovery.ts`](../lib/cinema-discovery.ts), [`lib/cinema-curation.ts`](../lib/cinema-curation.ts), [`lib/letterboxd-rss.ts`](../lib/letterboxd-rss.ts), [`lib/library.ts`](../lib/library.ts), [`lib/jobs.ts`](../lib/jobs.ts) | Perfil de cine (Jellyfin + Letterboxd), caché/búsqueda TMDB, RSS de círculo, borrados firmados de biblioteca y cola Media. |
| **The Gate v3 y The Oracle** | [`lib/oracle.ts`](../lib/oracle.ts), [`lib/gate/agent.ts`](../lib/gate/agent.ts), [`lib/gate/context.ts`](../lib/gate/context.ts), [`lib/gate/sanitize.ts`](../lib/gate/sanitize.ts), [`lib/gemini.ts`](../lib/gemini.ts), [`app/oracle-monitor.tsx`](../app/oracle-monitor.tsx) | Runtime reutilizable `runBoundedOracleLoop` (fast-path + escalado selectivo, `VALIDATED`, preservación de `thoughtSignature`, degradación en `HTTP 429`), herramientas poka-yoke, registro FIFO de entidades, sanitización Anti-IPI, Grounded Card Collector y telemetría por paso. |

---

## 4. Límites de confianza y seguridad

```mermaid
flowchart LR
    subgraph G[The Garden · Invitados con permiso explícito]
        G1[The Gate]
        G2[The Cinema]
        G3[The Muse]
        G4[The Archive]
        G5[The Covenant]
    end

    subgraph S[The Inner Sanctum · Solo propietario + MFA AAL2]
        S1[The Throne · Administración]
        S2[AI Monitor · OracleMonitor]
        S3[Futuros módulos privados]
    end

    subgraph O[The Outer Gate · Futuro proyecto Vercel separado]
        O1[Solo copias publicadas y revocables]
    end

    G -->|Google OAuth PKCE + RLS por operación| DB[(Supabase)]
    S -->|Propietario + TOTP AAL2 verificado en SQL| DB
    O -.->|Nunca lee tablas internas| PUB[(Vista/copia pública)]
```

### Controles estructurales activos
- **RLS + `SECURITY DEFINER`:** toda tabla con datos de usuario o colas aplica aislamiento por `auth.uid()`. Las funciones privilegiadas declaran `set search_path = ''`, califican esquemas y revocan permisos a `public`/`anon`/`authenticated` salvo el mínimo indispensable.
- **Step-up MFA (`AAL2`) activo en SQL:** [`server/cerberoni/04-inner-sanctum-mfa.sql`](../server/cerberoni/04-inner-sanctum-mfa.sql) impone `homelab_private.require_inner_sanctum()` en las RPCs administrativas y [`app/inner-sanctum-gate.tsx`](../app/inner-sanctum-gate.tsx) gestiona el enrollamiento y reto TOTP en el cliente.
- **Privacidad frente a Gemini Free Tier:** nunca se envían datos personales, financieros ni sensibles a proyectos en Free Tier (`ORACLE_FREE_API_KEY`). El texto enviado al chat pasa por filtros salientes (`shareableChatText`).
- **Patrón de acciones destructivas (4 pasos + borrado unificado):** en Biblioteca, borrar archivos o torrents exige: (1) snapshot firmado con HMAC y TTL corto (`library_preview`, incluyendo correlación determinista por `downloadId`/inodo, protección `shared_pack` y tokens duales `confirmation` / `confirmation_with_torrents`), (2) confirmación escrita del título exacto en diálogo modal, (3) revalidación en vivo de Radarr/Sonarr y de cada torrent firmado en el worker (con permiso explícito `qbittorrent/delete`) y (4) ticket de un solo uso en base de datos que consume ambos tokens de la revisión (`library_delete`).

---

## 5. Persistencia, Single Global Slot de Música y mapa SQL (`server/`)

- [Perfil y avatares](../server/auth/03-account-profile.sql) agrega nombre visible y una clave de objeto privada a la cuenta autorizada. La migración crea el bucket privado `avatars` en Supabase Storage y sus políticas. Cada usuario tiene un único objeto WebP de hasta 128 KiB en su propia ruta. El navegador reduce a 256 px y muestra la foto mediante una URL firmada.
- [Archive y Gate](../server/cerberoni/05-archive-and-gate-telemetry.sql) proyecta el resumen de Media con RLS y filtra por operación antes de paginar. The Beast muestra actividad almacenada en Supabase. El dato de Sentinel requiere propietario y AAL2.

El turno único serializado global entre todos los usuarios (`homelab_private.try_start_music_job()`, `pg_try_advisory_xact_lock(918202, 2)` en [`server/security/06-music-only-single-slot.sql`](../server/security/06-music-only-single-slot.sql)) aplica **exclusivamente a The Forge (`public.music_jobs`)**, garantizando un solo trabajo de audio/FFmpeg a la vez para no saturar los recursos del servidor. Las operaciones locales de Media/Disco/Biblioteca (`public.jobs`), las entregas de The Courier (serializadas solo entre sí) y la sincronización local de Jellyfin (cada minuto con fingerprint SHA-256) se ejecutan en paralelo sin bloquearse por Música.

| Carpeta SQL | Responsabilidad |
| --- | --- |
| [`server/auth/`](../server/auth/) | Google OAuth, tabla interna de cuentas/permisos (`homelab_private`), gestión inicial de cuentas y código base del worker Media. |
| [`server/security/`](../server/security/) | Cuotas, privacidad de cola, **Single Global Slot exclusivo de Música** (`03` y `06-music-only-single-slot.sql`) y correcciones de `claim_next_job`. |
| [`server/library/`](../server/library/) | Consulta de espacio, inventario de Radarr/Sonarr/qBittorrent y flujo firmado de borrados. |
| [`server/chat/`](../server/chat/) | Hilos (`chat_threads` + `working_entities`), turnos (`chat_turns`), propuestas confirmables (`confirm_chat_music`), caché iTunes protegida por clave de servidor, disponibilidad pura en SQL (`gate_homelab_availability`) y telemetría por paso (`03-gate-v3-oracle-agent.sql`). |
| [`server/music/`](../server/music/) | Cola `music_jobs`, The Forge (`02-forge.sql`), favoritos, historial Spotify/ListenBrainz (`05`–`06`), motor de descubrimiento v2 (`07`–`12`) y The Gate v2 (`13`). |
| [`server/cinema/`](../server/cinema/) | Descubrimiento sobre TMDB (`01`), feeds RSS de Letterboxd (`02`), resumen **Tu cine** (`03`), Jellyfin + Gate (`04`), respuestas fundamentadas (`05`), catálogo completo de Jellyfin + guardia dual de borrado unificado (`06`), vista de Biblioteca (`07`) y sync local de Jellyfin casi en tiempo real con fingerprint SHA-256 (`08`–`09`). |
| [`server/telegram/`](../server/telegram/) | Vinculación de destino (`worker_telegram_destination`), acuses de entrega y limpieza diferida de `/home/cerberoni-delivery/`. |
| [`server/cerberoni/`](../server/cerberoni/) | Administración (`01`–`02`), telemetría **OracleMonitor** (`03-oracle-monitor.sql`) y **MFA AAL2** (`04-inner-sanctum-mfa.sql`). |
| [`server/treasury/`](../server/treasury/) | **The Inner Sanctum -> The Treasury**: esquema privado `treasury` (excluido de PostgREST) con guardia propietario + `AAL2` (`01`), y contabilidad de partida doble append-only en `BIGINT` para Bóveda y Libro Mayor (`02`). |

---

## 6. Guía rápida para extender CERBERONI

- **Nuevo módulo en The Garden:** reutiliza el [Card Engine](card-engine.md) (respetando sus 5 leyes), añade permisos explícitos en SQL (`homelab_private.has_permission`) y declara navegación en [`lib/branding.ts`](../lib/branding.ts) y [`lib/workspace-navigation.ts`](../lib/workspace-navigation.ts).
- **Nuevo módulo sensible en The Inner Sanctum:** envuelve la UI en [`InnerSanctumGate`](../app/inner-sanctum-gate.tsx), exige `homelab_private.require_inner_sanctum()` en cada RPC/política y aísla credenciales del worker respecto a Media/Música.
- **Nuevas capacidades de descubrimiento o chat:** reutiliza [`lib/discovery/core.ts`](../lib/discovery/core.ts) y [`lib/gate/context.ts`](../lib/gate/context.ts), valida argumentos en servidor/SQL y mantén confirmación humana para toda acción con efecto secundario.

[Guía del Card Engine](card-engine.md) · [Guía del Homeserver](homeserver.md) · [Historial y Descubrimiento](muse-listening-history.md) · [Guía de QA](qa.md)
