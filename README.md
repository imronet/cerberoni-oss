<p align="left">
  <img src="public/cerberoni-192.png" width="60" height="60" alt="CERBERONI" />
</p>

**Español** · [English](README.en.md)

# CERBERONI · FE v2.21.0 / BE v1.17.0

**Central Entity of Ruthless Brokerage, Execution, Routing, Orchestration and Network Intelligence.**

> *All workflows kneel. (Eventually.)*

`FE v2.21.0` · `BE v1.17.0` · `Next.js 16` · `React 19` · `TypeScript` · `Supabase` · `Ubuntu 24.04` · `Intel Pentium N3530 (7.5W TDP)`

CERBERONI es una plataforma personal, doméstica y modular para gobernar tu homelab desde una sola interfaz web. Está pensada para que cualquier persona invitada pueda pedir películas, series o música sin tocar una terminal, mientras toda la ejecución real ocurre en un servidor casero de bajo consumo (*The Beast*) con permisos granulares, confirmaciones explícitas y trazabilidad completa.

> **Filosofía:** *Inteligencia donde hace falta. Código en todo lo demás.*
> La IA ayuda a descubrir y conversar; los permisos, cuotas, conversiones de audio, borrados y entregas corren en código determinista y SQL.

---

## Qué puedes hacer hoy

| Módulo | Qué es en la práctica | Capacidades principales |
| --- | --- | --- |
| **The Gate** · Chat | Asistente conversacional del homelab | Consulta discografías, busca una canción o un álbum, o pega un enlace directo de Apple Music para resolver metadatos y muestras oficiales de 30 segundos cuando están disponibles. También consulta filmografías, verifica disponibilidad en tu propia instancia de Jellyfin y prepara solicitudes de biblioteca para Seerr. |
| **The Cinema** · Explorar y Biblioteca | Películas, series y control de espacio | Busca y pide títulos en Seerr. En **Tu cine** combina tu historial visto de **Jellyfin** y **Letterboxd** (CSV y círculo RSS). En **Descubre cine** ofrece recomendaciones *Quick* (cero tokens IA), *Curated* sobre TMDB y **De tu biblioteca** (títulos sin ver ya sincronizados desde Jellyfin). En **Biblioteca** (`WorkspaceLibrary`) explora tus **Películas** y **Series** en grilla 2:3 con expansión inline por fila (escritorio) o sheet modal (móvil), acceso directo a Jellyfin, feedback/visto optimista y borrado firmado unificado Media + qBittorrent. |
| **The Muse** · Música | Catálogo, descubrimiento y transcodificación local | Busca canciones o álbumes sin Gemini mediante la API pública de iTunes Search o pega un enlace de Apple Music para consultar metadatos y escuchar muestras oficiales de 30 segundos en resultados y en las cinco recomendaciones de **Descubre música** (con historial de ListenBrainz). Incluye utilidades opcionales de transcodificación local genérica con FFmpeg sobre archivos propios. |
| **The Archive** · Actividad | Historial de pedidos y consultas | Alterna entre `Todo`, `Cine`, `Música` y `Consultas`, filtra por estado y busca desde el composer inferior. |
| **The Treasury** · Bóveda, Libro Mayor y Memoria | Finanzas personales privadas (*The Inner Sanctum*) | Exclusivo del propietario con MFA `AAL2`: Bóveda (`mode="grid"`), Libro Mayor (`mode="list"`) y Memoria (`/tesoreria/memoria`) con contabilidad de partida doble append-only en `BIGINT`, liquidez libre real, compromisos mensuales y suscripciones compartidas (`contra-expense`), IOUs con cuentas puente, cuotas de tarjeta, sobres de ahorro, simuladores deterministas `BigInt` (compra y viaje), Smart Matching en Sentinel, 4x1000 opcional, multimoneda (`COP`/`USD`/`EUR`), respaldos cifrados PG 17 y conciliación de extractos. |
| **The Throne / The Covenant** · Ajustes | Cuenta, idioma, vínculos y administración | Configura tu pantalla de inicio, alterna el idioma de la interfaz y The Gate (**Español / English**), consulta las versiones SemVer (`FE v2.21.0 · BE v1.17.0`) en la estampilla de hardware, vincula Telegram o feeds de The Cinema/The Muse (incluyendo URL web de Jellyfin). Para el propietario, **The Throne** exige **verificación en dos pasos (TOTP / AAL2)** antes de abrir gestión de invitados, limpieza de historial y **AI Monitor**. |

---

## Cómo funciona sin enredos

```mermaid
flowchart LR
    U[Persona en navegador] --> V[Web en Vercel · Next.js]
    V --> S[Supabase · Auth, RLS y colas]
    V -->|Chat y Curated| G[Gemini API]
    V -->|Catálogo| C[TMDB · ListenBrainz · iTunes]

    subgraph B[The Beast · Homeserver Ubuntu 24.04]
        M[Media · Docker]
        F[The Forge · Música]
        T[The Courier · Telegram]
        Y[Sync · ListenBrainz y Jellyfin]
    end

    M <-->|HTTPS saliente| S
    F <-->|HTTPS saliente| S
    T <-->|HTTPS saliente| S
    Y <-->|HTTPS saliente| S

    M --> L[Seerr · Radarr · Sonarr · qBittorrent]
    F --> D[Staging temporal por pedido]
    D --> T
    T --> TG[Bot API local y Telegram]
```

