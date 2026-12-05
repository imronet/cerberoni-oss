import assert from "node:assert/strict";
import test from "node:test";
import {
  compareRulesDeterministically,
  deriveRulePattern,
  findMatchingUncategorizedEntryIds,
  isEntryReclassifiable,
  isEntryUncategorized,
  isValidDisplayName,
  isValidRulePattern,
  matchCategorizationRule,
  normalizeRuleText,
} from "../lib/treasury/recategorizer.ts";
import { applyCategorizationRulesToImportRow, buildImportBatchPayload } from "../lib/treasury/reconcile.ts";

function makeRule(patch) {
  return {
    id: "00000000-0000-4000-8000-000000000001",
    match_pattern: "rappi",
    match_kind: "contains",
    direction: "outflow",
    target_category_account_id: "11111111-1111-4111-8111-111111111111",
    target_category_account_name: "Expense:Food",
    target_category_account_type: "expense",
    target_category_currency: "COP",
    target_category_slug: "food",
    display_name: "Rappi",
    priority: 100,
    active: true,
    created_at: "2026-10-01T00:00:00Z",
    updated_at: "2026-10-01T00:00:00Z",
    ...patch,
  };
}

test("normalizeRuleText folds case, strips diacritics, and collapses punctuation/whitespace", () => {
  assert.equal(normalizeRuleText("  Café   Ñandú - Bogotá!!  "), "cafe nandu bogota");
  assert.equal(normalizeRuleText("DLO*RAPPI_PRIME\t#0012"), "dlo rappi prime 0012");
  assert.equal(normalizeRuleText("   ---   "), "");
});

test("rule precedence enforces priority asc, exact before contains, and longest pattern first", () => {
  const genericContains = makeRule({
    id: "r-generic",
    match_pattern: "rappi",
    match_kind: "contains",
    target_category_account_name: "Expense:Food",
    target_category_slug: "food",
    display_name: "Rappi",
    priority: 100,
  });
  const longerContains = makeRule({
    id: "r-longer",
    match_pattern: "rappi prime",
    match_kind: "contains",
    target_category_account_name: "Expense:Subscriptions",
    target_category_slug: "subscriptions",
    display_name: "Rappi Prime",
    priority: 100,
  });
  const exactSamePriority = makeRule({
    id: "r-exact",
    match_pattern: "Rappi",
    match_kind: "exact",
    target_category_account_name: "Expense:Shopping",
    target_category_slug: "shopping",
    display_name: "Rappi Exacto",
    priority: 100,
  });
  const higherPriorityWins = makeRule({
    id: "r-priority",
    match_pattern: "rappi",
    match_kind: "contains",
    target_category_account_name: "Expense:Entertainment",
    target_category_slug: "entertainment",
    display_name: "Rappi Prioritario",
    priority: 20,
  });
  const inactiveRule = makeRule({
    id: "r-inactive",
    match_pattern: "rappi",
    match_kind: "contains",
    priority: 1,
    active: false,
    display_name: "Should Ignore",
  });

  // Longest normalized pattern wins when priority & match_kind tie.
  const primeMatch = matchCategorizationRule(
    { description: "COMPRA DLO*RAPPÍ PRIME BOGOTÁ", direction: "outflow" },
    [genericContains, longerContains, inactiveRule],
  );
  assert.equal(primeMatch?.rule.id, "r-longer");
  assert.equal(primeMatch?.categorySlug, "subscriptions");
  assert.equal(primeMatch?.displayName, "Rappi Prime");

  // Exact wins over contains when priority ties.
  const exactMatch = matchCategorizationRule(
    { description: "  RAPPI  ", direction: "outflow" },
    [genericContains, exactSamePriority],
  );
  assert.equal(exactMatch?.rule.id, "r-exact");
  assert.equal(exactMatch?.categorySlug, "shopping");

  // Lower priority number beats exact at higher priority number.
  const prioMatch = matchCategorizationRule(
    { description: "Rappi", direction: "outflow" },
    [exactSamePriority, higherPriorityWins, inactiveRule],
  );
  assert.equal(prioMatch?.rule.id, "r-priority");
  assert.equal(prioMatch?.displayName, "Rappi Prioritario");

  // Comparator stability check.
  const sorted = [genericContains, exactSamePriority, longerContains, higherPriorityWins].sort(compareRulesDeterministically);
  assert.deepEqual(sorted.map((r) => r.id), ["r-priority", "r-exact", "r-longer", "r-generic"]);
});

test("direction filtering and account type guard prevent cross-class matches", () => {
  const incomeRule = makeRule({
    id: "r-salary",
    match_pattern: "acme nomina",
    match_kind: "contains",
    direction: "inflow",
    target_category_account_name: "Income:Salary",
    target_category_account_type: "income",
    target_category_slug: "salary",
    display_name: "Nómina Acme",
  });
  const wildcardExpenseRule = makeRule({
    id: "r-any-expense",
    match_pattern: "acme",
    match_kind: "contains",
    direction: null,
    target_category_account_name: "Expense:Shopping",
    target_category_account_type: "expense",
    target_category_slug: "shopping",
    display_name: "Acme Tienda",
  });

  assert.equal(
    matchCategorizationRule({ description: "PAGO ACME NOMINA", direction: "outflow" }, [incomeRule]),
    null,
  );
  const inflowMatch = matchCategorizationRule(
    { description: "ABONO ACME NÓMINA", direction: "inflow" },
    [wildcardExpenseRule, incomeRule],
  );
  assert.equal(inflowMatch?.rule.id, "r-salary");
  assert.equal(inflowMatch?.categorySlug, "salary");
});

