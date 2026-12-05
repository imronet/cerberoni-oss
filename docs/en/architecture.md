<img src="../../public/cerberoni-192.png" width="48" height="48" alt="" />

[Español](../architecture.md) · **English**

# CERBERONI Architecture

Concise technical reference covering how CERBERONI is composed: execution planes, API routes, `lib/` cores, trust boundaries, SQL persistence, and structural invariants.

---

## 1. Three-plane architecture

```mermaid
flowchart TB
    subgraph P1["Plane 1 · Presentation & Orchestration — Vercel / Next.js 16"]
        UI["App Router + React 19 + Card Engine"]
        API["7 Route Handlers in app/api/"]
        CORE["Typed core in lib/"]
        UI --> API
        API --> CORE
    end

    subgraph P2["Plane 2 · Control & Security — Supabase"]
        AUTH["Google OAuth PKCE + TOTP AAL2"]
        RLS["RLS + SECURITY DEFINER RPCs"]
        Q["Queues + Single Global Slot"]
        EDGE["Edge Function: muse-listenbrainz-link"]
    end

    subgraph P3["Plane 3 · Execution — The Beast / Ubuntu 24.04"]
        W1["agent-worker · Docker · Media"]
        W2["homelab-music-worker · systemd · The Forge"]
        W3["cerberoni-telegram-worker · systemd · The Courier"]
        W4["cerberoni-muse-sync.timer · ListenBrainz + Jellyfin"]
    end

    UI <-->|Authenticated session + Realtime| RLS
    API -->|Bearer JWT + server secrets| RLS
    API -->|Chat & Curated| GEM["Gemini API"]
    API -->|Catalog| EXT["TMDB · ListenBrainz · iTunes"]
    W1 <-->|Outbound HTTPS| Q
    W2 <-->|Outbound HTTPS| Q
    W3 <-->|Outbound HTTPS| Q
    W4 <-->|Outbound HTTPS| Q
```

**Guiding principle:** *Intelligence where needed. Code everywhere else.* The LLM never enforces permissions, quotas, FFmpeg conversions, deletions, or deliveries; every side-effecting operation passes through typed validation, explicit UI confirmation, and SQL/worker execution.

---

## 2. API routes (`app/api/`)

Media, Music, Activity, and Administration panels talk directly to Supabase under the authenticated session (protected by RLS). Next.js route handlers cover server secrets, external API calls, and controlled aggregation.

| Route | Responsibility | Security & dependencies |
| --- | --- | --- |
| [`/api/chat`](../../app/api/chat/route.ts) | **The Gate v3** (SSE `POST`): executes `runBoundedOracleLoop` in [`lib/oracle.ts`](../../lib/oracle.ts) with read-only poka-yoke tools (`lib/gate/agent.ts`), Thread Entity Registry (`chat_threads.working_entities`), Anti-IPI sanitization (`lib/gate/sanitize.ts`), and Grounded Card Collector. | Validates JWT in [`lib/server-auth.ts`](../../lib/server-auth.ts), reserves turn/quota in SQL, propagates `AbortSignal`, persists deferred post-loop actions, and records per-step telemetry in `OracleMonitor`. |
| [`/api/cinema/recommendations`](../../app/api/cinema/recommendations/route.ts) | **Quick** (0 tokens), **Curated**, and **From your library** (`mix`, `fresh`, `deep`, `library` × `all`, `movie`, `tv`) engines for **Discover cinema**. | JWT + `seerr:search` permission; TMDB (`TMDB_READ_ACCESS_TOKEN` / `TMDB_API_KEY`) for external modes, synced Jellyfin catalog for `library`, and `ORACLE_FREE_API_KEY` on admin pilot only. |
| [`/api/cinema/import-letterboxd`](../../app/api/cinema/import-letterboxd/route.ts) | Batched ingestion (25 titles) of Letterboxd `watched.csv` / `ratings.csv` with TMDB resolution. | JWT + `seerr:search` permission; writes to user private profile via RPC. |
| [`/api/cinema/sync-letterboxd`](../../app/api/cinema/sync-letterboxd/route.ts) | Syncs public Letterboxd RSS feeds for **Letterboxd circle**. | JWT + `seerr:search` permission; strict handle validation and bounds in [`lib/letterboxd-rss.ts`](../../lib/letterboxd-rss.ts). |
| [`/api/music/recommendations`](../../app/api/music/recommendations/route.ts) | **Quick** and **Curated v2** (Retrieve-First) engines with paginated shuffle pool for **Discover music** (`mix`, `artists`, `deep`). | JWT + `apple_music:download` permission; ListenBrainz (`MUSE_CATALOG_TOKEN`), iTunes CO, and `ORACLE_FREE_API_KEY` on admin pilot. |
| [`/api/music/metadata`](../../app/api/music/metadata/route.ts) | Artwork, title, artist, and optional preview for Apple Music links. | Validates the link and the ID, entity, and storefront returned by Apple. |
| [`POST /api/music/search`](../../app/api/music/search/route.ts) | Up to four songs or albums from the public iTunes Search catalog, with text search in Colombia and direct link lookup in its storefront. | Gemini-free. Requires music catalog permission and the [SQL quota of 10/minute and 100/day](../../server/music/14-apple-music-search-quota.sql) per account. |
| [`/api/music/listening-artwork`](../../app/api/music/listening-artwork/route.ts) | Album artwork resolution for **Your listening** from ListenBrainz metadata. | Parameter validation and bounded cover lookup. |

