import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "e1e1e1e1-0000-4000-8000-000000000001";
const stranger = "e1e1e1e1-0000-4000-8000-000000000002";
const digest = (value) => createHash("sha256").update(value).digest("hex");

let db;
let copBankId;
let copCardId;
let usdCardId;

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

async function setAuth(sub, aal = "aal2") {
  await query(
    "select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', $2, false)",
    sub,
    aal,
  );
}

async function getSystemAccountId(name, currency = "COP") {
  return value(
    "select id from treasury.accounts where owner_id = $1 and is_system and name = $2 and currency = $3",
    owner,
    name,
    currency,
  );
}

function currentBogotaMonthIso() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(new Date());
  const y = parts.find((p) => p.type === "year").value;
  const m = parts.find((p) => p.type === "month").value;
  return `${y}-${m}-01`;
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
    "01-inner-sanctum-schema",
    "02-vault-and-ledger",
    "03-vault-secondary-flag",
    "04-statement-imports",
    "05-sentinel-email",
    "06-sentinel-ios-and-merge",
    "07-ledger-cursor-and-read-paths",
    "08-card-aliases-and-sentinel-coverage",
    "09-hardening-reversals-and-dedup",
    "10-sentinel-rappi-family-dedup",
    "11-recategorizer-and-rules",
  ]) {
    const sql = await readFile(new URL(`../server/treasury/${migration}.sql`, import.meta.url), "utf8");
    await db.exec(sql);
  }

  await query("insert into auth.users values ($1), ($2)", owner, stranger);
  await query("insert into auth.mfa_factors values ($1, 'verified')", owner);
  await query("insert into homelab_private.accounts values ($1, true, true), ($2, true, false)", owner, stranger);
  await setAuth(owner, "aal2");

  // Apply migration 12 TWICE to prove strict idempotency.
  const migration12 = await readFile(new URL("../server/treasury/12-the-memory.sql", import.meta.url), "utf8");
  await db.exec(migration12);
  await db.exec(migration12);

  // Create real Vault accounts: COP bank with 10,000,000 COP (1,000,000,000 minor), COP credit card, USD credit card.
  copBankId = (await asRole("authenticated", () => value("select public.treasury_save_account($1)", {
    name: "Ahorros Principal",
    institution: "Bancolombia",
    account_type: "asset_bank",
    currency: "COP",
    opening_balance_minor: 1_000_000_000,
  }))).id;

  copCardId = (await asRole("authenticated", () => value("select public.treasury_save_account($1)", {
    name: "RappiCard",
    institution: "RappiCard",
    account_type: "liability_credit_card",
    currency: "COP",
    last4: "4242",
  }))).id;

  usdCardId = (await asRole("authenticated", () => value("select public.treasury_save_account($1)", {
    name: "Global USD Card",
    institution: "Global66",
    account_type: "liability_credit_card",
    currency: "USD",
  }))).id;
});

after(async () => {
  await db?.close();
});

test("migration 12 is idempotent and hidden bridge accounts never leak into Vault accounts or liquid_cash_minor", async () => {
  await setAuth(owner, "aal2");
  const vault = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));

  assert.equal(vault.accounts.length, 3);
  assert.equal(
    vault.accounts.some((a) => a.name === "Asset:InformalReceivables" || a.name === "Liability:InformalPayables"),
    false,
  );
  const copTotal = vault.totals_by_currency.find((t) => t.currency === "COP");
  assert.equal(Number(copTotal.liquid_cash_minor), 1_000_000_000);

  // Confirm hidden bridge accounts are provisioned as system accounts with dedicated non-liquid types.
  const bridges = await query(
    "select name, account_type, is_system from treasury.accounts where owner_id = $1 and currency = 'COP' and name in ('Asset:InformalReceivables', 'Liability:InformalPayables') order by name",
    owner,
  );
  assert.equal(bridges.length, 2);
  assert.deepEqual(bridges, [
    { name: "Asset:InformalReceivables", account_type: "asset_receivable", is_system: true },
    { name: "Liability:InformalPayables", account_type: "liability_payable", is_system: true },
  ]);
});

