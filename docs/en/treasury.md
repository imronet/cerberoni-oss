<img src="../../public/cerberoni-192.png" width="56" height="56" alt="" />

[Español](../treasury.md) · **English**

# The Inner Sanctum -> The Treasury (Slice 0 + Slice 1)

**The Treasury** is CERBERONI's private personal finance module inside **The Inner Sanctum**. It runs on a 100% deterministic **append-only double-entry accounting** architecture in `BIGINT` minor units (cents, zero floats) with strict owner + Step-up MFA (`AAL2`) isolation.

---

## 1. Security model and defense in depth (Slice 0)

- **Private `treasury` schema:** lives outside `public` and must remain **excluded** from PostgREST *Exposed schemas* in Supabase. All privileges on `treasury` and its tables are revoked from `public`, `anon`, and `authenticated`.
- **Strict owner + `AAL2` enforcement:**
  - `treasury.assert_owner_aal2()` requires a Google OAuth session, an active `is_admin = true` account in `homelab_private.accounts`, JWT `aal = 'aal2'`, and a verified TOTP factor in `auth.mfa_factors`.
  - Every table (`accounts`, `journal_entries`, `postings`) enforces `AS RESTRICTIVE` + `AS PERMISSIVE` RLS policies scoped to `owner_id = (select auth.uid())` and `(select auth.jwt() ->> 'aal') = 'aal2'`.
  - Treasury owner RPCs use `SECURITY DEFINER`, `SET search_path = ''`, and check `treasury.assert_owner_aal2()` before accessing data. The write-only `treasury_ingest_quarantine` RPC grants execute permission only to `service_role`.
- **Next.js server guard:** `requireOwnerAal2()` in [`lib/server-auth.ts`](../../lib/server-auth.ts) verifies the JWT signature (`auth.getUser`), owner role (`my_access`), and `AAL2` (`treasury_check_aal2`), returning `401` (`unauthenticated`), `403` (`forbidden`), or `403` (`aal2_required`) with `Cache-Control: no-store`.
- **Hidden from The Garden:** navigation and `/tesoreria`, `/tesoreria/libro-mayor`, and `/tesoreria/memoria` routes are omitted for non-owner accounts, and the UI wraps the entire module in [`InnerSanctumGate`](../../app/inner-sanctum-gate.tsx) so zero financial queries run until `AAL2` is verified.

---

## 2. Double-entry sign convention (Slice 1)

- **Integer minor units (`BIGINT`):** all amounts are stored in cents (`amount_minor`, fixed 2 decimals). Zero floats.
- **Locked sign convention:**
  - **Debit = positive (`+`)**, **Credit = negative (`-`)**.
  - **Assets (`asset_bank`, `asset_wallet`, `asset_cash`):** positive balance = cash owned.
  - **Liabilities (`liability_credit_card`, `liability_loan`):** negative balance = debt owed; positive balance = credit balance/overpayment. Creating a card with opening debt `D > 0` posts `Credit Liability (-D)` and `Debit Equity:OpeningBalances (+D)`.
  - **Net worth per currency:** `SUM(asset_balances) + SUM(liability_balances)`.
  - **Card utilization:** `max(0, -balance_minor) / credit_limit_minor`.
- **Zero double counting:** transfers (`asset <-> asset`) and card payments (`liability <-> asset`) contribute `$0` to net expenses. Optional Colombian **4x1000 (GMF)** tax routes strictly to `Expense:Taxes:GMF`.
- **Colombia 4x1000 exemption rule:** partial unique index `uq_treasury_accounts_single_gmf_exempt` enforces at most 1 active real exempt account (350 UVT cap) per owner.
- **Append-only Postgres invariants:**
  - `trg_postings_balanced` (deferred): enforces `SUM(amount_minor) = 0` per `(journal_entry_id, currency)`.
  - `trg_entry_has_postings` (deferred): enforces at least 2 postings per entry.
  - Immutability triggers: unconditionally block `DELETE` on `journal_entries` and `postings`, keep `raw_description`, dates, amounts, currencies, and cash/bank/liability/equity legs strictly immutable, allow controlled status promotion on `provisional` entries, and allow guarded `AAL2` reclassification of `display_name` and the same-class category leg (`expense` or `income`) on non-void, non-reversed entries.
  - Partial unique index `uq_treasury_journal_entries_reversal_of`: prevents double reversal of the same entry even under concurrency.