1. **Identidad y permisos en Supabase:** inicias sesión con Google (PKCE). Cada cuenta tiene permisos explícitos por módulo y operación; el propietario además pasa por TOTP (`AAL2`) para administración.
2. **Solo tráfico saliente desde casa:** *The Beast* nunca abre puertos hacia internet para CERBERONI. Los trabajos de procesamiento de audio (The Forge) comparten un único turno serializado global (*Single Global Slot* para proteger FFmpeg y los recursos locales), mientras Media, Disco, Telegram y Jellyfin local operan en paralelo.
3. **Resiliencia operativa:** Media y Música funcionan incluso si Gemini está desactivado o sin cuota.

---

## Arranca el frontend en tu máquina

Requisitos: **Node.js 24** (`>=22.18.0 <25`) y **pnpm 10.34.9**, más acceso a un proyecto de Supabase ya migrado y una cuenta autorizada.

> Si apuntas `.env.local` al Supabase de producción, los pedidos que lances desde `localhost` llegarán al homeserver real.

```bash
pnpm install --frozen-lockfile
cp .env.example .env.local
```

En Windows PowerShell:

```powershell
Copy-Item .env.example .env.local
```

Completa en `.env.local` al menos `NEXT_PUBLIC_SUPABASE_URL` y `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`. Las variables opcionales de servidor (`GEMINI_API_KEY`, `ORACLE_FREE_API_KEY`, `TMDB_READ_ACCESS_TOKEN`, `MUSE_CATALOG_TOKEN`, `ORACLE_USAGE_WRITE_KEY`) están documentadas en [`.env.example`](.env.example).

```bash
pnpm dev
```

Abre [http://localhost:3000](http://localhost:3000) (si pruebas Google OAuth en local, registra esa URL de callback en Supabase). Antes de subir cambios:

```bash
pnpm typecheck
pnpm test
pnpm build
```

---

## Mapa de documentación

La documentación está organizada por nivel de profundidad para evitar archivos duplicados:

| Si buscas... | Documento | Audiencia |
| --- | --- | --- |
| Arquitectura técnica, APIs, módulos `lib/`, seguridad y esquema SQL | [Arquitectura de CERBERONI](docs/architecture.md) | Ingeniería / Senior SWE |
| Sistema visual **Mythic Signal 02**, primitivos y 5 Leyes del Card Engine | [Guía del Card Engine](docs/card-engine.md) | Frontend / Diseño |
| Workers de *The Beast*, Single Global Slot, Docker, `systemd` y SSH seguro | [Guía del Homeserver](docs/homeserver.md) | Infraestructura / Ops |
| *The Inner Sanctum* -> *The Treasury* (partida doble, AAL2 y respaldos cifrados) | [Guía de The Treasury](docs/treasury.md) | Finanzas / Seguridad |
| Sincronización de Spotify, ListenBrainz, Jellyfin, Letterboxd y motores de descubrimiento | [Historial y Descubrimiento](docs/muse-listening-history.md) | Configuración / Usuario avanzado |
| Checklist de pruebas por módulo, activación de AI Monitor y 2FA (`AAL2`) | [Guía de QA y Activación](docs/qa.md) | Verificación / Releases |
| Reglas no negociables, límites operativos y estándares para agentes de código | [`AGENTS.md`](AGENTS.md) y [`.agents/`](.agents/) | Agentes IA / Contribuidores |

---

## Qué vive en este repositorio y qué no

- **En el repo:** aplicación Next.js (`app/`, `lib/`, `tests/`), migraciones SQL incrementales y workers (`server/`), unidades `systemd`, plantillas de configuración y documentación técnica.
- **Fuera del repo:** archivos `.env`, secretos, claves API, llaves SSH, IPs privadas de LAN, binarios de terceros (Bot API compilado) y bibliotecas de medios locales.

## Uso previsto (Bring Your Own Media)

*The Cinema* y *The Muse* están diseñados para orquestar bibliotecas personales y legales de medios junto con catálogos públicos y metadatos abiertos (iTunes Search, TMDB, Letterboxd y ListenBrainz). Este repositorio no incluye ni promueve herramientas de descarga desde plataformas de streaming.

---

## Contribuir, seguridad y licencia

- **Contribuir:** consulta [`CONTRIBUTING.md`](CONTRIBUTING.md) para entorno local, flujo de ramas, commits y validaciones obligatorias.
- **Seguridad:** reporta vulnerabilidades de forma privada siguiendo [`SECURITY.md`](SECURITY.md).
- **Licencia:** distribuido bajo licencia MIT ([`LICENSE`](LICENSE)).