test("Treasury Memory RPC security matrix denies non-owner (42501) and owner AAL1 (PT428) across every Memory RPC", async () => {
  const fakeUuid = "00000000-0000-4000-8000-000000000099";
  const cases = [
    ["treasury_memory_overview", "select public.treasury_memory_overview(null)", []],
    ["treasury_memory_save_commitment", "select public.treasury_memory_save_commitment($1)", [{}]],
    ["treasury_memory_archive_commitment", "select public.treasury_memory_archive_commitment($1)", [fakeUuid]],
    ["treasury_memory_settle_occurrence", "select public.treasury_memory_settle_occurrence($1, $2)", [fakeUuid, {}]],
    ["treasury_memory_settle_shared_share", "select public.treasury_memory_settle_shared_share($1, $2)", [fakeUuid, {}]],
    ["treasury_memory_save_iou", "select public.treasury_memory_save_iou($1)", [{}]],
    ["treasury_memory_settle_iou", "select public.treasury_memory_settle_iou($1, $2)", [fakeUuid, {}]],
    ["treasury_memory_save_installment", "select public.treasury_memory_save_installment($1)", [{}]],
    ["treasury_memory_advance_installment", "select public.treasury_memory_advance_installment($1, $2)", [fakeUuid, 1]],
    ["treasury_memory_save_sinking_fund", "select public.treasury_memory_save_sinking_fund($1)", [{}]],
  ];

  // Non-owner authenticated -> 42501 TREASURY_FORBIDDEN
  await setAuth(stranger, "aal2");
  for (const [name, sql, params] of cases) {
    await assert.rejects(
      asRole("authenticated", () => query(sql, ...params)),
      (err) => err.code === "42501" && /TREASURY_FORBIDDEN/.test(err.message),
      `Expected 42501 for stranger on ${name}`,
    );
  }

  // Owner with AAL1 -> PT428 TREASURY_AAL2_REQUIRED
  await setAuth(owner, "aal1");
  for (const [name, sql, params] of cases) {
    await assert.rejects(
      asRole("authenticated", () => query(sql, ...params)),
      (err) => err.code === "PT428" && /TREASURY_AAL2_REQUIRED/.test(err.message),
      `Expected PT428 for owner AAL1 on ${name}`,
    );
  }

  // Direct table access by authenticated is revoked.
  await setAuth(owner, "aal2");
  for (const tbl of [
    "recurring_commitments",
    "commitment_occurrences",
    "shared_participants",
    "shared_participant_shares",
    "informal_obligations",
    "installment_plans",
    "sinking_funds",
  ]) {
    await assert.rejects(
      asRole("authenticated", () => query(`select * from treasury.${tbl}`)),
      (err) => err.code === "42501",
      `Expected direct select denied on treasury.${tbl}`,
    );
  }
});