---

## 3. Mandatory operator rollout steps

### Step A — Apply SQL migrations in Supabase

Run in order in the Supabase SQL Editor (after `server/cerberoni/04-inner-sanctum-mfa.sql`):

1. [`server/treasury/01-inner-sanctum-schema.sql`](../../server/treasury/01-inner-sanctum-schema.sql)
2. [`server/treasury/02-vault-and-ledger.sql`](../../server/treasury/02-vault-and-ledger.sql)
3. [`server/treasury/03-vault-secondary-flag.sql`](../../server/treasury/03-vault-secondary-flag.sql) (incremental: adds `is_secondary` on `treasury.accounts` and `public.treasury_set_account_secondary` RPC for the collapsible Secondary accounts drawer in The Vault)
4. [`server/treasury/04-statement-imports.sql`](../../server/treasury/04-statement-imports.sql) (Slice 2: creates `treasury.statement_imports`, `treasury.active_dedup_fingerprints` for idempotent deduplication with safe append-only revert-and-reimport, and `treasury_import_statement_batch`, `treasury_revert_import_batch`, `treasury_import_history` RPCs). Encrypted PDFs are unlocked 100% in browser RAM via `pdfjs-dist` (local bundled worker); neither the password nor raw PDF bytes ever leave the device.
5. [`server/treasury/05-sentinel-email.sql`](../../server/treasury/05-sentinel-email.sql) (Slice 3A, quarantine inbox and Sentinel device registry).
6. [`server/treasury/06-sentinel-ios-and-merge.sql`](../../server/treasury/06-sentinel-ios-and-merge.sql) (Slice 3B: iPhone ingestion, duplicate review, and provisional statement reconciliation).
7. [`server/treasury/07-ledger-cursor-and-read-paths.sql`](../../server/treasury/07-ledger-cursor-and-read-paths.sql) (Ledger search across the full history and pagination by booking date, creation time, and ID). Apply before deploying FE v2.14.1. Imports query the latest active opening-balance date directly, and The Vault reuses aggregated balances.
8. [`server/treasury/08-card-aliases-and-sentinel-coverage.sql`](../../server/treasury/08-card-aliases-and-sentinel-coverage.sql) (private account aliases and Sentinel coverage). Apply before FE v2.15.0 and the updated Wallet ingest route.
9. [`server/treasury/09-hardening-reversals-and-dedup.sql`](../../server/treasury/09-hardening-reversals-and-dedup.sql) (accounting and Sentinel hardening: reversals stamp `v_orig.booking_date`, `monthly_net_expense` enforces an upper `< next_month` bound, `treasury_reverse_entry` releases `active_dedup_fingerprints`, `ios_sms` is enabled, Tier-1 requires `merchant_similarity > 0` without letting `ios_wallet` overwrite richer descriptions, and cross-source dedup spans `ios_wallet`, `ios_push`, and `ios_sms` on the same device). Apply before FE v2.16.0 / BE v1.14.0.
10. [`server/treasury/10-sentinel-rappi-family-dedup.sql`](../../server/treasury/10-sentinel-rappi-family-dedup.sql) (cross-channel dedup across the `RappiCard` / `RappiPay` issuer family with `RappiCard` upgrade on enrich, plus cross-`source_kind` `ios_sentinel` dedup across separate owner device tokens). Apply before FE v2.18.1 / BE v1.15.1.
11. [`server/treasury/11-recategorizer-and-rules.sql`](../../server/treasury/11-recategorizer-and-rules.sql) (Deterministic Recategorizer and rules: immutable `raw_description` and editable `display_name` columns with historical backfill, private `treasury.categorization_rules` table with `AS RESTRICTIVE` owner + `AAL2` RLS, `treasury_reclassify_entry`, `treasury_reclassify_batch`, `treasury_categorization_rules_list`, `treasury_categorization_rule_save`, and `treasury_categorization_rule_delete` RPCs, plus `p_uncategorized_only` filtering in `treasury_ledger_page`). Apply before FE v2.19.0 / BE v1.16.0.
12. [`server/treasury/12-the-memory.sql`](../../server/treasury/12-the-memory.sql) (Slice 4 — **The Memory**: hidden system bridge accounts `Asset:InformalReceivables` and `Liability:InformalPayables` excluded from Vault and `liquid_cash_minor`, 7 private tables under `AS RESTRICTIVE` owner + `AAL2` RLS, 10 atomic 1-hop `public.treasury_memory_*` RPCs, and optional atomic `memory_occurrence_id` settlement inside `public.treasury_sentinel_promote_with_alias`). Apply before FE v2.20.0 / BE v1.17.0.

