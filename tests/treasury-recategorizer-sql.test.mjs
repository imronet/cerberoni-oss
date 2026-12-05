import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const owner = "f1f1f1f1-0000-4000-8000-000000000001";
const stranger = "f1f1f1f1-0000-4000-8000-000000000002";
const digest = (value) => createHash("sha256").update(value).digest("hex");

let db;
let copBankId;
let copCardId;
let usdBankId;
let legacyReconciledId;
let legacyProvisionalId;
let legacyVoidedId;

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

async function getSystemAccountId(name, currency = "COP") {
  return value(
    "select id from treasury.accounts where owner_id = $1 and is_system and name = $2 and currency = $3",
    owner, name, currency,
  );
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
  ]) {
    const sql = await readFile(new URL(`../server/treasury/${migration}.sql`, import.meta.url), "utf8");
    await db.exec(sql);
  }

  await query("insert into auth.users values ($1), ($2)", owner, stranger);
  await query("insert into auth.mfa_factors values ($1, 'verified')", owner);
  await query("insert into homelab_private.accounts values ($1, true, true), ($2, true, false)", owner, stranger);
  await query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claim.aal', 'aal2', false)", owner);

  // Create accounts and legacy historical entries BEFORE applying migration 11 to test backfill.
  copBankId = (await asRole("authenticated", () => value("select public.treasury_save_account($1)", {
    name: "Ahorros Principal", institution: "Bancolombia", account_type: "asset_bank", currency: "COP",
  }))).id;
  copCardId = (await asRole("authenticated", () => value("select public.treasury_save_account($1)", {
    name: "RappiCard", institution: "RappiCard", account_type: "liability_credit_card", currency: "COP",
  }))).id;
  usdBankId = (await asRole("authenticated", () => value("select public.treasury_save_account($1)", {
    name: "Global USD", institution: "Global66", account_type: "asset_bank", currency: "USD",
  }))).id;

  legacyReconciledId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: "2026-10-15",
    entry_kind: "expense",
    status: "reconciled",
    description: "COMPRA POS DLO*RAPPI BOGOTA CO",
    category_slug: "other",
    source: "csv_import",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: -4500000 },
      { system_account_name: "Expense:Other", currency: "COP", amount_minor: 4500000 },
    ],
  }))).id;

  legacyProvisionalId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: "2026-10-16",
    entry_kind: "income",
    status: "provisional",
    description: "ABONO NOMINA ACME SAS",
    category_slug: "other_income",
    source: "email_worker",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: 500000000 },
      { system_account_name: "Income:Other", currency: "COP", amount_minor: -500000000 },
    ],
  }))).id;

  // Insert a voided historical entry to verify backfill works on voided rows and reclassify rejects them.
  legacyVoidedId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: "2026-10-17",
    entry_kind: "expense",
    status: "provisional",
    description: "ANULADO COMERCIO TEST",
    category_slug: "other",
    source: "manual",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: -100000 },
      { system_account_name: "Expense:Other", currency: "COP", amount_minor: 100000 },
    ],
  }))).id;
  await query("update treasury.journal_entries set status = 'voided' where id = $1", legacyVoidedId);

  // Apply migration 11 TWICE to verify strict idempotency and backfill.
  const migration11 = await readFile(new URL("../server/treasury/11-recategorizer-and-rules.sql", import.meta.url), "utf8");
  await db.exec(migration11);
  await db.exec(migration11);
});

after(async () => {
  await db?.close();
});

test("migration 11 is idempotent, backfills raw_description and display_name, and keeps raw_description immutable", async () => {
  const rows = await query(
    "select id, status, description, raw_description, display_name from treasury.journal_entries where id = any($1::uuid[])",
    [legacyReconciledId, legacyProvisionalId, legacyVoidedId],
  );
  assert.equal(rows.length, 3);
  for (const row of rows) {
    assert.equal(row.raw_description, row.description);
    assert.equal(row.display_name, row.description);
  }

  // Direct mutation of raw_description or posting amounts is blocked by triggers.
  await assert.rejects(
    query("update treasury.journal_entries set raw_description = 'TAMPERED' where id = $1", legacyReconciledId),
    { code: "42501" },
  );
  await assert.rejects(
    query("update treasury.postings set amount_minor = amount_minor + 1 where journal_entry_id = $1", legacyReconciledId),
    { code: "42501" },
  );
  await assert.rejects(
    query("delete from treasury.postings where journal_entry_id = $1", legacyReconciledId),
    { code: "42501" },
  );
});

