import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCounterpartToMatchingRows,
  buildImportBatchPayload,
  classifySmartImportRow,
  countMatchingCounterpartRows,
  detectInternalTransferMatches,
  detectRestructuringPairs,
  extractOwnerNameTokens,
  prepareSmartImportRows,
  rankCounterpartAccounts,
} from "../lib/treasury/reconcile.ts";

// Synthetic Vault fixture (100% fictional placeholders, zero real PII).
const VAULT_ACCOUNTS = [
  {
    id: "acc-bancolombia",
    name: "Bancolombia Ahorros",
    institution: "Bancolombia",
    account_type: "asset_bank",
    currency: "COP",
    last4: "1001",
    bre_b_key: "@alex.bancol",
    is_archived: false,
    aliases: [{ kind: "product_hint", value: "KEY-OWNER-01" }],
  },
  {
    id: "acc-bdb-savings",
    name: "Cuenta Ahorros BdB",
    institution: "Banco de Bogotá",
    account_type: "asset_bank",
    currency: "COP",
    last4: "9011",
    bre_b_key: null,
    is_archived: false,
    aliases: [],
  },
  {
    id: "acc-bdb-mc",
    name: "BdB Mastercard",
    institution: "Banco de Bogotá",
    account_type: "liability_credit_card",
    currency: "COP",
    last4: "3003",
    bre_b_key: null,
    is_archived: false,
    aliases: [{ kind: "last4", value: "3003" }],
  },
  {
    id: "acc-bdb-visa",
    name: "BdB Visa",
    institution: "Banco de Bogotá",
    account_type: "liability_credit_card",
    currency: "COP",
    last4: "4004",
    bre_b_key: null,
    is_archived: false,
    aliases: [{ kind: "last4", value: "4004" }],
  },
  {
    id: "acc-bdb-loan",
    name: "Libre Destino BdB",
    institution: "Banco de Bogotá",
    account_type: "liability_loan",
    currency: "COP",
    last4: "5005",
    bre_b_key: null,
    is_archived: false,
    aliases: [],
  },
  {
    id: "acc-rappicard",
    name: "RappiCard",
    institution: "Davivienda",
    account_type: "liability_credit_card",
    currency: "COP",
    last4: "6006",
    bre_b_key: null,
    is_archived: false,
    aliases: [{ kind: "wallet_name", value: "RappiCard Visa" }],
  },
  {
    id: "acc-rappicuenta",
    name: "RappiCuenta",
    institution: "RappiPay",
    account_type: "asset_bank",
    currency: "COP",
    last4: "5678",
    bre_b_key: null,
    is_archived: false,
    aliases: [],
  },
  {
    id: "acc-nequi",
    name: "Nequi Principal",
    institution: "Nequi",
    account_type: "asset_wallet",
    currency: "COP",
    last4: null,
    bre_b_key: "3000001234",
    is_archived: false,
    aliases: [],
  },
  {
    id: "acc-nu",
    name: "Cuenta Nu",
    institution: "Nu Colombia",
    account_type: "asset_bank",
    currency: "COP",
    last4: null,
    bre_b_key: null,
    is_archived: false,
    aliases: [],
  },
  {
    id: "acc-global66-usd",
    name: "Global66 USD",
    institution: "Global66",
    account_type: "asset_wallet",
    currency: "USD",
    last4: null,
    bre_b_key: null,
    is_archived: false,
    aliases: [],
  },
];

const SYNTHETIC_OWNER = ["Alexandro Montoya Valverde"];

function makeCtx(sourceId) {
  const src = VAULT_ACCOUNTS.find((a) => a.id === sourceId);
  return {
    sourceAccountId: src.id,
    sourceAccountType: src.account_type,
    sourceCurrency: src.currency,
    sourceInstitution: src.institution,
    sourceName: src.name,
    vaultAccounts: VAULT_ACCOUNTS,
    ownerDisplayNames: SYNTHETIC_OWNER,
  };
}