The Gate gives the latest message priority. It uses `apple_music_search` for specific titles and Apple Music links, including terse queries such as “Skrillex VIPs” after a discography request. It reserves `music_catalog_search` for artist and year lists with no specific title. The Gate and The Muse share [deterministic catalog search](../../lib/apple-music-catalog.ts) with a five-minute per-instance text cache. The app streams previews directly from `audio-ssl.itunes.apple.com` after a tap and uses one player per document.

---

## 3. Modular map of `lib/` and `app/`

| Layer / Domain | Key files | What it encapsulates |
| --- | --- | --- |
| **Identity, permissions & 2FA** | [`lib/access.ts`](../../lib/access.ts), [`lib/server-auth.ts`](../../lib/server-auth.ts), [`lib/mfa.ts`](../../lib/mfa.ts), [`app/access-gate.tsx`](../../app/access-gate.tsx), [`app/inner-sanctum-gate.tsx`](../../app/inner-sanctum-gate.tsx) | Per-operation access checks (`can`, `canSubmit`), server JWT verification, and reusable TOTP `AAL2` flow for *The Inner Sanctum*. |
| **Navigation, brand, i18n & SemVer** | [`lib/branding.ts`](../../lib/branding.ts), [`lib/workspace-navigation.ts`](../../lib/workspace-navigation.ts), [`lib/i18n/`](../../lib/i18n/), [`lib/version.ts`](../../lib/version.ts), [`app/i18n-provider.tsx`](../../app/i18n-provider.tsx), [`app/sidebar.tsx`](../../app/sidebar.tsx), [`app/workspace.tsx`](../../app/workspace.tsx) | Invariant brand proper nouns, compile-time checked ES/EN dictionaries (`pnpm typecheck`/`pnpm test`), SemVer (`FE`/`BE`) single source of truth, and full breadcrumbs. |
| **Card Engine (UI)** | [`app/workspace-mosaic.tsx`](../../app/workspace-mosaic.tsx), [`app/workspace-card.tsx`](../../app/workspace-card.tsx), [`app/workspace-ui.tsx`](../../app/workspace-ui.tsx), [`app/globals.css`](../../app/globals.css) | Responsive mosaic (`1040 px`), Hyprland-style card expansion via `createPortal` + `inert`, top-down streams with `scrollbar-gutter`, adaptive 2x2 chat grids, anchored composer, and *Mythic Signal 02* tokens. See [Card Engine Guide](card-engine.md). |
| **Discovery Core** | [`lib/discovery/core.ts`](../../lib/discovery/core.ts) | Shared primitives for The Muse and The Cinema: normalization, deduplication, paginated shuffle pool, quotas, and automatic `Curated -> Quick` fallback. |
| **The Muse (Music)** | [`lib/music.ts`](../../lib/music.ts), [`lib/listening-history.ts`](../../lib/listening-history.ts), [`lib/muse-profile.ts`](../../lib/muse-profile.ts), [`lib/muse-catalog.ts`](../../lib/muse-catalog.ts), [`lib/muse-discovery.ts`](../../lib/muse-discovery.ts), [`lib/muse-curation.ts`](../../lib/muse-curation.ts), [`lib/muse-recommendations.ts`](../../lib/muse-recommendations.ts) | Format/link validation, in-browser Spotify Extended History parser, multi-horizon profile, iTunes/ListenBrainz catalog, and Retrieve-First engine. |
| **The Cinema (Movies & TV)** | [`lib/cinema-profile.ts`](../../lib/cinema-profile.ts), [`lib/cinema-catalog.ts`](../../lib/cinema-catalog.ts), [`lib/cinema-discovery.ts`](../../lib/cinema-discovery.ts), [`lib/cinema-curation.ts`](../../lib/cinema-curation.ts), [`lib/letterboxd-rss.ts`](../../lib/letterboxd-rss.ts), [`lib/library.ts`](../../lib/library.ts), [`lib/jobs.ts`](../../lib/jobs.ts) | Cinema profile (Jellyfin + Letterboxd), TMDB catalog/credits, circle RSS feeds, signed library deletions, and Media queue. |
| **The Gate v3 & The Oracle** | [`lib/oracle.ts`](../../lib/oracle.ts), [`lib/gate/agent.ts`](../../lib/gate/agent.ts), [`lib/gate/context.ts`](../../lib/gate/context.ts), [`lib/gate/sanitize.ts`](../../lib/gate/sanitize.ts), [`lib/gemini.ts`](../../lib/gemini.ts), [`app/oracle-monitor.tsx`](../../app/oracle-monitor.tsx) | Reusable `runBoundedOracleLoop` runtime (fast-path + selective escalation, `VALIDATED`, raw `thoughtSignature` preservation, `HTTP 429` degradation), poka-yoke tools, FIFO entity registry, concise thread title summarizer, Anti-IPI sanitization, Grounded Card Collector, and per-step telemetry. |

