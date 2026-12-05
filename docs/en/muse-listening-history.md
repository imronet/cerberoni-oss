<img src="../../public/cerberoni-192.png" width="48" height="48" alt="" />

[Español](../muse-listening-history.md) · **English**

# Listening History & Discovery (The Muse & The Cinema)

Practical operational guide for enabling profile sources (**Spotify**, **ListenBrainz**, **Jellyfin**, and **Letterboxd**) and the **Quick** and **Curated** discovery engines in CERBERONI.

---

## Shared Retrieve-First architecture (`lib/discovery/core.ts`)

Both **The Muse** and **The Cinema** share the same modular discovery core for low latency, zero catalog hallucination, and minimal token usage:

```mermaid
flowchart LR
    P[Multi-horizon profile in Supabase] --> R[Deterministic retrieval]
    R -->|Music: ListenBrainz + iTunes CO| C[Verified candidate pool]
    R -->|Cinema: TMDB + Jellyfin/Letterboxd history| C
    C --> M{Active engine}
    M -->|Quick · 0 AI tokens| O[Paginated selection & instant shuffle]
    M -->|Curated · Free Tier| G[Gemini reranks & writes reason]
    G -->|Automatic fallback on error/quota| O
    O --> UI[Discover card + The Gate]
```

- **Quick Discovery:** runs 100% deterministically (`0` Gemini tokens) with a paginated candidate pool so **Shuffle** serves fresh pages immediately without repeating external queries.
- **Curated Discovery:** admin-pilot only on Free Tier (`ORACLE_FREE_API_KEY`). Receives real candidates already filtered against user history and never invents titles or links; falls back transparently to **Quick** on error or quota exhaustion.

---

## 1. The Muse — Spotify, ListenBrainz & Music Discovery

### SQL migrations in order (`server/music/`)

Apply pending migrations in strict order in **Supabase -> SQL Editor**:

| Migration | What it enables |
| --- | --- |
| [`05-listening-history.sql`](../../server/music/05-listening-history.sql) & [`06-listening-summary-preview.sql`](../../server/music/06-listening-summary-preview.sql) | Private RLS tables for Spotify & ListenBrainz history, automatic cleanup, and **Your listening** card. |
| [`07-muse-recommendations.sql`](../../server/music/07-muse-recommendations.sql) | Affinities, feedback (`More like this` / `Hide`), history filtering, and 45-day manual import cooldown. |
| [`08-muse-curation.sql`](../../server/music/08-muse-curation.sql) & [`09-muse-queue-actions.sql`](../../server/music/09-muse-queue-actions.sql) | Affinity snapshot for Curated, comparison metrics, and direct batch queueing (up to 5 tracks). |
| [`10-muse-taste-catalog.sql`](../../server/music/10-muse-taste-catalog.sql) & [`11-muse-pool-and-curated-v2.sql`](../../server/music/11-muse-pool-and-curated-v2.sql) | Artist catalog cache, multi-horizon profile v2 (`recent + medium + all-time`), paginated pool, and Curated v2. |
| [`12-muse-quota-and-catalog-index.sql`](../../server/music/12-muse-quota-and-catalog-index.sql) & [`13-muse-gate-v2.sql`](../../server/music/13-muse-gate-v2.sql) | Curated quota tuning, catalog indexes, and music discovery integration in **The Gate**. |

### Edge Function & timer on The Beast

1. In **Supabase -> Edge Functions**, deploy `muse-listenbrainz-link` from [`server/music/muse-listenbrainz-link.ts`](../../server/music/muse-listenbrainz-link.ts). Verifies the user session before validating the ListenBrainz token.
2. On *The Beast*, install or update the timer (the same service also syncs **Jellyfin** when configured):

```bash
sudo bash server/music/install_muse_sync.sh
systemctl list-timers cerberoni-muse-sync.timer
sudo journalctl -u cerberoni-muse-sync.service -n 15 --no-pager
```

### Account usage