test("extractOwnerNameTokens strips diacritics, ignores short/stopword tokens, and matches truncated Bancolombia self-transfers and Vault aliases", () => {
  const tokens = extractOwnerNameTokens(["Álexandro Montoya Valverde", "de la"]);
  assert.deepEqual(tokens, ["alexandro", "montoya", "valverde"]);

  const ctx = makeCtx("acc-bancolombia");

  // Truncated Bancolombia holder name: "Transf a Alexandro Monto" (prefix len 5 matches "montoya")
  const truncatedOut = classifySmartImportRow(
    { bookingDate: "2026-08-10", description: "TRANSF A ALEXANDRO MONTO", amountMinor: -25000000 },
    ctx,
  );
  assert.equal(truncatedOut.entryKind, "transfer");
  assert.equal(truncatedOut.smartReason, "own_self_transfer");

  // Truncated inflow + own bank suffix -> auto-suggests Cuenta Nu
  const selfWithBank = classifySmartImportRow(
    { bookingDate: "2026-08-11", description: "Envio con Bre-B a: Alexandro Valver - Nu Colombia", amountMinor: -12000000 },
    ctx,
  );
  assert.equal(selfWithBank.entryKind, "transfer");
  assert.equal(selfWithBank.counterpartyAccountId, "acc-nu");
  assert.equal(selfWithBank.counterpartySuggested, true);

  // Vault Bre-B key / alias match on Nequi
  const aliasMatch = classifySmartImportRow(
    { bookingDate: "2026-08-12", description: "Enviaste a 3000001234", amountMinor: -8000000 },
    ctx,
  );
  assert.equal(aliasMatch.entryKind, "transfer");
  assert.equal(aliasMatch.counterpartyAccountId, "acc-nequi");
  assert.equal(aliasMatch.counterpartySuggested, true);
});

test("Rule A disambiguates multiple cards at the same bank by last4 (3003 vs 4004) and matches loan payment by last4 (5005)", () => {
  const ctx = makeCtx("acc-bdb-savings");

  const payMc = classifySmartImportRow(
    { bookingDate: "2026-09-05", description: "PAGO TARJETA DE CREDITO 3003", amountMinor: -45000000 },
    ctx,
  );
  assert.equal(payMc.entryKind, "card_payment");
  assert.equal(payMc.counterpartyAccountId, "acc-bdb-mc");
  assert.equal(payMc.counterpartySuggested, true);
  assert.equal(payMc.smartReason, "own_last4");

  const payVisa = classifySmartImportRow(
    { bookingDate: "2026-09-05", description: "PAGO TARJETA DE CREDITO ****4004", amountMinor: -18000000 },
    ctx,
  );
  assert.equal(payVisa.entryKind, "card_payment");
  assert.equal(payVisa.counterpartyAccountId, "acc-bdb-visa");
  assert.equal(payVisa.counterpartySuggested, true);

  const payLoan = classifySmartImportRow(
    { bookingDate: "2026-09-10", description: "PAGO CUOTA CARTERA OBLIGACION ... 5005", amountMinor: -62000000 },
    ctx,
  );
  assert.equal(payLoan.entryKind, "transfer");
  assert.equal(payLoan.counterpartyAccountId, "acc-bdb-loan");
  assert.equal(payLoan.counterpartySuggested, true);
  assert.equal(payLoan.smartReason, "own_last4");
});

test("Ambiguous multi-card payment without last4 leaves counterpart unset and ranks the bank's cards first", () => {
  const ctx = makeCtx("acc-bdb-savings");
  const ambiguous = classifySmartImportRow(
    { bookingDate: "2026-09-12", description: "PAGO TARJETA DE CREDITO BANCO DE BOGOTA", amountMinor: -30000000 },
    ctx,
  );

  assert.equal(ambiguous.entryKind, "card_payment");
  assert.equal(ambiguous.counterpartyAccountId, null);
  assert.equal(ambiguous.counterpartySuggested, false);
  assert.deepEqual(ambiguous.candidateAccountIds, ["acc-bdb-mc", "acc-bdb-visa"]);

  const ranked = rankCounterpartAccounts(
    VAULT_ACCOUNTS.filter((a) => a.id !== "acc-bdb-savings" && a.currency === "COP"),
    ambiguous.candidateAccountIds,
  );
  assert.deepEqual(ranked.slice(0, 2).map((a) => a.id), ["acc-bdb-mc", "acc-bdb-visa"]);
});