### Step B — Verify `treasury` is NOT in PostgREST Exposed schemas

In Supabase Dashboard go to **Project Settings -> Data API -> Exposed schemas**:
- Confirm `public` is listed and **`treasury` is NOT listed**.
- Verify in SQL that `authenticated` and `anon` lack `USAGE` on `treasury`:

```sql
select has_schema_privilege('authenticated', 'treasury', 'USAGE') as exposed_to_auth,
       has_schema_privilege('anon', 'treasury', 'USAGE') as exposed_to_anon;
-- Expected result: false, false
```

### Step C — Run the first encrypted backup (PostgreSQL 17+) and restore test

Supabase Free includes no automatic backups. The backup kit in [`scripts/treasury-backup/`](../../scripts/treasury-backup/) streams `pg_dump | age` (`treasury` schema) along with `public.treasury_*` RPC definitions (`psql | age` as `.rpcs.sql.age`) directly under `umask 077` so plaintext never touches disk. `--verify-restore` validates the TOC, companion RPCs, and disposable restores with minimal Supabase stubs under `--test-db-uri`.

1. Install `postgresql-client-17` and `age` on The Beast (or backup host):

```bash
sudo apt-get update && sudo apt-get install -y postgresql-client-17 age
```

2. Generate an `age` keypair (store the private key off-server in your password manager; keep only the public `age1...` recipient on the server):

```bash
age-keygen -o treasury-backup.age.key
chmod 600 treasury-backup.age.key
```

3. Create `/etc/cerberoni/treasury-backup.env` (`chmod 600`, never commit to Git):

```bash
TREASURY_PG_URI="postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require"
TREASURY_BACKUP_DIR="/DATA/Backups/treasury"
TREASURY_BACKUP_AGE_RECIPIENT="age1..."
TREASURY_BACKUP_RETENTION_DAYS="30"
```

4. Install the script and `systemd` timer on The Beast:

```bash
sudo install -m 755 scripts/treasury-backup/backup-treasury.sh /usr/local/bin/backup-treasury.sh
sudo install -m 644 scripts/treasury-backup/cerberoni-treasury-backup.service /etc/systemd/system/
sudo install -m 644 scripts/treasury-backup/cerberoni-treasury-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now cerberoni-treasury-backup.timer
```

5. Trigger the first backup and run restore verification (including optional disposable Postgres dry-run using `--no-owner --no-acl`):