test("reclassifying reconciled and provisional entries preserves zero-sum postings, bank legs, and raw_description", async () => {
  const foodCopId = await getSystemAccountId("Expense:Food", "COP");
  const salaryCopId = await getSystemAccountId("Income:Salary", "COP");

  const bankLegBefore = await query(
    "select id, account_id, currency, amount_minor from treasury.postings where journal_entry_id = $1 and account_id = $2",
    legacyReconciledId, copBankId,
  );

  // Reclassify reconciled expense from Expense:Other -> Expense:Food and rename to clean merchant title.
  const res = await asRole("authenticated", () => value(
    "select public.treasury_reclassify_entry($1, $2)",
    legacyReconciledId,
    { display_name: "Rappi Domicilio", target_category_account_id: foodCopId },
  ));
  assert.equal(res.display_name, "Rappi Domicilio");
  assert.equal(res.raw_description, "COMPRA POS DLO*RAPPI BOGOTA CO");
  assert.equal(res.category_slug, "food");
  assert.equal(res.target_category_account_id, foodCopId);
  assert.ok(res.updated_at);
  assert.ok(res.reclassified_at);

  // Verify bank leg is byte-for-byte unchanged and zero-sum invariant holds.
  const bankLegAfter = await query(
    "select id, account_id, currency, amount_minor from treasury.postings where journal_entry_id = $1 and account_id = $2",
    legacyReconciledId, copBankId,
  );
  assert.deepEqual(bankLegAfter, bankLegBefore);

  const sumMinor = await value(
    "select sum(amount_minor)::bigint from treasury.postings where journal_entry_id = $1",
    legacyReconciledId,
  );
  assert.equal(Number(sumMinor), 0);

  // Verify status and booking_date did not change.
  const state = await value("select to_jsonb(j) from treasury.journal_entries j where id = $1", legacyReconciledId);
  assert.equal(state.status, "reconciled");
  assert.equal(state.booking_date, "2026-10-15");
  assert.equal(state.raw_description, "COMPRA POS DLO*RAPPI BOGOTA CO");
  assert.equal(state.display_name, "Rappi Domicilio");

  // Search finds the entry via BOTH display_name AND original raw_description.
  const byDisplay = await asRole("authenticated", () => value(
    "select public.treasury_ledger_page(p_query => 'Rappi Domicilio')",
  ));
  assert.ok(byDisplay.entries.some((e) => e.id === legacyReconciledId));
  const byRaw = await asRole("authenticated", () => value(
    "select public.treasury_ledger_page(p_query => 'DLO RAPPI BOGOTA')",
  ));
  assert.ok(byRaw.entries.some((e) => e.id === legacyReconciledId));
  const found = byRaw.entries.find((e) => e.id === legacyReconciledId);
  assert.equal(found.display_name, "Rappi Domicilio");
  assert.equal(found.raw_description, "COMPRA POS DLO*RAPPI BOGOTA CO");

  // Reclassify provisional income from Income:Other -> Income:Salary.
  const incRes = await asRole("authenticated", () => value(
    "select public.treasury_reclassify_entry($1, $2)",
    legacyProvisionalId,
    { display_name: "Nómina Acme", target_category_account_id: salaryCopId },
  ));
  assert.equal(incRes.category_slug, "salary");
  assert.equal(incRes.raw_description, "ABONO NOMINA ACME SAS");
  assert.equal(incRes.display_name, "Nómina Acme");

  // Cross-currency system category resolution: applying COP Expense:Food to a USD expense resolves USD Expense:Food.
  const usdEntryId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: "2026-10-18",
    entry_kind: "expense",
    status: "reconciled",
    description: "OPENAI *CHATGPT SUBSCR",
    category_slug: "other",
    source: "csv_import",
    postings: [
      { account_id: usdBankId, currency: "USD", amount_minor: -2000 },
      { system_account_name: "Expense:Other", currency: "USD", amount_minor: 2000 },
    ],
  }))).id;
  const subsCopId = await getSystemAccountId("Expense:Subscriptions", "COP");
  const usdRes = await asRole("authenticated", () => value(
    "select public.treasury_reclassify_entry($1, $2)",
    usdEntryId,
    { display_name: "ChatGPT Plus", target_category_account_id: subsCopId },
  ));
  assert.equal(usdRes.category_slug, "subscriptions");
  const subsUsdId = await getSystemAccountId("Expense:Subscriptions", "USD");
  assert.equal(usdRes.target_category_account_id, subsUsdId);
});

