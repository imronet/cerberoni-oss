<p align="left">
  <img src="public/cerberoni-192.png" width="60" height="60" alt="CERBERONI" />
</p>

[Español](README.md) · **English**

# CERBERONI · FE v2.21.0 / BE v1.17.0

**Central Entity of Ruthless Brokerage, Execution, Routing, Orchestration and Network Intelligence.**

> *All workflows kneel. (Eventually.)*

`FE v2.21.0` · `BE v1.17.0` · `Next.js 16` · `React 19` · `TypeScript` · `Supabase` · `Ubuntu 24.04` · `Intel Pentium N3530 (7.5W TDP)`

CERBERONI is a personal, self-hosted, modular platform for governing a homelab from a single web interface. It lets invited accounts request movies, TV shows, or music without touching a terminal, while all real execution runs on a low-power home server (*The Beast*) with granular permissions, explicit human confirmations, and full traceability.

> **Philosophy:** *Intelligence where needed. Code everywhere else.*
> AI assists with discovery and conversation; permissions, quotas, audio conversions, signed deletions, and deliveries run in deterministic code and SQL.

---

## What you can do today

| Module | What it does | Core capabilities |
| --- | --- | --- |
| **The Gate** · Chat | Conversational homelab assistant | Browse artist discographies, look for a specific song or album, or paste a direct Apple Music link to inspect metadata and official 30-second track previews when available. The Gate also looks up filmographies, checks availability in your own Jellyfin instance, and prepares library requests for Seerr. |
| **The Cinema** · Explore & Library | Movies, TV shows, and disk control | Searches and requests titles in Seerr. **Your cinema** combines watched history from **Jellyfin** and **Letterboxd** (CSV & RSS circle). **Discover cinema** offers *Quick* (zero AI tokens), *Curated* TMDB recommendations, and **From your library** (unwatched titles already synced from Jellyfin). **Library** (`WorkspaceLibrary`) renders synced **Movies** and **TV Shows** in a 2:3 poster grid with iTunes-style inline row expansion (desktop) / accessible sheet (mobile), Jellyfin deep links, optimistic feedback/watched toggles, and unified signed Media + qBittorrent deletion. |
| **The Muse** · Music | Catalog, discovery & local transcoding | Search for songs or albums without Gemini via the public iTunes Search API, or paste an Apple Music link to inspect metadata and play official 30-second previews in search and the five **Discover music** recommendations (powered by ListenBrainz history). Includes optional generic local FFmpeg transcoding utilities for your own audio files. |
| **The Archive** · Activity | Request and query history | Switch between `All`, `Cinema`, `Music`, and `Queries`, filter by status, and search from the bottom composer. |
| **The Treasury** · Vault, Ledger & Memory | Private personal finance (*The Inner Sanctum*) | Owner-only with MFA `AAL2`: Vault (`mode="grid"`), Ledger (`mode="list"`), and Memory (`/tesoreria/memoria`) backed by append-only `BIGINT` double-entry accounting, Real Free Liquidity, monthly commitments and shared bills (`contra-expense`), IOUs with bridge accounts, credit-card installments, sinking funds, deterministic `BigInt` purchase/travel simulators, Sentinel Smart Matching, optional 4x1000 GMF, multi-currency (`COP`/`USD`/`EUR`), encrypted PG 17 backups, and statement reconciliation. |
| **The Throne / The Covenant** · Settings | Account, language, links & admin | Configure your startup screen, switch UI & The Gate language (**Español / English**), inspect SemVer stamps (`FE v2.21.0 · BE v1.17.0`) on the hardware card, and link Telegram, Letterboxd, Jellyfin (including web URL), or ListenBrainz. For the owner, **The Throne** requires **two-factor authentication (TOTP / AAL2)** before unlocking guest management, history cleanup, and **AI Monitor**. |

---

## How it works

```mermaid
flowchart LR
    U[Browser client] --> V[Web on Vercel · Next.js]
    V --> S[Supabase · Auth, RLS & queues]
    V -->|Chat & Curated| G[Gemini API]
    V -->|Catalog| C[TMDB · ListenBrainz · iTunes]

    subgraph B[The Beast · Ubuntu 24.04 Homeserver]
        M[Media · Docker]
        F[The Forge · Music]
        T[The Courier · Telegram]
        Y[Sync · ListenBrainz & Jellyfin]
    end

    M <-->|Outbound HTTPS| S
    F <-->|Outbound HTTPS| S
    T <-->|Outbound HTTPS| S
    Y <-->|Outbound HTTPS| S

    M --> L[Seerr · Radarr · Sonarr · qBittorrent]
    F --> D[Per-job temporary staging]
    D --> T
    T --> TG[Local Bot API & Telegram]
```