```bash
sudo systemctl start cerberoni-treasury-backup.service
sudo journalctl -u cerberoni-treasury-backup.service -n 20 --no-pager

# TOC verification (on a host holding the private age key):
TREASURY_BACKUP_AGE_IDENTITY=./treasury-backup.age.key \
  ./scripts/treasury-backup/backup-treasury.sh \
  --verify-restore /DATA/Backups/treasury/cerberoni-treasury-YYYYMMDDTHHMMSSZ.dump.age

# Optional full dry-run against a disposable local PostgreSQL instance:
TREASURY_BACKUP_AGE_IDENTITY=./treasury-backup.age.key \
  ./scripts/treasury-backup/backup-treasury.sh \
  --verify-restore /DATA/Backups/treasury/cerberoni-treasury-YYYYMMDDTHHMMSSZ.dump.age \
  --test-db-uri "postgresql://postgres:postgres@127.0.0.1:5432/treasury_restore_test"
```

The same script can also run inside a private scheduled GitHub Actions workflow using repository secrets (`TREASURY_PG_URI`, `TREASURY_BACKUP_AGE_RECIPIENT`) and uploading only the encrypted `.dump.age` artifact.

## Importing statements

The importer accepts `.xls`, `.xlsx`, `.csv`, and `.pdf`. It supports Bancolombia savings statements (XLS, XLSX, PDF, and `Sucursal Virtual Personas` `Movimientos: Cuentas` exports), along with Cuenta Nu, RappiCuenta (2026 layouts including pockets/vaults), Nequi, Lulo Bank, and Banco de Bogotá savings PDFs. It also imports Global66 monthly statements and account movement exports in COP, USD, and EUR. It verifies Global66, RappiCuenta, and dale! statements that report no activity for the period and have matching opening and closing balances.

The importer also supports Banco de Bogotá Mastercard and Visa statements (CCA), RappiCard statements (Davivienda / RappiPay), GuamaCard invoices, and Banco de Bogotá Libre Destino loans (LOC). Credit card imports post purchases and charges as increases in debt and payments and credits as reductions. Select the funding account for any included card payment. Carried-over installments are excluded from new billing cycles. GuamaCard shows the reported closing debt and leaves the Math Gate unverified when the opening balance is unavailable.

For a Libre Destino statement, select the account that funded the previous payment. The preview shows its principal, interest, and itemized fees. The resulting entry reduces the loan principal, debits Finance Charges for interest and fees, and credits the funding account for the full payment.

Check that the opening balance plus the movements matches the closing balance. If the statement identifies its currency, the preview uses that currency and confirmation requires a destination account in the same currency. You can switch the destination account without reloading the file. The browser processes files and passwords in memory. When you confirm an import, CERBERONI sends the selected structured movements and batch metadata. If the statement ends before the account's opening-balance entry, the importer warns that posting those movements will change Vault balances. Reconcile from an earlier opening date to preserve the balances.

The preview shows new rows, provisional entries to reconcile, and potential cross-account duplicates. It checks the same account for an exact amount within four days on either side of the booking date. For an original USD or EUR alert recorded with a COP estimate, it allows a difference of up to 3%. You can remove a match in the preview. Deselect internal transfers or payments that are already posted. The Math Gate uses the complete statement. Reverting the batch restores provisional entries and reverses any settlement adjustments or new entries.

Before confirmation, deterministic smart matching (`lib/treasury/importers/smart-matching.ts` and `lib/treasury/reconcile.ts`) relies strictly on live client Vault metadata, saved aliases (`last4`, Bre-B keys, product hints), and the authenticated owner's profile display name (zero hardcoded PII) to:
- Separate own-account transfers, card/loan payments, and cash advances (`Liability <-> Asset`, while advance fees remain strictly `expense` under finance charges) from third-party P2P transfers, routing third-party P2P rows to `expense` / `income` so Recategorizer rules apply automatically without blocking import.
- Pre-select unique counterpart accounts (or rank ambiguous same-bank card candidates at the top of the selector) and offer a 1-click inline action (**Apply to N matching**) for rows sharing the same normalized description.
- Detect same-statement debt restructuring / novation and rediferido pairs (`+X` / `-X`, net `$0`) and exclude them by default so they neither block import nor inflate expenses/income (still toggleable manually).
- Guard `+/- 4 days` cross-account duplicate matching against false positives by rejecting pairings between retail merchant purchases and third-party P2P transfers of the same amount.