test("reclassify rejects voided, reversal, reversed, non-category accounts, cross-class accounts, and transfer category swaps", async () => {
  const foodCopId = await getSystemAccountId("Expense:Food", "COP");
  const salaryCopId = await getSystemAccountId("Income:Salary", "COP");
  const equityCopId = await getSystemAccountId("Equity:OpeningBalances", "COP");

  // Voided entry rejected.
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", legacyVoidedId, {
      display_name: "Should fail",
    })),
    { code: "22023" },
  );

  // Non-category targets (bank, credit card, equity) and wrong-class target (income for expense) rejected.
  for (const badTarget of [copBankId, copCardId, equityCopId, salaryCopId]) {
    await assert.rejects(
      asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", legacyReconciledId, {
        target_category_account_id: badTarget,
      })),
      { code: "22023" },
    );
  }

  // Reversed entry and reversal entry both rejected.
  const toReverseId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: "2026-10-19",
    entry_kind: "expense",
    status: "reconciled",
    description: "DUPLICADO CAFE",
    category_slug: "other",
    source: "manual",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: -1500000 },
      { system_account_name: "Expense:Other", currency: "COP", amount_minor: 1500000 },
    ],
  }))).id;
  const revId = (await asRole("authenticated", () => value(
    "select public.treasury_reverse_entry($1, 'dup')", toReverseId,
  ))).id;

  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", toReverseId, {
      display_name: "Nope",
    })),
    { code: "22023" },
  );
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", revId, {
      display_name: "Nope",
    })),
    { code: "22023" },
  );

  // Card payment rejects category swap, but ALLOWS display_name-only update.
  const cardPayId = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
    booking_date: "2026-10-20",
    entry_kind: "card_payment",
    status: "reconciled",
    description: "PAGO TARJETA RAPPICARD 2002",
    category_slug: "card_payment",
    source: "csv_import",
    postings: [
      { account_id: copBankId, currency: "COP", amount_minor: -50000000 },
      { account_id: copCardId, currency: "COP", amount_minor: 50000000 },
    ],
  }))).id;

  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", cardPayId, {
      display_name: "Pago RappiCard",
      target_category_account_id: foodCopId,
    })),
    { code: "22023" },
  );

  const renamedCardPay = await asRole("authenticated", () => value(
    "select public.treasury_reclassify_entry($1, $2)",
    cardPayId,
    { display_name: "Pago mensual RappiCard" },
  ));
  assert.equal(renamedCardPay.display_name, "Pago mensual RappiCard");
  assert.equal(renamedCardPay.raw_description, "PAGO TARJETA RAPPICARD 2002");
});

