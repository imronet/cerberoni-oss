# CERBERONI — Feature-to-Test Traceability Matrix & ISTQB QA Strategy

**Version:** FE v2.20.2 · BE v1.17.0  
**Scope:** Full automated verification across Node.js, PGlite SQL, Python homelab workers, and Cloudflare Email Worker.

---

## 1. Executive QA Strategy

CERBERONI enforces a deterministic, USD 0 offline verification strategy aligned with **ISTQB Foundation / Test Analyst** standards:

1. **Test Pyramid & Layer Isolation**
   - **Unit & Domain Logic (`Node`, `Python`, `Static`):** Pure deterministic validation of ledger math (`BigInt` minor units), statement parsers, Sentinel alert extraction, Oracle loop bounds, i18n parity, and TypeScript static compilation (`tsc --noEmit`).
   - **Database & Security Contracts (`PGlite`):** Full Postgres 17 in-memory execution of incremental SQL migrations (`server/**/*.sql`), validating `SECURITY DEFINER` RPCs, `set search_path = ''`, `RLS` (`AS RESTRICTIVE` + `AS PERMISSIVE`), `AAL2` step-up MFA enforcement (`PT428`), non-owner denial (`42501`), and double-entry zero-sum invariants.
   - **Worker Resilience (`Python unittest`):** Process-group isolation, `killpg` timeout escalation, transient vs permanent error classification, journal reconciliation, and hardlink-aware deletion contracts without live network or paid API calls.

2. **Risk-Based Testing (RBT) Priorities**
   - **P0 (Critical):** Financial integrity (double-entry zero-sum, `BIGINT` bounds, reversal immutability), authorization & step-up MFA (`AAL2`, `401`/`403`/`42501`/`PT428`), SSRF/Anti-IPI/privacy fail-closed guards, Single Global Slot & destructive delete authorization.
   - **P1 (High):** Cross-channel deduplication windows, statement importer Math Gate, recategorizer rules engine, Oracle parallel slot budgets & timeouts, worker recovery & staging TTL cleanup.
   - **P2 (Medium):** UI Card Engine layout contracts, i18n ES/EN parity, UTF-8 hygiene, zero-emoji enforcement, brand accent resolution.

3. **ISTQB Test Design Techniques Applied**
   - **Equivalence Partitioning (EP):** Money formats (US, CO/EU, integer thousands, currency-less SMS, space after `$`), error classes (4xx permanent vs 429/5xx transient), account classes (`reconciled` vs `provisional` vs `voided`), media types (`movie`, `tv`, `download`).
   - **Boundary Value Analysis (BVA):** `1` minor unit vs `9_000_000_000_000` (`BIGINT` > `INT4`), dedup Tier-1 (`3600s`) vs Tier-2 (`3601s`) vs beyond (`39601s`), `1 MiB` (`1048576` vs `1048577` bytes) RSS cap, parallel `functionCall` `N = slots` vs `N = slots + 1`, staging TTL `now - 3600` vs `now - 3599`.
   - **State Transition:** MFA enrollment/challenge (`aal1` -> `aal2`), Sentinel inbox (`pending` -> `duplicate_review` -> `promoted`/`dismissed`), journal entries (`provisional` -> `reconciled` -> `reversed`), worker job lifecycle (`pending` -> `running` -> `done`/`failed`).
   - **Security/RLS:** Non-owner (`42501`), owner `AAL1` (`PT428`), expired/missing JWT (`401`), Anti-IPI Unicode tag stripping, Letterboxd SSRF redirect blocking.

---

## 2. Feature-to-Test Traceability Matrix