test("Rule B classifies card/bank cash advances as transfer with counterpart suggestions and advance fees strictly as expense", () => {
  // Bank-side advance deposit from RappiCard -> unique RappiCard counterpart
  const rappiDisp = classifySmartImportRow(
    { bookingDate: "2026-07-04", description: "DISPOSICION DE RAPPICARD", amountMinor: 80000000 },
    makeCtx("acc-rappicuenta"),
  );
  assert.equal(rappiDisp.entryKind, "transfer");
  assert.equal(rappiDisp.counterpartyAccountId, "acc-rappicard");
  assert.equal(rappiDisp.counterpartySuggested, true);
  assert.equal(rappiDisp.smartReason, "cash_advance");

  // Card-side RappiCard Avance Digital -> unique RappiCuenta counterpart
  const cardAdv = classifySmartImportRow(
    { bookingDate: "2026-07-04", description: "AVANCE DIGITAL", amountMinor: -80000000 },
    makeCtx("acc-rappicard"),
  );
  assert.equal(cardAdv.entryKind, "transfer");
  assert.equal(cardAdv.counterpartyAccountId, "acc-rappicuenta");
  assert.equal(cardAdv.counterpartySuggested, true);
  assert.equal(cardAdv.smartReason, "cash_advance");

  // Bank-side BdB advance with 2 BdB cards -> transfer, no wrong guess, ranks both BdB cards first
  const bdbAdv = classifySmartImportRow(
    { bookingDate: "2026-07-08", description: "ABONO AVANCE TARJETA CREDITO", amountMinor: 100000000 },
    makeCtx("acc-bdb-savings"),
  );
  assert.equal(bdbAdv.entryKind, "transfer");
  assert.equal(bdbAdv.counterpartyAccountId, null);
  assert.deepEqual(bdbAdv.candidateAccountIds, ["acc-bdb-mc", "acc-bdb-visa"]);

  // Advance fees -> strictly expense (finance_charges), NEVER transfer
  for (const feeDesc of ["COMISION AVANCE", "COMISION POR AVANCE DIGITAL", "COSTO TRANSACCIONAL"]) {
    const fee = classifySmartImportRow(
      { bookingDate: "2026-07-04", description: feeDesc, amountMinor: -650000 },
      makeCtx("acc-rappicard"),
    );
    assert.equal(fee.entryKind, "expense", feeDesc);
    assert.equal(fee.categorySlug, "finance_charges", feeDesc);
    assert.equal(fee.counterpartyAccountId, null, feeDesc);
    assert.equal(fee.smartReason, "advance_fee", feeDesc);
  }
});