test("Real Free Liquidity formula deducts envelopes, pending commitments, and i_owe; ignores owed_to_me, shared receivables, and voided/reversed entries", async () => {
  await setAuth(owner, "aal2");
  const period = currentBogotaMonthIso();

  // Add a voided entry (+500,000 COP) and a reversed entry (-200,000 COP) to confirm neither distorts liquid_cash_minor.
  const voidedEntryId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: period,
    entry_kind: "income",
    status: "provisional",
    description: "Ingreso anulado",
    category_slug: "other_income",
    source: "manual",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: 50_000_000 },
      { system_account_name: "Income:Other", currency: "COP", amount_minor: -50_000_000 },
    ],
  }))).id;
  await query("update treasury.journal_entries set status = 'voided' where id = $1", voidedEntryId);

  const reversedEntryId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: period,
    entry_kind: "expense",
    status: "provisional",
    description: "Gasto reversado",
    category_slug: "other",
    source: "manual",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: -20_000_000 },
      { system_account_name: "Expense:Other", currency: "COP", amount_minor: 20_000_000 },
    ],
  }))).id;
  await asRole("authenticated", () => value("select public.treasury_reverse_entry($1, $2)", reversedEntryId, "error"));

  // Sinking fund: 2,000,000 COP (200,000,000 minor)
  await asRole("authenticated", () => value("select public.treasury_memory_save_sinking_fund($1)", {
    name: "Impuestos",
    currency: "COP",
    target_minor: 500_000_000,
    allocated_minor: 200_000_000,
  }));

  // Recurring commitment: Rent 3,000,000 COP (300,000,000 minor) due day 31 (also tests Feb clamping below!)
  const housingCatId = await getSystemAccountId("Expense:Housing", "COP");
  await asRole("authenticated", () => value("select public.treasury_memory_save_commitment($1)", {
    name: "Arriendo",
    kind: "fixed",
    expected_amount_minor: 300_000_000,
    currency: "COP",
    due_day: 31,
    default_account_id: copBankId,
    category_account_id: housingCatId,
  }));

  // IOUs: i_owe = 500,000 COP (50,000,000 minor), owed_to_me = 900,000 COP (90,000,000 minor)
  await asRole("authenticated", () => value("select public.treasury_memory_save_iou($1)", {
    direction: "i_owe",
    counterparty: "Carlos",
    description: "Boletas",
    currency: "COP",
    principal_minor: 50_000_000,
  }));
  await asRole("authenticated", () => value("select public.treasury_memory_save_iou($1)", {
    direction: "owed_to_me",
    counterparty: "Laura",
    description: "Cena grupal",
    currency: "COP",
    principal_minor: 90_000_000,
  }));

  const overview = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", period));
  const s = overview.summary;

  assert.equal(Number(s.liquid_cash_minor), 1_000_000_000);
  assert.equal(Number(s.reserved_sinking_funds_minor), 200_000_000);
  assert.equal(Number(s.pending_commitments_minor), 300_000_000);
  assert.equal(Number(s.i_owe_open_minor), 50_000_000);
  assert.equal(Number(s.owed_to_me_open_minor), 90_000_000);
  // Real Free Liquidity = 1,000M - 200M - 300M - 50M = 450M (owed_to_me NEVER added!)
  assert.equal(Number(s.unallocated_liquid_cash_minor), 450_000_000);

  // Verify Feb due_day=31 clamping (2026-02-28 non-leap and 2028-02-29 leap year).
  const feb2026 = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", "2026-02-01"));
  assert.equal(feb2026.commitments.find((c) => c.name === "Arriendo").occurrence.due_date, "2026-02-28");
  const feb2028 = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", "2028-02-01"));
  assert.equal(feb2028.commitments.find((c) => c.name === "Arriendo").occurrence.due_date, "2028-02-29");
});