- **Spotify Extended Streaming History:** request your archive at [Spotify Privacy](https://www.spotify.com/account/privacy/), unzip it, and upload the JSON files together in **Settings -> The Muse**. The browser extracts only music plays (skipping private sessions), supports up to 32 MB/file, 256 MB total, and 500,000 listens, and supports resuming interrupted imports.
- **ListenBrainz:** connect Spotify in [ListenBrainz](https://listenbrainz.org/settings/music-services/details/), paste your token in **Settings -> The Muse**, and click **Sync now**. The timer checks manual requests every minute and auto-syncs every 15 minutes.
- **Discover music:** switch between **For you**, **New artists**, and **Hidden gems**; click **Queue all tracks** to enqueue verified batches (up to 5 per batch, 2 batches/min, and 10 tracks per 24 hours in Supabase).

---

## 2. The Cinema — TMDB, Letterboxd & Jellyfin

### SQL migrations in order (`server/cinema/`)

| Migration | What it enables |
| --- | --- |
| [`01-cinema-discovery.sql`](../../server/cinema/01-cinema-discovery.sql) | Cinema profile, Letterboxd CSV import, feedback (`More like this`, `Already watched`, `Hide`), cache, and quotas. |
| [`02-cinema-letterboxd-feeds.sql`](../../server/cinema/02-cinema-letterboxd-feeds.sql) | Public Letterboxd RSS feeds for **Letterboxd circle** managed under **Settings -> The Cinema**. |
| [`03-cinema-watching-summary.sql`](../../server/cinema/03-cinema-watching-summary.sql) | Summary for **Your cinema** (`Last watched`, 7-month activity, top genres, circle, and recently watched). |
| [`04-cinema-chat-and-jellyfin.sql`](../../server/cinema/04-cinema-chat-and-jellyfin.sql) | Watched-history ingestion from **Jellyfin** and Cinema discovery inside **The Gate**. |
| [`05-gate-v2-chat-reply.sql`](../../server/cinema/05-gate-v2-chat-reply.sql) | Context persistence and grounded replies for **The Gate**. |

### Profile sources & variables

- **TMDB (Vercel, server):** set `TMDB_READ_ACCESS_TOKEN` (recommended) or `TMDB_API_KEY`. Without it, **Discover cinema** reports missing config without affecting Seerr search.
- **Letterboxd CSV:** expand **Discover cinema** (`+`) -> **Import Letterboxd history** and upload `watched.csv` or `ratings.csv` (ingested in 25-title batches via `/api/cinema/import-letterboxd`).
- **Letterboxd circle (RSS):** in **Settings -> The Cinema**, add public Letterboxd handles to sync recent watches into **Your cinema** (`/api/cinema/sync-letterboxd`).
- **Jellyfin (The Beast):** `server/music/muse_sync.py` reads `JELLYFIN_URL`, `JELLYFIN_API_KEY`, and user mapping from `/etc/cerberoni/music.env` to publish recent watched titles to Supabase on each `cerberoni-muse-sync.timer` run.

---

## 3. Server variables for Curated Discovery

| Variable (Vercel) | Purpose |
| --- | --- |
| `ORACLE_FREE_API_KEY` | Gemini API key strictly on a **Free Tier** project for Curated Discovery. |
| `ORACLE_MUSE_FREE_MODEL` | Lightweight model used by the Curated pilot (e.g., `gemini-3.5-flash-lite` or `gemini-3.1-flash-lite`). |
| `ORACLE_MUSE_DAILY_LIMIT` | Daily site-wide cap for new Curated runs (`1` to `20`/`30` depending on quota). |
| `MUSE_CATALOG_TOKEN` | ListenBrainz token for public catalog queries from Vercel. |
| `TMDB_READ_ACCESS_TOKEN` / `TMDB_API_KEY` | Read-only TMDB catalog access for **The Cinema** and **The Gate**. |

> **Privacy boundary:** private prompts and sensitive user data are never sent to `ORACLE_FREE_API_KEY`. Usage metrics record token counts without storing private content.

[CERBERONI Architecture](architecture.md) · [Card Engine Guide](card-engine.md) · [Homeserver Guide](homeserver.md) · [QA Guide](qa.md)