test("Rule C routes third-party P2P transfers to expense/income eligible for Recategorizer rules while keeping blind transfers as transfer", async () => {
  const rules = [
    {
      id: "rule-family",
      match_pattern: "MARIA QUINTERO",
      match_kind: "contains",
      direction: "outflow",
      target_category_account_id: "sys-housing",
      target_category_account_name: "Expense:Housing",
      target_category_account_type: "expense",
      target_category_currency: "COP",
      target_category_slug: "housing",
      display_name: "Apoyo familiar",
      priority: 10,
      active: true,
      created_at: "2026-08-01T00:00:00Z",
      updated_at: "2026-08-01T00:00:00Z",
    },
  ];

  const statement = {
    adapterId: "nequi-pdf",
    adapterLabel: "Nequi (PDF)",
    sourceFormat: "pdf",
    currency: "COP",
    periodStart: "2026-08-01",
    periodEnd: "2026-08-31",
    openingBalanceMinor: 100000000,
    closingBalanceMinor: 65000000,
    rows: [
      { bookingDate: "2026-08-02", description: "Enviaste a Maria Quintero", amountMinor: -25000000, suggestedKind: "expense", suggestedCategorySlug: "other" },
      { bookingDate: "2026-08-05", description: "Transf de Camilo Paredes", amountMinor: 10000000, suggestedKind: "income", suggestedCategorySlug: "other_income" },
      { bookingDate: "2026-08-08", description: "Transferencia cta suc virtual", amountMinor: -20000000, suggestedKind: "expense", suggestedCategorySlug: "other" },
    ],
    warnings: [],
  };

  const prepared = await prepareSmartImportRows({
    statement,
    targetAccount: VAULT_ACCOUNTS.find((a) => a.id === "acc-nequi"),
    vaultAccounts: VAULT_ACCOUNTS,
    ownerDisplayNames: SYNTHETIC_OWNER,
    recentLedgerEntries: [],
    rules,
  });

  // Row 0: Third-party outflow -> expense + Recategorizer rule applied!
  assert.equal(prepared.rows[0].entryKind, "expense");
  assert.equal(prepared.rows[0].categorySlug, "housing");
  assert.equal(prepared.rows[0].displayName, "Apoyo familiar");
  assert.equal(prepared.rows[0].matchedRuleId, "rule-family");
  assert.equal(prepared.rows[0].smartReason, "third_party_p2p");
  assert.equal(prepared.rows[0].counterpartyAccountId, null);

  // Row 1: Third-party inflow -> income (NOT blocking transfer!)
  assert.equal(prepared.rows[1].entryKind, "income");
  assert.equal(prepared.rows[1].categorySlug, "other_income");
  assert.equal(prepared.rows[1].smartReason, "third_party_p2p");

  // Row 2: Blind bank transfer -> kept as transfer (does not silently mispost as expense)
  assert.equal(prepared.rows[2].entryKind, "transfer");
  assert.equal(prepared.rows[2].smartReason, "blind_transfer");
  assert.equal(prepared.rows[2].counterpartyAccountId, null);

  assert.equal(prepared.summary.thirdPartyP2pCount, 2);
});

test("Same-statement debt restructuring / novation and rediferido pairs net to $0 and are auto-excluded without blocking import", async () => {
  const rows = [
    { bookingDate: "2026-06-15", description: "PAGO TOTAL OBLIGACION_NOVACION", amountMinor: 450000000, suggestedKind: "card_payment", suggestedCategorySlug: "card_payment" },
    { bookingDate: "2026-06-15", description: "REFINANCIAR DEUDA", amountMinor: -450000000, suggestedKind: "expense", suggestedCategorySlug: "other" },
    { bookingDate: "2026-06-18", description: "AJUSTE PAGO REDIFERIDO", amountMinor: 120000000, suggestedKind: "card_payment", suggestedCategorySlug: "card_payment" },
    { bookingDate: "2026-06-19", description: "AJUSTE COMPRA REDIFERIDO", amountMinor: -120000000, suggestedKind: "expense", suggestedCategorySlug: "other" },
    { bookingDate: "2026-06-20", description: "SUPERMERCADO NORMAL", amountMinor: -15000000, suggestedKind: "expense", suggestedCategorySlug: "food" },
  ];

  const pairs = detectRestructuringPairs(rows);
  assert.equal(pairs.get(0), 1);
  assert.equal(pairs.get(1), 0);
  assert.equal(pairs.get(2), 3);
  assert.equal(pairs.get(3), 2);
  assert.equal(pairs.has(4), false);

  const statement = {
    adapterId: "bogota-card-pdf",
    adapterLabel: "Banco de Bogotá TC",
    expectedAccountType: "liability_credit_card",
    sourceFormat: "pdf",
    currency: "COP",
    periodStart: "2026-06-01",
    periodEnd: "2026-06-30",
    openingBalanceMinor: -500000000,
    closingBalanceMinor: -515000000,
    rows,
    warnings: [],
  };

  const prepared = await prepareSmartImportRows({
    statement,
    targetAccount: VAULT_ACCOUNTS.find((a) => a.id === "acc-bdb-mc"),
    vaultAccounts: VAULT_ACCOUNTS,
    ownerDisplayNames: SYNTHETIC_OWNER,
    recentLedgerEntries: [],
    rules: [],
  });

  // All 4 restructuring rows auto-excluded; normal purchase stays included
  for (const idx of [0, 1, 2, 3]) {
    assert.equal(prepared.rows[idx].include, false);
    assert.equal(prepared.rows[idx].smartReason, "restructuring_pair");
  }
  assert.equal(prepared.rows[4].include, true);
  assert.equal(prepared.summary.restructuringExcludedCount, 4);

  // Batch builds cleanly without throwing missing-counterparty error!
  const payload = buildImportBatchPayload({
    account: VAULT_ACCOUNTS.find((a) => a.id === "acc-bdb-mc"),
    statement,
    filename: "bdb-novation.pdf",
    fileSha256: "a".repeat(64),
    rows: prepared.rows,
  });
  assert.equal(payload.entries.length, 1);
  assert.equal(payload.entries[0].description, "SUPERMERCADO NORMAL");
});