test("shared USD commitment enters pending_fx, resolves via contra-expense without inflating Income or distorting month_expenses", async () => {
  await setAuth(owner, "aal2");
  const period = currentBogotaMonthIso();
  const subsCatId = await getSystemAccountId("Expense:Subscriptions", "COP");

  // Shared USD subscription: $20.00 USD (2000 minor), split 50% (5000 bps) with Mateo.
  const saved = await asRole("authenticated", () => value("select public.treasury_memory_save_commitment($1)", {
    name: "Spotify Family USD",
    kind: "fixed",
    expected_amount_minor: 2000,
    currency: "USD",
    due_day: 10,
    default_account_id: copCardId,
    category_account_id: subsCatId,
    is_shared: true,
    match_keywords: "SPOTIFY",
    participants: [
      { participant_name: "Mateo", share_mode: "bps", share_value: 5000 },
    ],
  }));

  // Before settlement, USD shared occurrence has share in pending_fx.
  let overview = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", period));
  let comm = overview.commitments.find((c) => c.id === saved.id);
  assert.equal(comm.occurrence.shares.length, 1);
  assert.equal(comm.occurrence.shares[0].status, "pending_fx");
  assert.equal(Number(comm.occurrence.shares[0].source_amount_minor), 1000);
  assert.equal(comm.occurrence.shares[0].expected_cop_minor, null);

  // Settle occurrence atomically on COP credit card for 80,000 COP (8,000,000 minor) without pre-resolving shares -> or with final COP.
  // First settle with a USD card entry so shares stay pending_fx until COP is confirmed!
  await asRole("authenticated", () => value("select public.treasury_memory_settle_occurrence($1, $2)", comm.occurrence.id, {
    status: "paid",
    account_id: copCardId,
    actual_amount_minor: 2000,
    final_cop_total_minor: 8_000_000,
    booking_date: period,
  }));

  overview = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", period));
  comm = overview.commitments.find((c) => c.id === saved.id);
  assert.equal(comm.occurrence.status, "paid");
  const share = comm.occurrence.shares[0];
  assert.equal(share.status, "pending");
  assert.equal(Number(share.expected_cop_minor), 4_000_000);

  // Verify pending_shared_receivables_minor is reported as informational only and NOT added to free cash.
  assert.equal(Number(overview.summary.pending_shared_receivables_minor), 4_000_000);
  assert.equal(Number(overview.summary.liquid_cash_minor), 1_000_000_000);

  // Vault month_expenses before Mateo pays back = 8,000,000 COP; Income = 0.
  let vault = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
  assert.equal(Number(vault.totals_by_currency.find((t) => t.currency === "COP").monthly_net_expense_minor), 8_000_000);

  // Mateo reimburses 40,000 COP (4,000,000 minor) into copBankId via contra-expense!
  const settledShare = await asRole("authenticated", () => value(
    "select public.treasury_memory_settle_shared_share($1, $2)",
    share.id,
    {
      status: "paid",
      settled_cop_minor: 4_000_000,
      target_account_id: copBankId,
      booking_date: period,
      accounting_mode: "contra_expense",
    },
  ));
  assert.equal(settledShare.status, "paid");
  assert.ok(settledShare.settled_journal_entry_id);

  // Verify Vault after reimbursement:
  // 1) liquid_cash_minor increased by +4,000,000 -> 1,004,000,000.
  // 2) monthly_net_expense_minor reduced from 8,000,000 -> 4,000,000 (exact net owner cost!).
  // 3) ZERO postings touched any Income account!
  vault = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
  const copAfter = vault.totals_by_currency.find((t) => t.currency === "COP");
  assert.equal(Number(copAfter.liquid_cash_minor), 1_004_000_000);
  assert.equal(Number(copAfter.monthly_net_expense_minor), 4_000_000);

  const incomePostings = await query(
    `select count(*)::int as cnt from treasury.postings p
     join treasury.accounts a on a.id = p.account_id
     join treasury.journal_entries je on je.id = p.journal_entry_id
     where p.owner_id = $1 and a.account_type = 'income' and je.status <> 'voided'`,
    owner,
  );
  assert.equal(incomePostings[0].cnt, 0);

  // Verify reversing the occurrence's linked journal entry causes overview to treat it as pending again!
  await asRole("authenticated", () => value("select public.treasury_reverse_entry($1, $2)", comm.occurrence.journal_entry_id, "test"));
  const afterReverse = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", period));
  assert.equal(afterReverse.commitments.find((c) => c.id === saved.id).occurrence.status, "pending");
});