---

## 4. Trust boundaries & security

```mermaid
flowchart LR
    subgraph G[The Garden · Guests with explicit permissions]
        G1[The Gate]
        G2[The Cinema]
        G3[The Muse]
        G4[The Archive]
        G5[The Covenant]
    end

    subgraph S[The Inner Sanctum · Owner only + MFA AAL2]
        S1[The Throne · Administration]
        S2[AI Monitor · OracleMonitor]
        S3[Future private modules]
    end

    subgraph O[The Outer Gate · Future separate Vercel project]
        O1[Explicitly published, revocable copies only]
    end

    G -->|Google OAuth PKCE + per-operation RLS| DB[(Supabase)]
    S -->|Owner + TOTP AAL2 verified in SQL| DB
    O -.->|Never reads internal tables| PUB[(Public view/copy)]
```

### Active structural controls
- **RLS + `SECURITY DEFINER`:** every user-data or queue table enforces `auth.uid()` isolation. Privileged functions declare `set search_path = ''`, fully qualify schemas, and revoke privileges from `public`/`anon`/`authenticated` beyond the minimal required grant.
- **Step-up MFA (`AAL2`) enforced in SQL:** [`server/cerberoni/04-inner-sanctum-mfa.sql`](../../server/cerberoni/04-inner-sanctum-mfa.sql) enforces `homelab_private.require_inner_sanctum()` on every admin RPC while [`app/inner-sanctum-gate.tsx`](../../app/inner-sanctum-gate.tsx) handles TOTP enrollment and challenge in the client.
- **Gemini Free Tier privacy:** personal, financial, or sensitive data is never sent to Free Tier projects (`ORACLE_FREE_API_KEY`). Outgoing chat text passes through `shareableChatText`.
- **4-step destructive action pattern + unified torrent deletion:** deleting files or torrents in Library requires: (1) short-TTL HMAC-signed snapshot (`library_preview`, including deterministic `downloadId`/inode correlation, `shared_pack` protection, and dual `confirmation` / `confirmation_with_torrents` tokens), (2) exact-title confirmation in a modal dialog, (3) live revalidation of Radarr/Sonarr and every signed torrent in the worker (with explicit `qbittorrent/delete` authorization), and (4) single-use DB ticket atomically consuming both tokens of the review (`library_delete`).

---

## 5. Persistence, Music Single Global Slot & SQL map (`server/`)