test("batch reclassification enforces limits and atomicity, and uncategorized_only filter is accurate", async () => {
  const transportCopId = await getSystemAccountId("Expense:Transport", "COP");
  const uberIds = [];
  for (let i = 1; i <= 3; i++) {
    const id = (await asRole("authenticated", () => value("select public.treasury_record_entry($1)", {
      booking_date: `2026-10-2${i}`,
      entry_kind: "expense",
      status: "reconciled",
      description: `UBER *TRIP HELP.UBER.COM #${i}`,
      category_slug: "other",
      source: "csv_import",
      postings: [
        { account_id: copCardId, currency: "COP", amount_minor: -(1200000 + i * 100) },
        { system_account_name: "Expense:Other", currency: "COP", amount_minor: 1200000 + i * 100 },
      ],
    }))).id;
    uberIds.push(id);
  }

  // Verify uncategorized_only returns the 3 Uber entries and excludes already-categorized / transfer / voided / reversed entries.
  const uncatBefore = await asRole("authenticated", () => value(
    "select public.treasury_ledger_page(p_limit => 100, p_uncategorized_only => true)",
  ));
  const uncatIdsBefore = new Set(uncatBefore.entries.map((e) => e.id));
  for (const id of uberIds) assert.equal(uncatIdsBefore.has(id), true);
  assert.equal(uncatIdsBefore.has(legacyReconciledId), false);
  assert.equal(uncatIdsBefore.has(legacyProvisionalId), false);
  assert.equal(uncatIdsBefore.has(legacyVoidedId), false);

  // Batch size limits: 0 and 101 rejected.
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_batch($1::uuid[], $2)", [], {
      display_name: "Uber",
    })),
    { code: "22023" },
  );
  const tooMany = Array.from({ length: 101 }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`);
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_batch($1::uuid[], $2)", tooMany, {
      display_name: "Uber",
    })),
    { code: "22023" },
  );

  // Atomicity: mixing valid entries with a voided entry rolls back the entire batch.
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_reclassify_batch($1::uuid[], $2)", [uberIds[0], legacyVoidedId], {
      display_name: "Uber",
      target_category_account_id: transportCopId,
    })),
    { code: "22023" },
  );
  assert.equal(
    (await value("select category_slug from treasury.journal_entries where id = $1", uberIds[0])),
    "other",
  );

  // Valid batch (with duplicate ID deduplicated cleanly).
  const batchRes = await asRole("authenticated", () => value(
    "select public.treasury_reclassify_batch($1::uuid[], $2)",
    [uberIds[0], uberIds[1], uberIds[2], uberIds[0]],
    { display_name: "Uber", target_category_account_id: transportCopId },
  ));
  assert.equal(batchRes.updated_count, 3);

  const uncatAfter = await asRole("authenticated", () => value(
    "select public.treasury_ledger_page(p_limit => 100, p_uncategorized_only => true)",
  ));
  for (const id of uberIds) {
    assert.equal(uncatAfter.entries.some((e) => e.id === id), false);
  }
});

test("categorization rules CRUD, validation, import raw_description retention, and RLS AAL2 enforcement", async () => {
  const foodCopId = await getSystemAccountId("Expense:Food", "COP");
  const transportCopId = await getSystemAccountId("Expense:Transport", "COP");
  const salaryCopId = await getSystemAccountId("Income:Salary", "COP");

  // Save valid rules.
  const r1 = await asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
    match_pattern: "UBER *TRIP",
    match_kind: "contains",
    direction: "outflow",
    target_category_account_id: transportCopId,
    display_name: "Uber",
    priority: 50,
    active: true,
  }));
  assert.equal(r1.created, true);
  assert.equal(r1.rule.target_category_slug, "transport");

  const r2 = await asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
    match_pattern: "CAFE AURORA",
    match_kind: "exact",
    direction: "outflow",
    target_category_account_id: foodCopId,
    display_name: "Café Aurora",
    priority: 50,
    active: true,
  }));
  assert.equal(r2.created, true);

  // Upserting same normalized pattern updates cleanly instead of throwing.
  const r1Updated = await asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
    match_pattern: "  uber trip  ",
    match_kind: "contains",
    direction: "outflow",
    target_category_account_id: transportCopId,
    display_name: "Uber Colombia",
    priority: 40,
    active: true,
  }));
  assert.equal(r1Updated.created, false);
  assert.equal(r1Updated.rule.id, r1.rule.id);
  assert.equal(r1Updated.rule.display_name, "Uber Colombia");

  // Reject invalid rules: control chars, >80 chars, non-category account, direction/account_type mismatch.
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
      match_pattern: "BAD\nPATTERN",
      match_kind: "contains",
      direction: "outflow",
      target_category_account_id: foodCopId,
    })),
    { code: "22023" },
  );
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
      match_pattern: "x".repeat(81),
      match_kind: "contains",
      direction: "outflow",
      target_category_account_id: foodCopId,
    })),
    { code: "22023" },
  );
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
      match_pattern: "BANK",
      match_kind: "contains",
      direction: "outflow",
      target_category_account_id: copBankId,
    })),
    { code: "22023" },
  );
  await assert.rejects(
    asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
      match_pattern: "MISMATCH",
      match_kind: "contains",
      direction: "outflow",
      target_category_account_id: salaryCopId,
    })),
    { code: "22023" },
  );

  // List returns rules sorted by priority asc, exact before contains.
  const listed = await asRole("authenticated", () => value("select public.treasury_categorization_rules_list()"));
  assert.equal(listed.rules.length, 2);
  assert.equal(listed.rules[0].id, r1.rule.id);
  assert.equal(listed.rules[1].id, r2.rule.id);

  // Statement import stores both raw_description and clean display_name distinctly.
  const importRes = await asRole("authenticated", () => value("select public.treasury_import_statement_batch($1)", {
    account_id: copCardId,
    source_format: "csv",
    filename: "rappi-statement.csv",
    file_sha256: digest("rappi-statement"),
    entries: [{
      booking_date: "2026-10-25",
      entry_kind: "expense",
      description: "Uber Colombia",
      raw_description: "COMPRA POS UBER *TRIP BOGOTA",
      display_name: "Uber Colombia",
      category_slug: "transport",
      source: "csv_import",
      dedup_fingerprint: digest("uber-import-row-1"),
      postings: [
        { account_id: copCardId, currency: "COP", amount_minor: -1800000 },
        { system_account_name: "Expense:Transport", currency: "COP", amount_minor: 1800000 },
      ],
    }],
  }));
  assert.equal(importRes.inserted, 1);
  const importedEntry = await value(
    "select to_jsonb(j) from treasury.journal_entries j where dedup_fingerprint = $1",
    digest("uber-import-row-1"),
  );
  assert.equal(importedEntry.raw_description, "COMPRA POS UBER *TRIP BOGOTA");
  assert.equal(importedEntry.display_name, "Uber Colombia");

  // Direct table access from authenticated is blocked (schema private + REVOKE ALL).
  await assert.rejects(
    asRole("authenticated", () => value("select count(*) from treasury.categorization_rules")),
    { code: "42501" },
  );

  // Owner at AAL1 is rejected with PT428 on all new RPCs.
  await query("select set_config('request.jwt.claim.aal', 'aal1', false)");
  try {
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_categorization_rules_list()")), { code: "PT428" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_categorization_rule_save($1)", {
      match_pattern: "TEST", match_kind: "contains", target_category_account_id: foodCopId,
    })), { code: "PT428" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_categorization_rule_delete($1)", r2.rule.id)), { code: "PT428" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", legacyReconciledId, {
      display_name: "Blocked",
    })), { code: "PT428" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_reclassify_batch($1::uuid[], $2)", [legacyReconciledId], {
      display_name: "Blocked",
    })), { code: "PT428" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_ledger_page(p_uncategorized_only => true)")), { code: "PT428" });
  } finally {
    await query("select set_config('request.jwt.claim.aal', 'aal2', false)");
  }

  // Non-owner stranger is rejected with 42501 on all new RPCs.
  await query("select set_config('request.jwt.claim.sub', $1, false)", stranger);
  try {
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_categorization_rules_list()")), { code: "42501" });
    await assert.rejects(asRole("authenticated", () => value("select public.treasury_reclassify_entry($1, $2)", legacyReconciledId, {
      display_name: "Blocked",
    })), { code: "42501" });
  } finally {
    await query("select set_config('request.jwt.claim.sub', $1, false)", owner);
  }

  // Delete rule cleanly as owner + AAL2.
  const delRes = await asRole("authenticated", () => value("select public.treasury_categorization_rule_delete($1)", r2.rule.id));
  assert.equal(delRes.deleted, true);
  const delAgain = await asRole("authenticated", () => value("select public.treasury_categorization_rule_delete($1)", r2.rule.id));
  assert.equal(delAgain.deleted, false);
});