test("Sentinel promotion atomically links and settles a confirmed Memory occurrence", async () => {
  await setAuth(owner, "aal2");
  const period = currentBogotaMonthIso();
  const utilsCatId = await getSystemAccountId("Expense:Utilities", "COP");

  const comm = await asRole("authenticated", () => value("select public.treasury_memory_save_commitment($1)", {
    name: "Internet Fibra",
    kind: "fixed",
    expected_amount_minor: 9_900_000,
    currency: "COP",
    due_day: 12,
    default_account_id: copBankId,
    category_account_id: utilsCatId,
    match_keywords: "MOVISTAR FIBRA",
  }));

  // Ingest a Sentinel alert into quarantine inbox via service_role.
  await asRole("service_role", () => value("select public.treasury_ingest_quarantine($1)", {
    source_event_hash: digest("sentinel-memory-match-1"),
    occurred_at: `${period}T15:00:00Z`,
    booking_date: period,
    institution_hint: "Bancolombia",
    account_hint_last4: "4242",
    direction: "debit",
    amount_minor: 9_900_000,
    currency: "COP",
    merchant_or_desc: "PAGO MOVISTAR FIBRA OPTICA",
    raw_summary_sanitized: "Compra aprobada MOVISTAR FIBRA",
    parse_status: "parsed",
  }));

  const inboxId = await value(
    "select id from treasury.ingestion_inbox where source_event_hash = $1",
    digest("sentinel-memory-match-1"),
  );

  // Promote with memory_occurrence_id in a single atomic transaction.
  const promoted = await asRole("authenticated", () => value(
    "select public.treasury_sentinel_promote_with_alias($1, $2)",
    inboxId,
    {
      account_id: copBankId,
      booking_date: period,
      description: "Internet Fibra",
      amount_minor: 9_900_000,
      direction: "debit",
      entry_kind: "expense",
      category_slug: "utilities",
      counter_account_id: null,
      memory_occurrence_id: comm.occurrence_id,
    },
  ));
  assert.equal(promoted, true);

  const overview = await asRole("authenticated", () => value("select public.treasury_memory_overview($1)", period));
  const settled = overview.commitments.find((c) => c.id === comm.id);
  assert.equal(settled.occurrence.status, "paid");
  assert.equal(Number(settled.occurrence.actual_amount_minor), 9_900_000);
  assert.ok(settled.occurrence.journal_entry_id);
});

test("IOU partial/full cash settlement uses bridge accounts without touching Income or Expense, and forgiveness moves zero cash", async () => {
  await setAuth(owner, "aal2");
  const period = currentBogotaMonthIso();

  const vaultBefore = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
  const cashBefore = Number(vaultBefore.totals_by_currency.find((t) => t.currency === "COP").liquid_cash_minor);
  const expBefore = Number(vaultBefore.totals_by_currency.find((t) => t.currency === "COP").monthly_net_expense_minor);

  // Create an owed_to_me IOU of 100,000 COP (10,000,000 minor)
  const iou = await asRole("authenticated", () => value("select public.treasury_memory_save_iou($1)", {
    direction: "owed_to_me",
    counterparty: "Sofía",
    description: "Préstamo taxi",
    currency: "COP",
    principal_minor: 10_000_000,
  }));

  // Partial cash settlement of 40,000 COP (4,000,000 minor) into copBankId
  const partial = await asRole("authenticated", () => value("select public.treasury_memory_settle_iou($1, $2)", iou.id, {
    action: "settle",
    amount_minor: 4_000_000,
    account_id: copBankId,
    booking_date: period,
  }));
  assert.equal(partial.status, "partial");
  assert.equal(Number(partial.remaining_minor), 6_000_000);
  assert.ok(partial.journal_entry_id);

  // Remaining 60,000 COP (6,000,000 minor) settled in full
  const full = await asRole("authenticated", () => value("select public.treasury_memory_settle_iou($1, $2)", iou.id, {
    action: "settle",
    amount_minor: 6_000_000,
    account_id: copBankId,
    booking_date: period,
  }));
  assert.equal(full.status, "settled");
  assert.equal(Number(full.remaining_minor), 0);

  // Vault cash increased by +10,000,000, while monthly_net_expense_minor is completely unchanged!
  const vaultAfter = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
  const copAfter = vaultAfter.totals_by_currency.find((t) => t.currency === "COP");
  assert.equal(Number(copAfter.liquid_cash_minor), cashBefore + 10_000_000);
  assert.equal(Number(copAfter.monthly_net_expense_minor), expBefore);

  // Forgiveness closes IOU with zero cash movement and zero journal entry.
  const iou2 = await asRole("authenticated", () => value("select public.treasury_memory_save_iou($1)", {
    direction: "owed_to_me",
    counterparty: "Andrés",
    description: "Café",
    currency: "COP",
    principal_minor: 2_500_000,
  }));
  const forgiven = await asRole("authenticated", () => value("select public.treasury_memory_settle_iou($1, $2)", iou2.id, {
    action: "forgive",
  }));
  assert.equal(forgiven.status, "forgiven");
  assert.equal(Number(forgiven.remaining_minor), 0);
  assert.equal(forgiven.journal_entry_id, null);

  const vaultAfterForgive = await asRole("authenticated", () => value("select public.treasury_vault_overview()"));
  assert.equal(
    Number(vaultAfterForgive.totals_by_currency.find((t) => t.currency === "COP").liquid_cash_minor),
    cashBefore + 10_000_000,
  );
});