test("Anti-false-positive guard rejects pairing retail merchant purchases against third-party P2P transfers within +/- 4 days", () => {
  const recentLedger = [
    {
      id: "je-p2p-in",
      booking_date: "2026-09-10",
      entry_kind: "income",
      status: "reconciled",
      description: "De Daniela Ortiz",
      category_slug: "other_income",
      source: "pdf_import",
      reversal_of_id: null,
      is_reversed: false,
      created_at: "2026-09-10T10:00:00Z",
      postings: [
        {
          id: 1,
          account_id: "acc-nequi",
          account_name: "Nequi Principal",
          institution: "Nequi",
          account_type: "asset_wallet",
          is_system: false,
          currency: "COP",
          amount_minor: 4500000,
        },
      ],
    },
    {
      id: "je-retail-out",
      booking_date: "2026-09-11",
      entry_kind: "expense",
      status: "reconciled",
      description: "COMPRA EN DOMINOS BOGOTA",
      category_slug: "food",
      source: "pdf_import",
      reversal_of_id: null,
      is_reversed: false,
      created_at: "2026-09-11T19:00:00Z",
      postings: [
        {
          id: 2,
          account_id: "acc-rappicard",
          account_name: "RappiCard",
          institution: "Davivienda",
          account_type: "liability_credit_card",
          is_system: false,
          currency: "COP",
          amount_minor: -4500000,
        },
      ],
    },
    {
      id: "je-real-payment",
      booking_date: "2026-09-12",
      entry_kind: "card_payment",
      status: "reconciled",
      description: "Pago de RappiCard",
      category_slug: "card_payment",
      source: "pdf_import",
      reversal_of_id: null,
      is_reversed: false,
      created_at: "2026-09-12T12:00:00Z",
      postings: [
        {
          id: 3,
          account_id: "acc-rappicuenta",
          account_name: "RappiCuenta",
          institution: "RappiPay",
          account_type: "asset_bank",
          is_system: false,
          currency: "COP",
          amount_minor: -30000000,
        },
      ],
    },
  ];

  // 1. Incoming retail purchases on RappiCard must NEVER match third-party Nequi inflow of same amount ($45.000)
  const cardMatches = detectInternalTransferMatches(
    [
      { bookingDate: "2026-09-11", description: "COMPRA EN OXXO CHAPINERO", amountMinor: -4500000, suggestedKind: "expense" },
      { bookingDate: "2026-09-12", description: "DOMINOS PIZZA", amountMinor: -4500000, suggestedKind: "expense" },
      { bookingDate: "2026-09-13", description: "PAGO PSE RAPPICARD", amountMinor: 30000000, suggestedKind: "card_payment" },
    ],
    recentLedger,
    "acc-rappicard",
    "COP",
    true,
  );
  assert.equal(cardMatches[0], null);
  assert.equal(cardMatches[1], null);
  assert.equal(cardMatches[2]?.matchedEntryId, "je-real-payment");
  assert.equal(cardMatches[2]?.counterpartyAccountId, "acc-rappicuenta");

  // 2. Reverse direction: incoming third-party P2P inflow on Nequi must NEVER match retail purchase on RappiCard
  const nequiMatches = detectInternalTransferMatches(
    [
      { bookingDate: "2026-09-12", description: "Recibiste de Daniela Ortiz", amountMinor: 4500000, suggestedKind: "income" },
    ],
    recentLedger,
    "acc-nequi",
    "COP",
    false,
  );
  assert.equal(nequiMatches[0], null);
});

