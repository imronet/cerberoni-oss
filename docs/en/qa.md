<img src="../../public/cerberoni-192.png" width="48" height="48" alt="" />

[Español](../qa.md) · **English**

# QA & Operational Activation Guide

Pre-merge and post-merge verification checklist along with activation steps for **AI Monitor** and **Step-up MFA (AAL2)**.

---

## 1. Automated validation

Before merging frontend or shared library changes (also enforced by `.github/workflows/ci.yml`):

```bash
pnpm typecheck
pnpm test
pnpm build
pnpm qa:export-csv -- --check
```

To generate a JUnit XML report or export the ISTQB traceability matrix ([`docs/qa/test-traceability-matrix.md`](../qa/test-traceability-matrix.md)) to Jira/Xray-compatible CSV:

```bash
pnpm test:junit
pnpm qa:export-csv -- --out qa-traceability.csv
```

For Python worker changes (`server/music/` and `server/library/`):

```bash
python -m unittest discover -s server/music -p "test_*.py"
python -m unittest discover -s server/library -p "test_*.py"
```

On frontend PRs, inspect the **Vercel Preview** on both desktop (`1440p` / `1080p`) and mobile (`<= 760px`).

---

## 2. Manual checklist per module

Start with what changed in the PR using an authorized account (and disposable items for deletion or download checks):

| Area | What to test | Expected result |
| --- | --- | --- |
| **Login & permissions** | Sign in with Google in a private window as owner and guest. | Each account sees only its authorized modules and actions; disallowed operations remain blocked in SQL. |
| **The Gate (Chat)** | Ask for filtered picks ("2025 comedy movies"), follow up ordinally ("similar to #2"), ask for an artist's EPs, and switch **Español / English**. | Grounded replies with concise thread summary titles, adaptive 2x2 cards (max 4), smooth CSS text/card reveals, inner scrollbar spacing, and zero dead voids. |
| **The Cinema (Explore & Library)** | Search a title, inspect **Your cinema** (Jellyfin + Letterboxd), test **Discover cinema** including **From your library** (`All \| Movies \| TV`), and open a deletion review in **Library**. | Complete breadcrumbs (`CERBERONI > The Cinema > Explore / Library`), unwatched Jellyfin items shown without a Request button under **From your library**, intrinsic right-column card heights, deletion blocked until exact title is typed, and matched qBittorrent torrents displayed with toggle, hardlink-aware space estimate, and `Shared pack` badge where applicable. |
| **The Muse (Music)** | Search by song title and artist, play the 30-second preview, and verify direct link lookup. Shuffle Quick and Curated in **Discover music**. | Up to four public catalog results and five recommendations when enough matches exist. Selecting a result shows metadata and preview without automatic downloads. |
| **The Courier (Telegram)** | Send a local test delivery to your linked Telegram and check status in **The Archive**. | Cover presentation card, MP3/M4A playable inline, other formats as document, and confirmed temporary staging cleanup. |
| **The Archive (Activity)** | Switch between `All \| Cinema \| Music \| Queries`, filter by status, and expand a row. | Disk, library, and delete-review checks appear in Queries from the first page. Cinema and Music show requests. |
| **Card Engine & Mythic Signal 02** | Test desktop (expanded and collapsed sidebar) and mobile (drawer, collapsible cards, `+`, and `Esc`). | Exact topbar/sidebar seam (`58px`), left-column anchored composer on desktop, bone submit button, thin dark scrollbar with gutter, and focus return after closing `+`. |
| **The Throne (Settings, SemVer & 2FA)** | Switch language in **Settings -> General**, verify `FE`/`BE` SemVer stamp on the Pentium N3530 card, and open **Administration** on a fresh session. | UI switches cleanly between ES/EN, SemVer stamp matches `lib/version.ts` / `README.md`, and 6-digit TOTP (`AAL2`) is required before exposing Administration or AI Monitor. |

### Apple Music catalog and previews

1. Apply [`14-apple-music-search-quota.sql`](../../server/music/14-apple-music-search-quota.sql) to the Supabase instance used by Preview. With an authorized account, verify that the 11th search in a minute displays the quota message and another account can still search. Verify that an unauthorized account receives `403`.
2. In The Gate, ask for EPs by artist and year, then for a specific title and a song link with `?i=`. Reopen the saved results and check the storefront, metadata, and 30-second preview in Music.
3. On iPhone Safari and the installed app, verify first-tap playback and that switching cards or screens stops prior playback. Check pause, the 30-second limit, backgrounding, resuming with a fresh tap, VoiceOver, and no audio request before the tap. Albums and recommendations without a preview retain their links.
4. In The Muse, verify that results, loading, and errors occupy the **Recent submissions** slot. During a search and during a preview, use the header close button or press `Esc` from inside the card and check that focus returns to the composer.
5. Leave results open in The Muse and navigate from a catalog result in The Gate. Verify that the welcome stays at the top and that closing the preview clears the composer, stops 30-second playback, and returns **Recent submissions**.

### Reporting an issue
Include **screen + steps + expected vs. actual behavior**, plus browser, timestamp, and job ID if present. Always redact third-party emails, link tokens, and credentials from screenshots or logs.

---

## 3. Activating AI Monitor (`OracleMonitor`)

1. Apply [`03-oracle-monitor.sql`](../../server/cerberoni/03-oracle-monitor.sql) in Supabase after Administration migrations (`01`, `02`). Generate a dedicated server key and its SHA-256 digest in PowerShell 7:

   ```powershell
   $oracleWriter = [Convert]::ToHexString([System.Security.Cryptography.RandomNumberGenerator]::GetBytes(32)).ToLowerInvariant()
   $oracleDigest = [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($oracleWriter))).ToLowerInvariant()
   $oracleWriter
   $oracleDigest
   ```

2. Store `$oracleWriter` in Vercel as server env var `ORACLE_USAGE_WRITE_KEY`. In Supabase, store only `$oracleDigest`:

   ```sql
   update homelab_private.oracle_monitor_settings
   set writer_digest = decode('PASTE_DIGEST_HERE', 'hex')
   where singleton;
   ```

3. Deploy the frontend, trigger a **The Gate** turn or **Curated** run, and refresh **Settings -> Administration -> AI Monitor**.

On Free Tier, estimated spend is zero. If billing is enabled on The Gate's project, set `ORACLE_GATE_PLAN=paid` and configure per-model rates in `ORACLE_USAGE_RATES` (`input`, `output`, `cached` in USD per 1M tokens; `search` in USD per search). [Official Gemini Pricing](https://ai.google.dev/gemini-api/docs/pricing)

---

## 4. Activating Step-up MFA (`AAL2`) in The Throne

1. Apply [`04-inner-sanctum-mfa.sql`](../../server/cerberoni/04-inner-sanctum-mfa.sql) in **Supabase -> SQL Editor** after `01`, `02`, and `03` in `server/cerberoni/`.
2. Deploy the frontend and open **Settings -> Administration** with the owner account.
3. Click **Set up authenticator**, scan the QR code (or copy the manual secret) into your TOTP app, and enter the 6-digit code.
4. Sign out, sign back in with Google, and open **Settings -> Administration**: it must prompt for the 6-digit TOTP code before displaying accounts, cleanup, or AI Monitor.

[CERBERONI Architecture](architecture.md) · [Card Engine Guide](card-engine.md) · [Homeserver Guide](homeserver.md)