Destination accounts are grouped as in the Vault and sorted alphabetically. Archived accounts appear as disabled options in the secondary and inactive group.

For an XLSX workbook with an unfamiliar layout, select the date, description, and amount columns in the spreadsheet mapper.

When a PDF does not match a known format, CERBERONI looks for a transaction table in the file's text. In the generic PDF fallback, review the date, description, and amount mapping before importing. CSV, XLSX, and PDF mappers support a signed amount or separate debit and credit columns. The importer reads numeric cells formatted as Excel dates and joins consecutive description lines in the same PDF column. If the opening or closing balance is missing, the preview marks the math as unverified.

## The Sentinel

On desktop, Ledger is on the left, with The Sentinel and **Channels and coverage** on the right. On mobile, the cards stack. **Pending** and **Possible duplicates** have independent counts. Coverage shows the last captured alert and registered iPhones that have checked in. Email Worker shows the last stored email alert.

In **The Vault → Edit account**, save multiple Wallet names, four-digit card suffixes, or product hints. During review, **Remember this card for this account** saves the available hints when confirming the entry. A suggestion preselects an active account only when the match is unique and its currency is compatible. Card aliases stay in the private Treasury schema under owner and AAL2 controls.

Open **The Sentinel** in the Ledger to review quarantined bank alerts. Select the destination and a category or counter-account, verify the amount and date, and promote to create a provisional entry. You can also dismiss an alert. Cloudflare and Vercel both discard authentication messages. The webhook sends parsed fields and a bounded plain-text summary to the private inbox. For outgoing Bancolombia Bre-B key transfers, The Sentinel extracts the amount, the last four account digits, the transaction date, and the recipient, including from forwarded alerts.

Apply migrations 05 and 06 in order. Set `SUPABASE_SERVICE_ROLE_KEY` and `TREASURY_SENTINEL_EMAIL_HMAC_SECRET` in Vercel's server environment. Set the same HMAC secret in Cloudflare as `SENTINEL_HMAC_SECRET`. [Email Worker deployment guide](../../workers/treasury-email-sentinel/README.en.md)

In **Sentinel devices**, create a token, copy it while it is visible, and copy the endpoint URL. Configure your iPhone client to send JSON over HTTPS with `POST /api/treasury/sentinel/device-ingest` and `Authorization: Bearer <device-token>`. Check the last heartbeat or revoke the token in the same panel. Each device can make 60 requests per minute.

| Source | Fields |
| --- | --- |
| `ios_wallet` | `merchant`, `amount` (major units, such as `"18000.25"`), `currency` (`COP`, `USD`, or `EUR`), and `card_name` or `account_hint`. |
| `ios_push` | `app_name`, `title`, and `body`. Partially parsed alerts wait for review. |
| `ios_sms` | `body` and optional `sender`, `app_name`, and `title` (for iOS Shortcuts Messages automations). |

Include `source` and a time zone-qualified `occurred_at` in all formats. Reuse the same `external_event_id` on every retry when the client provides one. Sentinel prunes security/promo footers and filters authentication messages, declined transactions (`dropped_declined`), and amount-less operational notices (`dropped_non_transactional`) before storing alerts.

Across email and iPhone sources (`ios_wallet`, `ios_push`, and `ios_sms`, including cross-source alerts from the same device), Tier-1 auto-enrichment triggers only when amount, currency, and compatible account details match within 60 minutes with `merchant_similarity > 0`, while preserving richer descriptions. Matches with `merchant_similarity = 0` or between 60 minutes and 11 hours route to the **Dedup Inbox** so you can merge, discard, or keep alerts distinct.

## Deterministic Recategorizer and Rules

The Ledger separates `raw_description` (the immutable original bank or alert text) from `display_name` (the editable clean merchant label) and searches across both fields case- and diacritic-insensitively.