| Test ID | Domain / Feature | Risk Level | ISTQB Technique | Automated Test File & Case | Layer |
| --- | --- | --- | --- | --- | --- |
| `TC-TREAS-001` | Double-Entry Zero-Sum & BIGINT Minor Units | P0 | BVA | `tests/treasury-ledger.test.mjs` :: `toMinorUnits parses COP/USD/EUR inputs into exact integer cents without float drift` | Node |
| `TC-TREAS-002` | Posting Balance & Single-Leg Rejection | P0 | EP | `tests/treasury-ledger.test.mjs` :: `assertBalancedPostings accepts balanced entries and rejects unbalanced or single-leg entries` | Node |
| `TC-TREAS-003` | Zero Double Counting & GMF Tax Routing | P0 | EP | `tests/treasury-ledger.test.mjs` :: `zero double counting: transfers and card payments contribute 0 to net expenses; GMF routes strictly to Expense:Taxes:GMF` | Node |
| `TC-TREAS-004` | SQL Ledger Zero-Sum at `1` Minor Unit & `BIGINT` (`9e12`) | P0 | BVA | `tests/treasury-sentinel-sql.test.mjs` :: `Treasury ledger enforces zero-sum for 1 minor unit and large BIGINT values beyond INT4` | PGlite |
| `TC-TREAS-005` | Prior-Month & Future-Dated Reversal Invariants | P0 | BVA | `tests/treasury-sentinel-sql.test.mjs` :: `reversals keep original booking_date, release dedup locks, and vault monthly_net_expense excludes future months` | PGlite |
| `TC-TREAS-006` | Treasury RPC Security Matrix (`AAL1` `PT428` vs Non-Owner `42501`) | P0 | Security/RLS | `tests/treasury-sentinel-sql.test.mjs` :: `Treasury RPC security matrix denies non-owner (42501) and owner AAL1 (PT428) across every RPC` | PGlite |
| `TC-TREAS-007` | Recategorizer Immutability of `raw_description` & `reconciled` Entries | P0 | State Transition | `tests/treasury-recategorizer-sql.test.mjs` :: `reclassifying reconciled and provisional entries preserves zero-sum postings, bank legs, and raw_description` | PGlite |
| `TC-TREAS-008` | Recategorizer Denial on `voided`, `reversal`, & Cross-Class Swaps | P0 | EP | `tests/treasury-recategorizer-sql.test.mjs` :: `reclassify rejects voided, reversal, reversed, non-category accounts, cross-class accounts, and transfer category swaps` | PGlite |
| `TC-TREAS-009` | Recategorizer Rules Engine Precedence & Direction Guards | P1 | EP | `tests/treasury-recategorizer.test.mjs` :: `rule precedence enforces priority asc, exact before contains, and longest pattern first` | Node |
| `TC-TREAS-010` | Statement Importers Math Gate & ZIP Inflation Cap | P0 | BVA | `tests/treasury-importers.test.mjs` :: `Math Gate adds exact minor units across large intermediate totals and rejects out-of-range results` | Node |
| `TC-TREAS-011` | MFA Step-Up Phase & `PT428` Precondition Matching | P0 | State Transition | `tests/mfa.test.mjs` :: `resolveMfaPhase enforces verified factor presence alongside AAL2` | Node |
| `TC-MEM-001` | Memory Migration Idempotency & Hidden Bridge Account Isolation | P0 | Security/RLS | `tests/treasury-memory-sql.test.mjs` :: `migration 12 is idempotent and hidden bridge accounts never leak into Vault accounts or liquid_cash_minor` | PGlite |
| `TC-MEM-002` | Memory RPC Security Matrix (Non-Owner `42501` vs Owner `AAL1` `PT428`) | P0 | Security/RLS | `tests/treasury-memory-sql.test.mjs` :: `Treasury Memory RPC security matrix denies non-owner (42501) and owner AAL1 (PT428) across every Memory RPC` | PGlite |
| `TC-MEM-003` | Real Free Liquidity Formula, Feb Clamping & Void/Reversal Exclusion | P0 | BVA | `tests/treasury-memory-sql.test.mjs` :: `Real Free Liquidity formula deducts envelopes, pending commitments, and i_owe; ignores owed_to_me, shared receivables, and voided/reversed entries` | PGlite |
| `TC-MEM-004` | Shared USD `pending_fx` Settlement & Contra-Expense Accounting Invariant | P0 | State Transition | `tests/treasury-memory-sql.test.mjs` :: `shared USD commitment enters pending_fx, resolves via contra-expense without inflating Income or distorting month_expenses` | PGlite |
| `TC-MEM-005` | Sentinel Atomic Promotion Linking & Settling Memory Occurrence | P1 | State Transition | `tests/treasury-memory-sql.test.mjs` :: `Sentinel promotion atomically links and settles a confirmed Memory occurrence` | PGlite |
| `TC-MEM-006` | IOU Bridge Settlement (Zero P&L Impact) & Zero-Cash Forgiveness | P0 | State Transition | `tests/treasury-memory-sql.test.mjs` :: `IOU partial/full cash settlement uses bridge accounts without touching Income or Expense, and forgiveness moves zero cash` | PGlite |
| `TC-MEM-007` | Installment Card Guard, Auto-Payoff & Sinking Fund Non-Negative BVA | P1 | BVA | `tests/treasury-memory-sql.test.mjs` :: `installment plans require credit cards, clamp advances, auto-mark paid_off, and sinking funds enforce non-negative boundaries` | PGlite |
| `TC-MEM-008` | Smart Matching (`+/-10d`, `fx_tolerance_bps`) & BigInt Purchase/Travel Simulators | P1 | EP | `tests/treasury-memory-simulators.test.mjs` :: `simulatePurchase computes exact BigInt schedules for 0% vs interest-bearing installments and cash/envelope tradeoffs` | Node |
| `TC-SENT-001` | Webhook HMAC-SHA256 UTF-8 & 5-Minute Replay Window | P0 | Security/RLS | `tests/treasury-sentinel.test.mjs` :: `webhook verifies the exact signed UTF-8 text and enforces the inclusive five-minute window` | Node |
| `TC-SENT-002` | Anti-OTP vs Real Transaction Disambiguation | P0 | EP | `tests/treasury-sentinel.test.mjs` :: `anti-OTP filters authentication keywords and contextual token/PIN codes without dropping real transactions` | Node |
| `TC-SENT-003` | Universal Footer Pruning & Early Non-Transactional Drops | P1 | EP | `tests/treasury-sentinel.test.mjs` :: `Sentinel Rule 1: universal footer pruner strips bank security/support/promo footers before Anti-OTP and extraction` | Node |
| `TC-SENT-004` | Money Format Equivalence Classes (US, CO/EU, Currency-less SMS, `$ `) | P1 | EP | `tests/treasury-sentinel.test.mjs` :: `Sentinel Rule 4: agnostic money formats, BdB currency-less SMS, Bancolombia inverted time, Spanish long dates, and truncated SMS fallback` | Node |
| `TC-SENT-005` | Cross-Channel Tier-1 (`<= 3600s`) Auto-Enrich & Similarity Gate | P1 | BVA | `tests/treasury-sentinel-sql.test.mjs` :: `cross-channel tier one requires merchant similarity > 0, preserves richer descriptions, and deduplicates across ios_wallet/ios_push/ios_sms` | PGlite |
| `TC-SENT-006` | Exact `3601s` Boundary Escalation (Tier 1 -> Tier 2) | P1 | BVA | `tests/treasury-sentinel-sql.test.mjs` :: `Sentinel dedup escalates at exact 3601s (60 min + 1s) boundary from Tier 1 to Tier 2` | PGlite |
| `TC-SENT-007` | Tier-2 `11h` (`39600s` vs `39601s`) Window & Owner+AAL2 Resolution | P1 | BVA | `tests/treasury-sentinel-sql.test.mjs` :: `tier two compares merchants through 11 hours and supports all owner+AAL2 decisions` | PGlite |
| `TC-SENT-008` | Device Write RPC Revocation, Write-Only Grant & Rate Limit | P0 | Security/RLS | `tests/treasury-sentinel-sql.test.mjs` :: `device write RPC enforces revocation, write-only grants, rate limit and heartbeat` | PGlite |
| `TC-SENT-009` | Cloudflare Email Sentinel Static Type Safety | P1 | Static | `workers/treasury-email-sentinel/tsconfig.json` :: `pnpm --dir workers/treasury-email-sentinel exec tsc --noEmit` | Static |
| `TC-ORAC-001` | Parallel `functionCall` Budget Boundary (`N = slots` vs `N = slots + 1`) | P0 | BVA | `tests/pr4-hardening.test.mjs` :: `runBoundedOracleLoop enforces exact N = slots vs N = slots + 1 parallel functionCall boundary` | Node |
| `TC-ORAC-002` | Tool Timeout Race (`Promise.race` on Ignored `AbortSignal`) | P1 | BVA | `tests/pr4-hardening.test.mjs` :: `runBoundedOracleLoop enforces perToolTimeoutMs via Promise.race even when a tool ignores AbortSignal` | Node |
| `TC-ORAC-003` | Free-Tier Privacy Fail-Closed Guard (`shareableChatText`) | P0 | Security/RLS | `tests/pr4-hardening.test.mjs` :: `shareableChatText fails closed on sensitive/private inputs and allows clean Apple Music links` | Node |
| `TC-ORAC-004` | Anti-IPI Sanitization (HTML, Invisible Unicode Tags, `<= 2000` Bytes) | P0 | Security/RLS | `tests/gate-v3-oracle.test.mjs` :: `Anti-IPI sanitization strips HTML, invisible Unicode tags (U+E0000..U+E007F), non-whitelisted fields, and caps bytes <= 2000` | Node |
| `TC-ORAC-005` | Letterboxd SSRF Redirect Guard & Exact `1 MiB` (`1048576` B) Cap | P0 | BVA | `tests/pr4-hardening.test.mjs` :: `fetchLetterboxdRss enforces exact 1 MiB (1048576 bytes) boundary` | Node |
| `TC-ORAC-006` | API JWT Expired (`401`) & Owner+AAL2 Route Guard (`403` / `503`) | P0 | Security/RLS | `tests/pr4-hardening.test.mjs` :: `authenticateUser and requireOwnerAal2 return 401 on missing/expired JWT and enforce owner+AAL2` | Node |
| `TC-ORAC-007` | Sliding-Window Rate Limiter Boundary & Bucket Isolation | P1 | BVA | `tests/pr4-hardening.test.mjs` :: `checkRateLimit bounds requests per window and returns retryAfterSeconds` | Node |
| `TC-ORAC-008` | Catalog Cache Write-Key Digest & Legacy Overload Removal | P0 | Security/RLS | `tests/pr4-hardening.test.mjs` :: `cinema_upsert_catalog requires ORACLE_USAGE_WRITE_KEY digest and drops legacy 1-arg overload` | PGlite |
| `TC-BEAST-001` | Unified Media + qBittorrent Delete Authorization Contract | P0 | Security/RLS | `tests/pr4-hardening.test.mjs` :: `worker_authorize_job supports unified Media + qBittorrent deletion without weakening least privilege` | PGlite |
| `TC-BEAST-002` | Hardlink-Aware Reclaimed Bytes & Shared-Pack Protection | P0 | EP | `server/library/test_unified_delete.py` :: `test_shared_pack_protection_blocks_auto_delete_for_partial_season` | Python |
| `TC-BEAST-005` | Staging TTL Exact Boundary (`now - 3600` vs `now - 3599`) | P1 | BVA | `server/music/test_worker_resilience.py` :: `test_prune_stale_staging_removes_only_expired_inactive_uuid_folders` | Python |
| `TC-BEAST-006` | `ValueError` Non-Retry vs Stale Keep-Alive `GET` Retry | P1 | EP | `server/music/test_worker_resilience.py` :: `test_malformed_json_raises_value_error_and_stale_get_retries_once` | Python |
| `TC-BEAST-007` | ListenBrainz / Jellyfin Sync Fault Isolation & Touch Fast-Path | P1 | Regression | `server/music/test_muse_sync.py` :: `test_listenbrainz_due_failure_does_not_block_jellyfin` | Python |
| `TC-UI-001` | 100% ES/EN i18n Key & Placeholder Parity | P2 | Static | `tests/i18n-version.test.mjs` :: `ES and EN dictionaries maintain 100% key parity, non-empty strings, matching placeholders, zero emojis, and zero UTF-8 mojibake` | Node |
| `TC-UI-002` | Zero Emojis & Zero UTF-8 Mojibake Across Code & Docs | P2 | Static | `tests/i18n-version.test.mjs` :: `technical artifacts contain zero emojis and Spanish docs contain zero UTF-8 mojibake` | Static |
| `TC-UI-003` | Card Engine Inline Row Slot & Library Filtering | P2 | EP | `tests/workspace-library.test.mjs` :: `computeInlineRowSlot anchors inline expansion cleanly beneath the selected row across varying column counts` | Node |
| `TC-UI-004` | Workspace Navigation & Capabilities Tab Filtering | P2 | EP | `tests/workspace-navigation.test.mjs` :: `allowedSettingsTabs filters tabs by account capabilities` | Node |
| `TC-UI-005` | Transient Slot Handoff Invalidation | P2 | State Transition | `tests/workspace-transient-slot.test.mjs` :: `a handoff invalidates loading, completed, and error content in the same route` | Node |

---

## 3. Residual Risk & Deferred Scope

- **Browser E2E (Playwright / Chromium):** Intentionally **out of scope** for this repository's CI pipeline to keep feedback loops under 15 seconds with zero headless browser dependencies. Full end-to-end visual and DOM flows (Google OAuth UI, Card Engine responsive breakpoints, mobile sheet focus traps, and PDF/XLSX client-side parsing) are deferred to the future standalone **Demo Repo** and covered today via manual preview checklists in [docs/qa.md](../qa.md).
- **Live Paid External APIs:** Gemini API, Apple Music catalog, ListenBrainz, and Resend/Telegram network calls are deterministic/stubbed in CI (`USD 0` offline).