test("installment plans require credit cards, clamp advances, auto-mark paid_off, and sinking funds enforce non-negative boundaries", async () => {
  await setAuth(owner, "aal2");

  // Reject installment on non-credit-card account (asset_bank).
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_memory_save_installment($1)", {
      account_id: copBankId,
      merchant: "Invalid Bank Plan",
      total_amount_minor: 60_000_000,
      installment_count: 3,
      start_month: "2026-12-01",
    })),
    (err) => err.code === "22023" && /TREASURY_CREDIT_CARD_REQUIRED/.test(err.message),
  );

  // Create valid 3-installment plan on RappiCard starting at paid=2.
  const plan = await asRole("authenticated", () => value("select public.treasury_memory_save_installment($1)", {
    account_id: copCardId,
    merchant: "Monitor 4K",
    total_amount_minor: 150_000_000,
    installment_count: 3,
    paid_installments: 2,
    monthly_amount_minor: 50_000_000,
    start_month: "2026-10-01",
  }));
  assert.equal(plan.status, "active");

  // Advance +1 -> reaches installment_count=3 -> auto-marks paid_off!
  const paidOff = await asRole("authenticated", () => value("select public.treasury_memory_advance_installment($1, $2)", plan.id, 1));
  assert.equal(paidOff.paid_installments, 3);
  assert.equal(paidOff.status, "paid_off");

  // Rewind -1 -> re-activates cleanly at 2 / 3.
  const rewound = await asRole("authenticated", () => value("select public.treasury_memory_advance_installment($1, $2)", plan.id, -1));
  assert.equal(rewound.paid_installments, 2);
  assert.equal(rewound.status, "active");

  // Sinking fund boundary values: allocated_minor = 0 valid; -1 rejected; target_minor = 0 rejected.
  const zeroFund = await asRole("authenticated", () => value("select public.treasury_memory_save_sinking_fund($1)", {
    name: "Viaje 2027",
    currency: "COP",
    target_minor: 800_000_000,
    allocated_minor: 0,
  }));
  assert.equal(Number(zeroFund.allocated_minor), 0);

  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_memory_save_sinking_fund($1)", {
      name: "Negative Envelope",
      currency: "COP",
      target_minor: 100_000,
      allocated_minor: -1,
    })),
    (err) => err.code === "22023",
  );

  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_memory_save_sinking_fund($1)", {
      name: "Zero Target Envelope",
      currency: "COP",
      target_minor: 0,
      allocated_minor: 0,
    })),
    (err) => err.code === "22023",
  );

  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_memory_save_sinking_fund($1)", {
      id: zeroFund.id,
      allocation_delta_minor: -1,
    })),
    (err) => err.code === "22023",
  );
});