test("Batch-apply counterpart helper counts and updates all identical normalized descriptions cleanly", () => {
  const rows = [
    { index: 0, description: "TRANSFERENCIA CTA SUC VIRTUAL", rawDescription: "TRANSFERENCIA CTA SUC VIRTUAL", amountMinor: -10000000, entryKind: "transfer", categorySlug: "transfer", counterpartyAccountId: "acc-nu", counterpartySuggested: false },
    { index: 1, description: "Transferencia  cta suc virtual", rawDescription: "Transferencia  cta suc virtual", amountMinor: -20000000, entryKind: "transfer", categorySlug: "transfer", counterpartyAccountId: null, counterpartySuggested: false },
    { index: 2, description: "TRANSFERENCIA CTA SUC VIRTUAL", rawDescription: "TRANSFERENCIA CTA SUC VIRTUAL", amountMinor: -30000000, entryKind: "transfer", categorySlug: "transfer", counterpartyAccountId: null, counterpartySuggested: true },
    // Opposite sign -> must NOT be modified
    { index: 3, description: "TRANSFERENCIA CTA SUC VIRTUAL", rawDescription: "TRANSFERENCIA CTA SUC VIRTUAL", amountMinor: 10000000, entryKind: "transfer", categorySlug: "transfer", counterpartyAccountId: null, counterpartySuggested: false },
    // Provisional match -> must NOT be modified
    { index: 4, description: "TRANSFERENCIA CTA SUC VIRTUAL", rawDescription: "TRANSFERENCIA CTA SUC VIRTUAL", amountMinor: -15000000, entryKind: "transfer", categorySlug: "transfer", counterpartyAccountId: null, provisionalMatch: { entryId: "prov-1" } },
    // Different description -> must NOT be modified
    { index: 5, description: "ENVIO A OTRA LLAVE", rawDescription: "ENVIO A OTRA LLAVE", amountMinor: -5000000, entryKind: "transfer", categorySlug: "transfer", counterpartyAccountId: null, counterpartySuggested: false },
  ];

  assert.equal(countMatchingCounterpartRows(rows, 0, "acc-nu"), 2);

  const updated = applyCounterpartToMatchingRows(rows, 0, "acc-nu", "transfer");
  assert.equal(updated[0].counterpartyAccountId, "acc-nu");
  assert.equal(updated[1].counterpartyAccountId, "acc-nu");
  assert.equal(updated[1].counterpartySuggested, false);
  assert.equal(updated[2].counterpartyAccountId, "acc-nu");
  assert.equal(updated[2].counterpartySuggested, false);
  assert.equal(updated[3].counterpartyAccountId, null);
  assert.equal(updated[4].counterpartyAccountId, null);
  assert.equal(updated[5].counterpartyAccountId, null);

  // After batch-apply, count drops to 0
  assert.equal(countMatchingCounterpartRows(updated, 0, "acc-nu"), 0);
});