1. **Identity and permissions in Supabase:** sign in with Google (PKCE). Each account has explicit per-module, per-operation permissions; the owner also passes TOTP (`AAL2`) for administration.
2. **Outbound-only home traffic:** *The Beast* never opens inbound internet ports for CERBERONI. Audio processing jobs (The Forge) share one global serialized turn (*Single Global Slot* to protect FFmpeg and local resources), while Media, Disk, Telegram, and local Jellyfin sync run in parallel.
3. **Operational resilience:** Media and Music continue working even when Gemini is disabled or rate-limited.

---

## Run the frontend locally

Requirements: **Node.js 24** (`>=22.18.0 <25`) and **pnpm 10.34.9**, plus a migrated Supabase project and an authorized account.

> If `.env.local` points to production Supabase, requests submitted from `localhost` will reach the live homeserver.

```bash
pnpm install --frozen-lockfile
cp .env.example .env.local
```

On Windows PowerShell:

```powershell
Copy-Item .env.example .env.local
```

Populate at least `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` in `.env.local`. Optional server variables (`GEMINI_API_KEY`, `ORACLE_FREE_API_KEY`, `TMDB_READ_ACCESS_TOKEN`, `MUSE_CATALOG_TOKEN`, `ORACLE_USAGE_WRITE_KEY`) are documented in [`.env.example`](.env.example).

```bash
pnpm dev
```

Open [http://localhost:3000](http://localhost:3000) (register that callback URL in Supabase if testing Google OAuth locally). Before pushing changes:

```bash
pnpm typecheck
pnpm test
pnpm build
```

---

## Documentation map

Documentation is organized by depth to avoid redundant files:

| Looking for... | Document | Audience |
| --- | --- | --- |
| Technical architecture, APIs, `lib/` modules, security & SQL schema | [CERBERONI Architecture](docs/en/architecture.md) | Engineering / Senior SWE |
| **Mythic Signal 02** visual system, primitives & 5 Card Engine Laws | [Card Engine Guide](docs/en/card-engine.md) | Frontend / Design |
| *The Beast* workers, Single Global Slot, Docker, `systemd` & scoped SSH | [Homeserver Guide](docs/en/homeserver.md) | Infrastructure / Ops |
| *The Inner Sanctum* -> *The Treasury* (double-entry, AAL2 & encrypted backups) | [Treasury Guide](docs/en/treasury.md) | Finance / Security |
| Spotify, ListenBrainz, Jellyfin, Letterboxd sync & discovery engines | [Listening History & Discovery](docs/en/muse-listening-history.md) | Setup / Power Users |
| Per-module QA checklist, AI Monitor activation & 2FA (`AAL2`) | [QA & Activation Guide](docs/en/qa.md) | Verification / Releases |
| Non-negotiable rules, operational boundaries & coding-agent standards | [`AGENTS.md`](AGENTS.md) & [`.agents/`](.agents/) | AI Agents / Contributors |

---

## What lives in this repository and what does not

- **In the repo:** Next.js app (`app/`, `lib/`, `tests/`), incremental SQL migrations and workers (`server/`), `systemd` units, config templates, and technical documentation.
- **Outside the repo:** `.env` files, secrets, API keys, SSH keys, private LAN IPs, third-party binaries (compiled Bot API), and local media libraries.

## Intended Use (Bring Your Own Media)

*The Cinema* and *The Muse* are designed to orchestrate personal, legally owned media libraries alongside public catalogs and metadata sources (iTunes Search, TMDB, Letterboxd, and ListenBrainz). This repository does not include or endorse streaming platform downloaders.

---

## Contributing, Security & License

- **Contributing:** see [`CONTRIBUTING.md`](CONTRIBUTING.md) for local setup, branching, commit conventions, and required checks.
- **Security:** report vulnerabilities privately following [`SECURITY.md`](SECURITY.md).
- **License:** distributed under the MIT License ([`LICENSE`](LICENSE)).