- **1-hop atomic reclassification (`treasury_reclassify_entry` and `treasury_reclassify_batch`):** works on non-void, non-reversed `provisional` and `reconciled` entries (up to 100 IDs per batch). Updates `display_name` and/or swaps only the same-class category leg (`expense` or `income`) without altering amounts, currencies, dates, or bank/card/liability/equity legs, preserving the deferred zero-sum double-entry invariant. Transfers and card payments allow renaming `display_name` while rejecting category swaps.
- **`Uncategorized` filter:** `treasury_ledger_page(..., p_uncategorized_only => true)` isolates entries booked to fallback `Expense:Other`, `Income:Other`, or missing categories so historical imports can be cleaned up quickly.
- **Deterministic categorization rules (`treasury.categorization_rules`, zero LLMs):** evaluated in [`lib/treasury/recategorizer.ts`](../../lib/treasury/recategorizer.ts) by `priority` ascending, `exact` before `contains`, and longest normalized pattern first. Rules automatically pre-fill clean merchant names and categories during statement imports and Sentinel review, and can be managed from **Rules** in the Ledger toolbar.

## The Memory (Slice 4)

**The Memory** (`/tesoreria/memoria`) extends The Treasury to three first-class views (**Vault**, **Ledger**, and **Memory**) with strict `BIGINT` double-entry accounting and zero LLM calls:

- **Real Free Liquidity (`treasury_memory_overview`):** computed deterministically per currency (primary `COP`):
  `unallocated_liquid_cash_minor = liquid_cash_minor - reserved_sinking_funds_minor - pending_commitments_minor - i_owe_open_minor`.
  Receivables (`owed_to_me_open_minor`) and pending shared repayments (`pending_shared_receivables_minor`) are strictly informational and never inflate free cash. Every query excludes voided and reversed journal entries.
- **Monthly commitments and shared sub-ledger (`recurring_commitments`, `commitment_occurrences`, `shared_participants`, `shared_participant_shares`):** idempotently materializes Bogotá monthly cycles while clamping short months (such as Feb 28/29). Foreign-currency (`USD`/`EUR`) shared occurrences place shares in `pending_fx` until actual COP settlement is confirmed. Settling a share into a Vault account via `treasury_memory_settle_shared_share` posts a balanced **contra-expense** (`Credit Expense:*`, `Debit Vault`) or receivable-bridge entry so repayments never inflate `Income` or distort monthly net expenses.
- **Informal obligations (IOUs), installments, and sinking funds (`informal_obligations`, `installment_plans`, `sinking_funds`):** IOUs settle partially or in full against real Vault accounts via hidden system bridge accounts `Asset:InformalReceivables` and `Liability:InformalPayables` (`is_system = true`, excluded from Vault and `liquid_cash_minor`) without touching `Income` or `Expense`, or close as `forgiven` with zero cash movement. Installment plans require active credit cards and auto-transition to `paid_off` at `installment_count`; sinking funds strictly reject negative allocations or non-positive targets.
- **Sentinel Smart Matching (`lib/treasury/memory-matching.ts`):** deterministically matches incoming Sentinel alerts against pending occurrences by normalized merchant/keywords, `BigInt` `fx_tolerance_bps`, and an inclusive `+/-10`-day window. Upon owner confirmation during promotion, `treasury_sentinel_promote_with_alias` links and settles the occurrence atomically in the same transaction.
- **Deterministic `BigInt` what-if simulators (`lib/treasury/simulators.ts`):** compare purchases (cash now with optional sinking fund draw, 0% or interest-bearing monthly installments, and saving-plan months) and multi-currency travel budgets (`COP`/`USD`/`EUR`, integer FX rates, contingency buffer bps, and `viable` / `tight` / `over_budget` feasibility), ready for reuse in Slice 5 (*The Strategist*).


---

[CERBERONI Architecture](architecture.md) · [Card Engine](card-engine.md) · [Homeserver Guide](homeserver.md) · [QA Guide](qa.md)