- [Profiles and avatars](../../server/auth/03-account-profile.sql) adds a display name and private object key to authorized accounts. The migration creates the private `avatars` bucket and its policies in Supabase Storage. Each user gets one WebP object of up to 128 KiB under their own path. The browser resizes to 256 px and displays the photo through a signed URL.
- [Archive and Gate](../../server/cerberoni/05-archive-and-gate-telemetry.sql) projects Media summaries with RLS and filters by operation before pagination. The Beast displays recorded Supabase activity. Sentinel activity requires owner and AAL2.

The shared global serialized execution turn across all users (`homelab_private.try_start_music_job()`, `pg_try_advisory_xact_lock(918202, 2)` in [`server/security/06-music-only-single-slot.sql`](../../server/security/06-music-only-single-slot.sql)) applies **exclusively to The Forge (`public.music_jobs`)**, guaranteeing one local audio/FFmpeg job at a time to protect server resources. Local Media/Disk/Library jobs (`public.jobs`), The Courier deliveries (serialized only among themselves), and local Jellyfin sync (1-minute cadence with SHA-256 fingerprint no-op) run in parallel without being blocked by Music.

| SQL folder | Responsibility |
| --- | --- |
| [`server/auth/`](../../server/auth/) | Google OAuth, internal accounts/permissions tables (`homelab_private`), initial access management, and base Media worker code. |
| [`server/security/`](../../server/security/) | Quotas, queue privacy, **Music-only Single Global Slot** (`03` & `06-music-only-single-slot.sql`), and `claim_next_job` hardening. |
| [`server/library/`](../../server/library/) | Disk status, Radarr/Sonarr/qBittorrent inventory, and signed deletion workflow. |
| [`server/chat/`](../../server/chat/) | Threads (`chat_threads` + `working_entities`), turns (`chat_turns`), confirmable music proposals (`confirm_chat_music`), server-key-protected iTunes cache, pure-SQL availability (`gate_homelab_availability`), per-step telemetry (`03-gate-v3-oracle-agent.sql`), and summarized thread titles (`04-gate-thread-title.sql`). |
| [`server/music/`](../../server/music/) | `music_jobs` queue, The Forge (`02-forge.sql`), favorites, Spotify/ListenBrainz history (`05`–`06`), discovery v2 (`07`–`12`), and Gate v2 (`13`). |
| [`server/cinema/`](../../server/cinema/) | TMDB discovery (`01`), Letterboxd RSS feeds (`02`), **Your cinema** summary (`03`), Jellyfin + Gate (`04`), grounded replies (`05`), full Jellyfin catalog sync + dual-token unified delete guard (`06`), Library view (`07`), and near-real-time local Jellyfin sync with SHA-256 fingerprint (`08`–`09`). |
| [`server/telegram/`](../../server/telegram/) | Destination linking (`worker_telegram_destination`), delivery receipts, and deferred cleanup of `/home/cerberoni-delivery/`. |
| [`server/cerberoni/`](../../server/cerberoni/) | Administration (`01`–`02`), **OracleMonitor** telemetry (`03-oracle-monitor.sql`), and **MFA AAL2** (`04-inner-sanctum-mfa.sql`). |
| [`server/treasury/`](../../server/treasury/) | **The Inner Sanctum -> The Treasury**: private `treasury` schema (excluded from PostgREST) with owner + `AAL2` guard (`01`), and append-only `BIGINT` double-entry accounting for Vault & Ledger (`02`). |

---

## 6. Quick guide for extending CERBERONI

- **New module in The Garden:** reuse the [Card Engine](card-engine.md) (honoring all 5 laws), add explicit SQL permissions (`homelab_private.has_permission`), and register navigation & copy in [`lib/branding.ts`](../../lib/branding.ts), [`lib/workspace-navigation.ts`](../../lib/workspace-navigation.ts), and [`lib/i18n/`](../../lib/i18n/).
- **New sensitive module in The Inner Sanctum:** wrap UI in [`InnerSanctumGate`](../../app/inner-sanctum-gate.tsx), require `homelab_private.require_inner_sanctum()` in every RPC/policy, and isolate worker credentials from Media/Music.
- **New discovery or chat capabilities:** reuse [`lib/discovery/core.ts`](../../lib/discovery/core.ts) and [`lib/gate/context.ts`](../../lib/gate/context.ts), validate arguments on the server/SQL, and require human confirmation for any side effect.

[Card Engine Guide](card-engine.md) · [Homeserver Guide](homeserver.md) · [Listening History & Discovery](muse-listening-history.md) · [QA Guide](qa.md)