test("deriveRulePattern, validation boundaries, and eligibility helpers behave deterministically", () => {
  assert.equal(deriveRulePattern("COMPRA POS DLO*RAPPI BOGOTA CO"), "RAPPI");
  assert.equal(deriveRulePattern("PAGO PSE ENEL CODENSA #9876543"), "ENEL CODENSA");
  assert.equal(deriveRulePattern("   "), "");

  assert.equal(isValidRulePattern(""), false);
  assert.equal(isValidRulePattern("---"), false);
  assert.equal(isValidRulePattern("A".repeat(80)), true);
  assert.equal(isValidRulePattern("A".repeat(81)), false);
  assert.equal(isValidRulePattern("BAD\nTEXT"), false);
  assert.equal(isValidRulePattern("BAD\u202ETEXT"), false);

  assert.equal(isValidDisplayName("Café Aurora"), true);
  assert.equal(isValidDisplayName("   "), false);
  assert.equal(isValidDisplayName("Bad\tName"), false);

  assert.deepEqual(
    isEntryReclassifiable({ entry_kind: "expense", status: "reconciled", is_reversed: false }),
    { canRename: true, canRecategorize: true },
  );
  assert.deepEqual(
    isEntryReclassifiable({ entry_kind: "card_payment", status: "reconciled", is_reversed: false }),
    { canRename: true, canRecategorize: false },
  );
  assert.deepEqual(
    isEntryReclassifiable({ entry_kind: "expense", status: "voided", is_reversed: false }),
    { canRename: false, canRecategorize: false },
  );
  assert.deepEqual(
    isEntryReclassifiable({ entry_kind: "reversal", status: "reconciled", is_reversed: false }),
    { canRename: false, canRecategorize: false },
  );

  const uncatEntry = {
    id: "e-1",
    booking_date: "2026-10-01",
    entry_kind: "expense",
    status: "reconciled",
    description: "COMPRA POS DLO*RAPPI",
    raw_description: "COMPRA POS DLO*RAPPI",
    display_name: "COMPRA POS DLO*RAPPI",
    category_slug: "other",
    source: "csv_import",
    reversal_of_id: null,
    is_reversed: false,
    created_at: "2026-10-01T00:00:00Z",
    postings: [
      { id: 1, account_id: "a1", account_name: "Bank", institution: "Bancolombia", account_type: "asset_bank", is_system: false, currency: "COP", amount_minor: -10000 },
      { id: 2, account_id: "s1", account_name: "Expense:Other", institution: "System", account_type: "expense", is_system: true, currency: "COP", amount_minor: 10000 },
    ],
  };
  const categorizedEntry = {
    ...uncatEntry,
    id: "e-2",
    category_slug: "food",
    postings: [
      uncatEntry.postings[0],
      { ...uncatEntry.postings[1], account_name: "Expense:Food" },
    ],
  };

  assert.equal(isEntryUncategorized(uncatEntry), true);
  assert.equal(isEntryUncategorized(categorizedEntry), false);
  assert.deepEqual(
    findMatchingUncategorizedEntryIds([uncatEntry, categorizedEntry], {
      pattern: "rappi",
      matchKind: "contains",
      direction: "outflow",
    }),
    ["e-1"],
  );
});

test("statement import applies deterministic rule suggestions and preserves raw_description in batch payload", () => {
  const spotifyRule = makeRule({
    id: "r-spotify",
    match_pattern: "spotify",
    match_kind: "contains",
    direction: "outflow",
    target_category_account_name: "Expense:Subscriptions",
    target_category_account_type: "expense",
    target_category_slug: "subscriptions",
    display_name: "Spotify",
  });

  const suggestion = applyCategorizationRulesToImportRow(
    {
      description: "COMPRA INT SPOTIFY COLOMBIA",
      amountMinor: -1690000,
      entryKind: "expense",
      categorySlug: "other",
    },
    [spotifyRule],
  );
  assert.equal(suggestion.displayName, "Spotify");
  assert.equal(suggestion.categorySlug, "subscriptions");
  assert.equal(suggestion.entryKind, "expense");
  assert.equal(suggestion.matchedRuleId, "r-spotify");

  const payload = buildImportBatchPayload({
    account: { id: "acc-1", currency: "COP", account_type: "liability_credit_card" },
    statement: {
      adapterId: "generic-csv",
      adapterLabel: "CSV",
      sourceFormat: "csv",
      currency: "COP",
      periodStart: "2026-10-01",
      periodEnd: "2026-10-31",
      openingBalanceMinor: 0,
      closingBalanceMinor: -1690000,
      rows: [],
    },
    filename: "oct.csv",
    fileSha256: "a".repeat(64),
    rows: [{
      index: 0,
      bookingDate: "2026-10-12",
      description: "COMPRA INT SPOTIFY COLOMBIA",
      rawDescription: "COMPRA INT SPOTIFY COLOMBIA",
      displayName: suggestion.displayName,
      matchedRuleId: suggestion.matchedRuleId,
      amountMinor: -1690000,
      entryKind: suggestion.entryKind,
      categorySlug: suggestion.categorySlug,
      dedupFingerprint: "b".repeat(64),
      sameDayOrdinal: 1,
      counterpartyAccountId: null,
      transferMatch: null,
      provisionalMatch: null,
      include: true,
    }],
  });

  assert.equal(payload.entries.length, 1);
  assert.equal(payload.entries[0].description, "Spotify");
  assert.equal(payload.entries[0].display_name, "Spotify");
  assert.equal(payload.entries[0].raw_description, "COMPRA INT SPOTIFY COLOMBIA");
  assert.equal(payload.entries[0].category_slug, "subscriptions");
});
