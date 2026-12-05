import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "e1e1e1e1-0000-4000-8000-000000000001";
const stranger = "e1e1e1e1-0000-4000-8000-000000000002";
const digest = (value) => createHash("sha256").update(value).digest("hex");
const tokenHash = digest("device-token");
const deviceHash = digest("second-device");
const rateHash = digest("rate-limit-device");
const legacyEvent = digest("legacy-event");

let db;
async function query(sql, ...params) {
  return (await db.query(sql, params)).rows;
}

async function value(sql, ...params) {
  return Object.values((await query(sql, ...params))[0])[0];
}

async function asRole(role, action) {
  await db.exec("set role " + role);
  try {
    return await action();
  } finally {
    await db.exec("reset role");
  }
}

before(async () => {
  db = await PGlite.create();
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create schema homelab_private;
    create table auth.users (id uuid primary key);
    create table auth.mfa_factors (user_id uuid, status text);
    create table homelab_private.accounts (email text, enabled boolean, is_admin boolean);
    create function auth.uid() returns uuid language sql stable as $$
      select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    create function auth.jwt() returns jsonb language sql stable as $$
      select jsonb_build_object('aal', current_setting('request.jwt.claim.aal', true));
    $$;
    create function homelab_private.google_session() returns boolean language sql stable as $$ select true; $$;
    create function homelab_private.account_email(uuid) returns text language sql immutable as $$ select $1::text; $$;
  `);
  for (const migration of [
    "01-inner-sanctum-schema", "02-vault-and-ledger", "03-vault-secondary-flag",
    "04-statement-imports", "05-sentinel-email", "06-sentinel-ios-and-merge", "07-ledger-cursor-and-read-paths",
    "08-card-aliases-and-sentinel-coverage", "09-hardening-reversals-and-dedup", "10-sentinel-rappi-family-dedup",
    "11-recategorizer-and-rules",
  ]) {
    const sql = await readFile(new URL(`../server/treasury/${migration}.sql`, import.meta.url), "utf8");
    await db.exec(sql);
    if (
      migration === "09-hardening-reversals-and-dedup" ||
      migration === "10-sentinel-rappi-family-dedup" ||
      migration === "11-recategorizer-and-rules"
    ) {
      // Verify recent migrations are strictly idempotent.
      await db.exec(sql);
    }
    if (migration === "05-sentinel-email") {
      await query("select public.treasury_ingest_quarantine($1)", {
        ...alert("legacy-event", "2026-09-20T06:00:00Z"), source_channel: "email_worker",
      });
    }
  }
  await query("insert into auth.users values ($1), ($2)", owner, stranger);
  await query("insert into auth.mfa_factors values ($1, 'verified')", owner);
  await query("insert into homelab_private.accounts values ($1, true, true), ($2, true, false)", owner, stranger);
  await query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', 'aal2', false)", owner);
  for (const [index, hash] of [tokenHash, deviceHash, rateHash].entries()) {
    await asRole("authenticated", () => value("select public.treasury_sentinel_create_device($1, $2, 'cerb_sent_11')",
      "Test device " + index, hash));
  }
});

after(async () => { await db?.close(); });

function alert(key, happenedAt, patch = {}) {
  return {
    source_event_hash: digest(key), occurred_at: happenedAt, booking_date: happenedAt.slice(0, 10),
    direction: "debit", amount_minor: 1000000, currency: "COP", merchant_or_desc: "Café Aurora",
    raw_summary_sanitized: "", parse_status: "parsed", ...patch,
  };
}

const email = (payload) => asRole("service_role", () => value("select public.treasury_ingest_quarantine($1)", payload));
const device = (payload, hash = tokenHash) => asRole("service_role", () => value(
  "select public.treasury_sentinel_device_ingest($1, $2)", hash,
  payload ? { source_kind: "ios_wallet", ...payload } : null,
));
const inbox = () => asRole("authenticated", () => value("select public.treasury_sentinel_inbox()"));
const findAlert = (hash) => value("select to_jsonb(i) from treasury.ingestion_inbox i where source_event_hash = $1", hash);

test("device write RPC enforces revocation, write-only grants, rate limit and heartbeat", async () => {
  assert.equal(await device(null, digest("unknown")), "unauthorized");
  await assert.rejects(asRole("authenticated", () => value(
    "select public.treasury_sentinel_device_ingest($1, null)", tokenHash,
  )), { code: "42501" });
  await assert.rejects(asRole("service_role", () => value("select public.treasury_sentinel_inbox()")), { code: "42501" });
  await assert.rejects(asRole("service_role", () => value("select count(*) from treasury.ingestion_inbox")), { code: "42501" });
  await assert.rejects(asRole("anon", () => value("select public.treasury_sentinel_resolve_duplicate($1, 'keep_distinct')", owner)),
    { code: "42501" });

  for (let i = 0; i < 60; i++) assert.equal(await device(null, rateHash), "no_payload");
  assert.equal(await device(null, rateHash), "rate_limited");
  const heartbeat = await value("select to_jsonb(d) from treasury.sentinel_devices d where token_hash = $1", rateHash);
  assert.ok(heartbeat.last_seen_at);
  assert.equal(heartbeat.ingested_count, 0);
  await query("update treasury.sentinel_devices set rate_window_at = now() - interval '1 minute' where id = $1", heartbeat.id);
  assert.equal(await device(null, rateHash), "no_payload");
  assert.equal(await asRole("authenticated", () => value("select public.treasury_sentinel_revoke_device($1)", heartbeat.id)), true);
  assert.equal(await device(null, rateHash), "unauthorized");
});

test("migration preserves legacy quarantine rows and their idempotency", async () => {
  const legacy = await findAlert(legacyEvent);
  assert.equal(legacy.status, "pending");
  assert.equal(legacy.source_kind, null);
  assert.equal((await email(alert("legacy-event", "2026-09-20T06:00:00Z"))).inserted, false);
});

test("cross-channel tier one requires merchant similarity > 0, preserves richer descriptions, and deduplicates across ios_wallet/ios_push/ios_sms", async () => {
  // Matching merchant within 60 minutes (inclusive) auto-enriches without overwriting a richer email description.
  const first = alert("email-tier-one", "2026-10-01T10:00:00Z", { account_hint_last4: "5010", merchant_or_desc: "CAFE AURORA CHAPINERO" });
  const wallet = alert("wallet-tier-one", "2026-10-01T11:00:00Z");
  assert.equal((await email(first)).inserted, true);
  assert.equal(await device(wallet), "accepted");
  assert.equal(await device(wallet), "accepted");
  const original = await findAlert(first.source_event_hash);
  const duplicate = await findAlert(wallet.source_event_hash);
  assert.equal(original.merchant_or_desc, "CAFE AURORA CHAPINERO");
  assert.equal(original.account_hint_last4, "5010");
  assert.equal(original.status, "pending");
  assert.equal(duplicate.status, "dismissed");
  assert.equal(duplicate.duplicate_resolution, "auto_enrich");
  assert.equal(duplicate.duplicate_of_inbox_id, original.id);
  assert.equal(duplicate.duplicate_match.time_delta_seconds, 3600);
  assert.equal(await value("select ingested_count from treasury.sentinel_devices where token_hash = $1", tokenHash), 1);

  // Zero merchant similarity within 60 minutes MUST NOT auto-dismiss; it routes to duplicate_review instead.
  const coffee = alert("zero-sim-email", "2026-10-01T14:00:00Z", { account_hint_last4: "5010", merchant_or_desc: "Café Aurora" });
  const pharmacy = alert("zero-sim-wallet", "2026-10-01T14:15:00Z", { account_hint_last4: "5010", merchant_or_desc: "Farmatodo" });
  assert.equal((await email(coffee)).inserted, true);
  assert.equal(await device(pharmacy), "accepted");
  const zeroSimRow = await findAlert(pharmacy.source_event_hash);
  assert.equal(zeroSimRow.status, "duplicate_review");
  assert.equal(zeroSimRow.duplicate_resolution, null);
  assert.equal(zeroSimRow.duplicate_match.merchant_similarity, 0);

  // Generic email subject + wallet within 60 min goes to duplicate_review, and merge_enrich upgrades the generic description.
  const genericEmail = alert("generic-email", "2026-10-04T16:00:00Z", { merchant_or_desc: "Compra aprobada" });
  const walletUpgrade = alert("wallet-upgrade", "2026-10-04T16:05:00Z", { merchant_or_desc: "Café Aurora" });
  await email(genericEmail);
  await device(walletUpgrade);
  const genericDup = await findAlert(walletUpgrade.source_event_hash);
  assert.equal(genericDup.status, "duplicate_review");
  assert.equal(await asRole("authenticated", () => value(
    "select public.treasury_sentinel_resolve_duplicate($1, 'merge_enrich')", genericDup.id,
  )), true);
  assert.equal((await findAlert(genericEmail.source_event_hash)).merchant_or_desc, "Café Aurora");

  // Same-device cross-source dedup between ios_wallet, ios_push, and ios_sms.
  const walletFirst = alert("wallet-first", "2026-10-02T11:00:00Z");
  await device(walletFirst);
  assert.equal(await device({
    ...alert("sms-same-device", "2026-10-02T11:02:00Z", { account_hint_last4: "5011", merchant_or_desc: "CAFE AURORA BOGOTA" }),
    source_kind: "ios_sms",
  }), "accepted");
  assert.equal(await device({
    ...alert("push-same-device", "2026-10-02T11:03:00Z", { merchant_or_desc: "Café Aurora" }),
    source_kind: "ios_push",
  }), "accepted");
  const enrichedWallet = await findAlert(walletFirst.source_event_hash);
  assert.equal(enrichedWallet.account_hint_last4, "5011");
  assert.equal(enrichedWallet.merchant_or_desc, "CAFE AURORA BOGOTA");
  assert.equal((await findAlert(digest("sms-same-device"))).duplicate_resolution, "auto_enrich");
  assert.equal((await findAlert(digest("push-same-device"))).duplicate_resolution, "auto_enrich");
  assert.equal((await email(alert("email-second", "2026-10-02T10:20:00Z", { account_hint_last4: "5011" }))).inserted, false);

  const conflicting = alert("conflicting", "2026-10-03T01:00:00Z", { account_hint_last4: "5012" });
  await email(conflicting);
  const otherAccount = alert("another-account", "2026-10-03T01:00:00Z", { account_hint_last4: "5013" });
  await device(otherAccount);
  assert.equal((await findAlert(otherAccount.source_event_hash)).status, "pending");
});

test("tier two compares merchants through 11 hours and supports all owner+AAL2 decisions", async () => {
  for (const [day, time, action, status] of [
    ["10", "11:01:00", "merge_enrich", "dismissed"],
    ["11", "20:59:59", "discard_duplicate", "dismissed"],
    ["12", "21:00:00", "keep_distinct", "pending"],
  ]) {
    const original = alert("tier-two-original-" + day, `2026-10-${day}T10:00:00Z`, { merchant_or_desc: "CAFE AURORA LTDA" });
    const incoming = alert("tier-two-incoming-" + day, `2026-10-${day}T${time}Z`, { account_hint_last4: "5080" });
    await email(original);
    await device(incoming, deviceHash);
    const pair = (await inbox()).duplicates.find(({ incoming: alert }) => alert.occurred_at.startsWith(`2026-10-${day}`));
    assert.equal(pair.candidate.merchant_or_desc, "CAFE AURORA LTDA");
    assert.equal(pair.incoming.status, "duplicate_review");
    assert.equal(pair.match.merchant_similarity, 1);
    if (day === "10") {
      await query("select set_config('request.jwt.claim.sub', $1, false)", stranger);
      await assert.rejects(inbox(), { code: "42501" });
      await query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', 'aal1', false)", owner);
      await assert.rejects(asRole("authenticated", () => value(
        "select public.treasury_sentinel_resolve_duplicate($1, $2)", pair.incoming.id, action,
      )), { code: "PT428" });
      await query("select set_config('request.jwt.claim.aal', 'aal2', false)");
    }
    assert.equal(await asRole("authenticated", () => value(
      "select public.treasury_sentinel_resolve_duplicate($1, $2)", pair.incoming.id, action,
    )), true);
    assert.equal(await asRole("authenticated", () => value(
      "select public.treasury_sentinel_resolve_duplicate($1, $2)", pair.incoming.id, action,
    )), false);
    await device(incoming, deviceHash);
    assert.equal((await findAlert(incoming.source_event_hash)).status, status);
    assert.equal((await findAlert(original.source_event_hash)).account_hint_last4, action === "merge_enrich" ? "5080" : null);
  }
  const original = alert("beyond-window-original", "2026-10-20T10:00:00Z");
  const late = alert("beyond-window-late", "2026-10-20T21:00:01Z");
  const differentMerchant = alert("different-merchant", "2026-10-20T13:00:00Z", { merchant_or_desc: "Panadería Suroeste" });
  await email(original);
  await device(late);
  await device(differentMerchant);
  assert.equal((await findAlert(late.source_event_hash)).status, "pending");
  assert.equal((await findAlert(differentMerchant.source_event_hash)).status, "pending");
});

async function promote(payload, account, patch = {}) {
  const original = await findAlert(payload.source_event_hash);
  await asRole("authenticated", () => value("select public.treasury_sentinel_promote($1, $2)", original.id, {
    account_id: account, booking_date: original.booking_date, amount_minor: original.amount_minor,
    direction: "debit", entry_kind: "expense", description: original.merchant_or_desc, category_slug: "food", ...patch,
  }));
  return (await findAlert(payload.source_event_hash)).promoted_entry_id;
}

function statement(account, rows) {
  return {
    account_id: account, filename: "example.csv", file_sha256: digest("file"),
    source_format: "csv", entries: rows.map(({ amount, entry, key, date }) => ({
      booking_date: date, entry_kind: "expense", description: "Café Aurora", source: "csv_import",
      dedup_fingerprint: digest(key),
      ...(entry ? { provisional_entry_id: entry, statement_amount_minor: amount } : {
        postings: [{ account_id: account, currency: "COP", amount_minor: amount },
          { system_account_name: "Expense:Food", currency: "COP", amount_minor: -amount }],
      }),
    })),
  };
}

const commit = (payload) => asRole("authenticated", () => value("select public.treasury_import_statement_batch($1)", payload));
const revert = (id) => asRole("authenticated", () => value("select public.treasury_revert_import_batch($1)", id));
const entryState = (id) => value("select to_jsonb(j) from treasury.journal_entries j where id = $1", id);
const postedAmount = (id, account) => value(
  "select sum(amount_minor)::int from treasury.postings where journal_entry_id = $1 and account_id = $2", id, account,
);

test("statement commit serializes promotion, validates stale and repeated targets, and reverts FX without rewriting postings", async () => {
  const account = await value(`insert into treasury.accounts(owner_id, name, institution, account_type, currency)
    values ($1, 'Test Account', 'Test Bank', 'asset_bank', 'COP') returning id`, owner);
  const exact = alert("exact-provisional", "2026-10-25T12:00:00Z", { merchant_or_desc: "Compra aprobada" });
  const fx = alert("fx-provisional", "2026-10-27T12:00:00Z", { currency: "USD", amount_minor: 250 });
  await email(exact);
  await device(fx);
  const exactId = await promote(exact, account, { amount_minor: 990000 });
  const fxId = await promote(fx, account, { amount_minor: 100000, confirm_fx_estimate: true });
  assert.equal((await entryState(fxId)).original_fx_currency, "USD");

  await device(alert("promoted-enrichment", "2026-10-25T12:10:00Z", { amount_minor: 990000 }));
  const promotedDup = await findAlert(digest("promoted-enrichment"));
  assert.equal(promotedDup.status, "duplicate_review");
  assert.equal(promotedDup.duplicate_of_entry_id, exactId);
  assert.equal(await asRole("authenticated", () => value(
    "select public.treasury_sentinel_resolve_duplicate($1, 'merge_enrich')", promotedDup.id,
  )), true);
  assert.equal((await entryState(exactId)).description, "Café Aurora");

  await assert.rejects(commit(statement(account, [
    { amount: -990000, entry: exactId, key: "repeated-first", date: "2026-10-25" },
    { amount: -990000, entry: exactId, key: "repeated-second", date: "2026-10-26" },
  ])), { code: "PT409" });
  assert.equal((await entryState(exactId)).status, "provisional");
  await assert.rejects(commit(statement(account, [
    { amount: -103001, entry: fxId, key: "outside-fx", date: "2026-10-28" },
  ])), { code: "PT409" });
  await assert.rejects(commit(statement(account, [
    { amount: -990000, entry: exactId, key: "outside-date", date: "2026-10-30" },
  ])), { code: "PT409" });

  const batch = statement(account, [
    { amount: -990000, entry: exactId, key: "commit-exact", date: "2026-10-29" },
    { amount: -103000, entry: fxId, key: "commit-fx", date: "2026-10-31" },
    { amount: -100, key: "commit-new", date: "2026-10-31" },
  ]);
  const result = await commit(batch);
  assert.equal(result.reconciled, 2);
  assert.equal(result.inserted, 1);
  assert.equal((await entryState(exactId)).import_batch_id, result.batch_id);
  assert.equal((await entryState(fxId)).dedup_fingerprint, digest("commit-fx"));
  assert.equal(await postedAmount(fxId, account), -103000);
  const ledger = await asRole("authenticated", () => value("select public.treasury_ledger_list(p_account_id => $1)", account));
  assert.equal(ledger.entries.find(({ id }) => id === fxId).postings[0].amount_minor, -103000);
  const cursorLedger = await asRole("authenticated", () => value("select public.treasury_ledger_page(p_account_id => $1)", account));
  assert.deepEqual(cursorLedger.entries, ledger.entries);
  const candidates = await asRole("authenticated", () => value(
    "select public.treasury_statement_match_candidates('2026-10-20', '2026-10-31')",
  ));
  assert.equal(candidates.find(({ id }) => id === fxId).original_fx_currency, "USD");
  const retry = await commit(batch);
  assert.equal(retry.skipped_duplicates, 3);
  assert.equal(retry.reconciled, 0);
  assert.equal(await value("select count(*)::int from treasury.postings where journal_entry_id = $1", fxId), 4);
  assert.equal((await revert(result.batch_id)).reversed_count, 3);
  assert.equal((await entryState(fxId)).status, "provisional");
  assert.equal((await entryState(fxId)).import_batch_id, null);
  assert.equal(await postedAmount(fxId, account), -100000);
  assert.equal(await value("select count(*)::int from treasury.postings where journal_entry_id = $1", fxId), 6);
  assert.equal((await commit(batch)).reconciled, 2);
});

test("ledger searches the full owned history and paginates through 125 entries with tied timestamps", async () => {
  const account = await value(`insert into treasury.accounts(owner_id, name, institution, account_type, currency)
    values ($1, 'Ledger Test', 'Banco Ñandú', 'asset_bank', 'COP') returning id`, owner);
  const offset = await value(`insert into treasury.accounts(owner_id, name, institution, account_type, currency, is_system)
    values ($1, 'Ledger Counter', 'Internal', 'expense', 'COP', true) returning id`, owner);
  await query(`with inserted as (
    insert into treasury.journal_entries (id, owner_id, booking_date, created_at, entry_kind, description, category_slug)
    select lpad(n::text, 32, '0')::uuid, $1, '2025-07-02', '2025-07-02T23:59:59.123456Z', 'expense',
      case when n = 1 then 'Café histórico' else 'Posted expense' end, 'food'
    from generate_series(1, 125) n returning id
  )
  insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
  select id, $1, leg.account_id, 'COP', leg.amount from inserted
  cross join (values ($2::uuid, -100), ($3::uuid, 100)) leg(account_id, amount)`, owner, account, offset);

  const first = () => value("select public.treasury_ledger_page(p_account_id => $1)", account);
  let page = await asRole("authenticated", first);
  assert.equal(page.total, 125);
  const entries = [...page.entries];
  while (page.next_cursor) {
    const cursor = page.next_cursor;
    page = await asRole("authenticated", () => value(`select public.treasury_ledger_page(
      p_account_id => $1, p_before_date => $2, p_before_created_at => $3, p_before_id => $4
    )`, account, cursor.booking_date, cursor.created_at, cursor.id));
    assert.equal(page.total, null);
    entries.push(...page.entries);
  }
  assert.equal(entries.length, 125);
  assert.deepEqual(entries.map(({ id }) => id), [...new Set(entries.map(({ id }) => id))].sort().reverse());
  assert.equal(entries.at(-1).description, "Café histórico");
  for (const [search, count] of [
    ["cafe historico", 1], ["banco nandu", 125], ["2025-07-02", 125],
    ["alimentacion", 125], ["gasto", 125], ["contrapartida", 125],
  ]) {
    const result = await asRole("authenticated", () => value(
      "select public.treasury_ledger_page(p_account_id => $1, p_query => $2, p_labels => $3)",
      account, search, { categories: { food: "Alimentación" }, kinds: { expense: "Gasto" }, accounts: { "Ledger Counter": "Contrapartida" } },
    ));
    assert.equal(result.total, count);
  }
  await assert.rejects(asRole("authenticated", () => value(
    "select public.treasury_ledger_page(p_before_date => '2025-07-02')",
  )), { code: "22023" });
  await query("select set_config('request.jwt.claim.aal', 'aal1', false)");
  try {
    await assert.rejects(asRole("authenticated", first), { code: "PT428" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_opening_balance_date($1)", account)),
      { code: "PT428" });
  } finally {
    await query("select set_config('request.jwt.claim.aal', 'aal2', false)");
  }
  const vault = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
  assert.equal(vault.accounts.find(({ id }) => id === account).balance_minor, -12500);
  assert.equal(await asRole("authenticated", () => value("select public.treasury_opening_balance_date($1)", account)), null);
});

test("Vault aliases and remembered Wallet hints stay owner+AAL2 scoped", async () => {
  const input = {
    name: "Alias Test", institution: "Fixture Bank", account_type: "asset_bank", currency: "COP",
    aliases: [{ kind: "product_hint", value: "Tarjeta débito" }],
  };
  const save = (payload) => asRole("authenticated", () => value("select public.treasury_save_account_with_aliases($1)", payload));
  const { id } = await save(input);
  await assert.rejects(save({ ...input, id, aliases: [{ kind: "last4", value: "1234 5678 9012 3456" }] }), { code: "22023" });

  const wallet = { ...alert("alias-wallet", "2026-11-18T19:33:00Z"), source_kind: "ios_wallet",
    account_hint_last4: "9272", wallet_card_name: "Tarjeta Viajes", account_product_hint: "Tarjeta debito" };
  const rpc = () => value("select public.treasury_sentinel_device_ingest_with_card($1, $2)", tokenHash, wallet);
  await assert.rejects(asRole("authenticated", rpc), { code: "42501" });
  assert.equal(await asRole("service_role", rpc), "accepted");
  const stored = await findAlert(wallet.source_event_hash);
  assert.equal(stored.wallet_card_name, "Tarjeta Viajes");
  const promoteCard = () => asRole("authenticated", () => value("select public.treasury_sentinel_promote_with_alias($1, $2)", stored.id, {
    account_id: id, booking_date: wallet.booking_date, amount_minor: wallet.amount_minor, remember_card: true,
    direction: "debit", entry_kind: "expense", description: "Alias fixture", category_slug: "food",
  }));
  const overview = () => asRole("authenticated", () => value("select public.treasury_vault_with_aliases()"));
  await query("select set_config('request.jwt.claim.aal', 'aal1', false)");
  try {
    await assert.rejects(promoteCard(), { code: "PT428" });
    await assert.rejects(overview(), { code: "PT428" });
  } finally {
    await query("select set_config('request.jwt.claim.aal', 'aal2', false)");
  }
  assert.equal(await promoteCard(), true);
  assert.deepEqual((await overview()).aliases[id], [
    { kind: "last4", value: "9272" },
    { kind: "product_hint", value: "Tarjeta débito" },
    { kind: "wallet_name", value: "Tarjeta Viajes" },
  ]);
  const coverage = await asRole("authenticated", () => value("select public.treasury_sentinel_coverage()"));
  assert.ok(coverage.last_alert && coverage.last_device_seen);
  assert.ok(coverage.connected_devices > 0);
  await assert.rejects(asRole("authenticated", () => value("select count(*) from treasury.account_card_aliases")), { code: "42501" });
});

test("reversals keep original booking_date, release dedup locks, and vault monthly_net_expense excludes future months", async () => {
  const account = await value(`insert into treasury.accounts(owner_id, name, institution, account_type, currency)
    values ($1, 'Reversal Hardening', 'Test Bank', 'asset_bank', 'COP') returning id`, owner);
  const dates = (await query(`select
    (date_trunc('month', (now() at time zone 'America/Bogota')::date))::date::text as this_month,
    (date_trunc('month', (now() at time zone 'America/Bogota')::date) - interval '15 days')::date::text as prev_month,
    (date_trunc('month', (now() at time zone 'America/Bogota')::date) + interval '40 days')::date::text as next_month
  `))[0];

  const vaultExpense = async () => {
    const overview = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
    return overview.totals_by_currency.find(({ currency }) => currency === "COP")?.monthly_net_expense_minor ?? 0;
  };
  const baseline = await vaultExpense();

  // Record a prior-month imported expense, a current-month expense, and a future-month expense.
  const fp = digest("single-reversal-dedup-lock");
  const imported = await commit({
    account_id: account,
    filename: "prev-month.csv",
    file_sha256: digest("prev-month-file"),
    source_format: "csv",
    entries: [{
      booking_date: dates.prev_month,
      entry_kind: "expense",
      description: "Prior month expense",
      category_slug: "food",
      source: "csv_import",
      dedup_fingerprint: fp,
      postings: [
        { account_id: account, currency: "COP", amount_minor: -50000 },
        { system_account_name: "Expense:Food", currency: "COP", amount_minor: 50000 },
      ],
    }],
  });
  assert.equal(imported.inserted, 1);

  await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: dates.this_month,
    entry_kind: "expense",
    status: "reconciled",
    description: "Current month expense",
    category_slug: "food",
    source: "manual",
    postings: [
      { account_id: account, currency: "COP", amount_minor: -30000 },
      { system_account_name: "Expense:Food", currency: "COP", amount_minor: 30000 },
    ],
  }));

  await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: dates.next_month,
    entry_kind: "expense",
    status: "reconciled",
    description: "Future month expense",
    category_slug: "food",
    source: "manual",
    postings: [
      { account_id: account, currency: "COP", amount_minor: -70000 },
      { system_account_name: "Expense:Food", currency: "COP", amount_minor: 70000 },
    ],
  }));

  // Only the current-month 30,000 expense affects current-month net expense (future 70,000 excluded).
  assert.equal(await vaultExpense(), baseline + 30000);

  // Reversing a future-dated entry preserves its future booking_date and leaves current-month net expense untouched.
  const futureEntryId = await value(
    "select id from treasury.journal_entries where description = 'Future month expense' and owner_id = $1",
    owner,
  );
  const futureRev = await asRole("authenticated", () => value("select public.treasury_reverse_entry($1, 'future-corrected')", futureEntryId));
  assert.equal((await entryState(futureRev.id)).booking_date, dates.next_month);
  assert.equal(await vaultExpense(), baseline + 30000);

  // Reverse the prior-month entry individually.
  const origEntryId = await value(
    "select id from treasury.journal_entries where dedup_fingerprint = $1 and owner_id = $2",
    fp, owner,
  );
  const rev = await asRole("authenticated", () => value("select public.treasury_reverse_entry($1, 'corrected')", origEntryId));
  const revEntry = await entryState(rev.id);
  // Reversal keeps v_orig.booking_date (prior month) so current-month net expense stays untouched.
  assert.equal(revEntry.booking_date, dates.prev_month);
  assert.equal(await vaultExpense(), baseline + 30000);

  // Dedup lock was released so the corrected row with the same fingerprint can be re-imported cleanly.
  const reimported = await commit({
    account_id: account,
    filename: "prev-month-fixed.csv",
    file_sha256: digest("prev-month-fixed-file"),
    source_format: "csv",
    entries: [{
      booking_date: dates.prev_month,
      entry_kind: "expense",
      description: "Prior month expense corrected",
      category_slug: "food",
      source: "csv_import",
      dedup_fingerprint: fp,
      postings: [
        { account_id: account, currency: "COP", amount_minor: -45000 },
        { system_account_name: "Expense:Food", currency: "COP", amount_minor: 45000 },
      ],
    }],
  });
  assert.equal(reimported.inserted, 1);
  assert.equal(reimported.skipped_duplicates, 0);

  // Reverting the batch also stamps the reversal with v_orig.booking_date (prior month).
  await revert(reimported.batch_id);
  const batchRevDate = await value(
    "select booking_date::text from treasury.journal_entries where import_batch_id = $1 and entry_kind = 'reversal'",
    reimported.batch_id,
  );
  assert.equal(batchRevDate, dates.prev_month);
  assert.equal(await vaultExpense(), baseline + 30000);
});

test("RappiCard email, Rappi/RappiPay push, and Apple Wallet merge into one pending row via Tier-1 auto_enrich", async () => {
  const pushAlert = {
    ...alert("uber-rappi-push", "2026-12-02T18:00:00Z", {
      institution_hint: "RappiPay",
      direction: "debit",
      amount_minor: 1391100,
      currency: "COP",
      merchant_or_desc: "Uber Trip",
    }),
    source_kind: "ios_push",
  };
  const walletAlert = {
    ...alert("uber-rappi-wallet", "2026-12-02T18:00:05Z", {
      institution_hint: "RappiCard",
      account_hint_last4: "2002",
      direction: "debit",
      amount_minor: 1391100,
      currency: "COP",
      merchant_or_desc: "Uber Trip",
    }),
    source_kind: "ios_wallet",
  };
  const emailAlert = alert("uber-rappi-email", "2026-12-02T18:00:18Z", {
    institution_hint: "RappiCard",
    account_hint_last4: "2002",
    direction: "debit",
    amount_minor: 1391100,
    currency: "COP",
    merchant_or_desc: "Uber Trip",
  });

  assert.equal(await device(pushAlert, tokenHash), "accepted");
  // Even via a second owner device token, ios_wallet merges cleanly with ios_push.
  assert.equal(await device(walletAlert, deviceHash), "accepted");
  assert.equal((await email(emailAlert)).inserted, false);

  const primary = await findAlert(pushAlert.source_event_hash);
  const walletRow = await findAlert(walletAlert.source_event_hash);
  const emailRow = await findAlert(emailAlert.source_event_hash);

  assert.equal(primary.status, "pending");
  assert.equal(primary.institution_hint, "RappiCard");
  assert.equal(primary.account_hint_last4, "2002");
  assert.equal(primary.merchant_or_desc, "Uber Trip");
  assert.equal(walletRow.status, "dismissed");
  assert.equal(walletRow.duplicate_resolution, "auto_enrich");
  assert.equal(walletRow.duplicate_of_inbox_id, primary.id);
  assert.equal(emailRow.status, "dismissed");
  assert.equal(emailRow.duplicate_resolution, "auto_enrich");
  assert.equal(emailRow.duplicate_of_inbox_id, primary.id);
});

test("Sentinel dedup escalates at exact 3601s (60 min + 1s) boundary from Tier 1 to Tier 2", async () => {
  const baseEmail = alert("tier1-edge-email", "2026-10-25T10:00:00Z", {
    account_hint_last4: "5010",
    merchant_or_desc: "CAFE AURORA",
  });
  const at3601 = alert("tier2-edge-3601s", "2026-10-25T11:00:01Z", {
    account_hint_last4: "5010",
    merchant_or_desc: "CAFE AURORA",
  });
  assert.equal((await email(baseEmail)).inserted, true);
  assert.equal(await device(at3601), "accepted");
  const row = await findAlert(at3601.source_event_hash);
  assert.equal(row.status, "duplicate_review");
  assert.equal(row.duplicate_resolution, null);
  assert.equal(row.duplicate_match.time_delta_seconds, 3601);
});

test("Treasury ledger enforces zero-sum for 1 minor unit and large BIGINT values beyond INT4", async () => {
  const account = await value("select id from treasury.accounts where owner_id = $1 and account_type = 'asset_bank' limit 1", owner);
  const largeBigInt = 9_000_000_000_000; // > 2^31 - 1 (INT4 max)

  for (const amount of [1, largeBigInt]) {
    const entry = await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
      booking_date: "2026-10-15",
      entry_kind: "expense",
      status: "reconciled",
      description: `BVA amount ${amount}`,
      category_slug: "food",
      source: "manual",
      postings: [
        { account_id: account, currency: "COP", amount_minor: -amount },
        { system_account_name: "Expense:Food", currency: "COP", amount_minor: amount },
      ],
    }));
    const sum = await value(
      "select coalesce(sum(amount_minor), -1)::bigint as total from treasury.postings where journal_entry_id = $1",
      entry.id,
    );
    assert.equal(Number(sum), 0);
    const rev = await asRole("authenticated", () => value("select public.treasury_reverse_entry($1, 'bva-reset')", entry.id));
    const revSum = await value(
      "select coalesce(sum(amount_minor), -1)::bigint as total from treasury.postings where journal_entry_id = $1",
      rev.id,
    );
    assert.equal(Number(revSum), 0);
  }
});

test("Treasury RPC security matrix denies non-owner (42501) and owner AAL1 (PT428) across every RPC", async () => {
  const account = await value("select id from treasury.accounts where owner_id = $1 and account_type = 'asset_bank' limit 1", owner);
  const anyEntry = await value("select id from treasury.journal_entries where owner_id = $1 limit 1", owner);
  const anyInbox = await value("select id from treasury.ingestion_inbox limit 1");
  const anyDevice = await value("select id from treasury.sentinel_devices limit 1");
  const fakeUuid = "99999999-9999-4999-8999-999999999999";

  const rpcCalls = [
    ["treasury_check_aal2", "select public.treasury_check_aal2()", []],
    ["treasury_vault_overview", "select public.treasury_vault_overview()", []],
    ["treasury_save_account", "select public.treasury_save_account($1)", [{ name: "Denied", account_type: "asset_bank", currency: "COP" }]],
    ["treasury_archive_account", "select public.treasury_archive_account($1, true)", [account]],
    ["treasury_set_account_secondary", "select public.treasury_set_account_secondary($1, true)", [account]],
    ["treasury_record_entry", "select public.treasury_record_entry($1)", [{ booking_date: "2026-10-15", entry_kind: "expense", description: "x", postings: [] }]],
    ["treasury_reverse_entry", "select public.treasury_reverse_entry($1, 'denied')", [anyEntry]],
    ["treasury_import_statement_batch", "select public.treasury_import_statement_batch($1)", [{ account_id: account, entries: [] }]],
    ["treasury_revert_import_batch", "select public.treasury_revert_import_batch($1)", [fakeUuid]],
    ["treasury_import_history", "select public.treasury_import_history()", []],
    ["treasury_sentinel_inbox", "select public.treasury_sentinel_inbox(0)", []],
    ["treasury_sentinel_promote", "select public.treasury_sentinel_promote($1, $2)", [anyInbox, {}]],
    ["treasury_sentinel_dismiss", "select public.treasury_sentinel_dismiss($1)", [anyInbox]],
    ["treasury_sentinel_devices", "select public.treasury_sentinel_devices()", []],
    ["treasury_sentinel_create_device", "select public.treasury_sentinel_create_device('x', $1, 'tok_x')", [digest("x")]],
    ["treasury_sentinel_revoke_device", "select public.treasury_sentinel_revoke_device($1)", [anyDevice]],
    ["treasury_ledger_list", "select public.treasury_ledger_list(10)", []],
    ["treasury_ledger_page", "select public.treasury_ledger_page()", []],
    ["treasury_opening_balance_date", "select public.treasury_opening_balance_date($1)", [account]],
    ["treasury_save_account_with_aliases", "select public.treasury_save_account_with_aliases($1)", [{ name: "Denied" }]],
    ["treasury_vault_with_aliases", "select public.treasury_vault_with_aliases()", []],
    ["treasury_sentinel_coverage", "select public.treasury_sentinel_coverage()", []],
  ];

  // 1. Non-owner with AAL2 -> 42501 on every RPC.
  await query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', 'aal2', false)", stranger);
  for (const [name, sql, params] of rpcCalls) {
    await assert.rejects(
      asRole("authenticated", () => value(sql, ...params)),
      { code: "42501" },
      `Expected 42501 for non-owner on ${name}`,
    );
  }

  // 2. Owner with AAL1 -> PT428 on every RPC.
  await query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', 'aal1', false)", owner);
  for (const [name, sql, params] of rpcCalls) {
    await assert.rejects(
      asRole("authenticated", () => value(sql, ...params)),
      { code: "PT428" },
      `Expected PT428 for owner AAL1 on ${name}`,
    );
  }

  await query("select set_config('request.jwt.claim.aal', 'aal2', false)");
});
