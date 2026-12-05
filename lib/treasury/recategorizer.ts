// Pure, deterministic categorization rule engine and reclassification helpers for The Treasury.
// Zero runtime relative imports so Node 24 --experimental-strip-types tests can import directly.

import type {
  TreasuryCurrency,
  TreasuryJournalEntry,
  TreasurySystemAccount,
} from "./ledger.ts";

export type CategorizationMatchKind = "contains" | "exact";
export type CategorizationDirection = "outflow" | "inflow";

export interface TreasuryCategorizationRule {
  id: string;
  match_pattern: string;
  match_kind: CategorizationMatchKind;
  direction: CategorizationDirection | null;
  target_category_account_id: string;
  target_category_account_name: string;
  target_category_account_type: "expense" | "income";
  target_category_currency: TreasuryCurrency;
  target_category_slug: string | null;
  display_name: string | null;
  priority: number;
  active: boolean;
  created_at: string;
  updated_at: string;
}

export interface RuleMatchCandidate {
  description: string;
  direction?: CategorizationDirection | null;
}

export interface RuleMatchResult {
  rule: TreasuryCategorizationRule;
  categorySlug: string;
  targetCategoryAccountId: string;
  targetCategoryAccountType: "expense" | "income";
  displayName: string | null;
  normalizedPattern: string;
}

export const MAX_RECLASSIFY_BATCH_SIZE = 100;
export const MAX_RULE_PATTERN_LENGTH = 80;
export const MAX_RULE_DISPLAY_NAME_LENGTH = 120;

const SYSTEM_ACCOUNT_TO_SLUG: Readonly<Record<string, string>> = {
  "Expense:Food": "food",
  "Expense:Transport": "transport",
  "Expense:Housing": "housing",
  "Expense:Utilities": "utilities",
  "Expense:Entertainment": "entertainment",
  "Expense:Health": "health",
  "Expense:Shopping": "shopping",
  "Expense:Subscriptions": "subscriptions",
  "Expense:Taxes:GMF": "gmf",
  "Expense:FinanceCharges": "finance_charges",
  "Expense:Other": "other",
  "Income:Salary": "salary",
  "Income:Other": "other_income",
};

const SLUG_TO_SYSTEM_ACCOUNT: Readonly<Record<string, string>> = {
  food: "Expense:Food",
  transport: "Expense:Transport",
  housing: "Expense:Housing",
  utilities: "Expense:Utilities",
  entertainment: "Expense:Entertainment",
  health: "Expense:Health",
  shopping: "Expense:Shopping",
  subscriptions: "Expense:Subscriptions",
  gmf: "Expense:Taxes:GMF",
  finance_charges: "Expense:FinanceCharges",
  other: "Expense:Other",
  salary: "Income:Salary",
  other_income: "Income:Other",
};

const CONTROL_OR_BIDI_RE = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/u;

// Mirrors SQL `treasury.ledger_search_text(text)` 1:1:
// NFKD decomposition, diacritic stripping, lowercase, non-alphanumeric collapsed to single space, trimmed.
export function normalizeRuleText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function isValidRulePattern(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_RULE_PATTERN_LENGTH) return false;
  if (CONTROL_OR_BIDI_RE.test(trimmed)) return false;
  return normalizeRuleText(trimmed).length > 0;
}

export function isValidDisplayName(value: string, maxLength = 240): boolean {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return false;
  return !CONTROL_OR_BIDI_RE.test(trimmed);
}

export function categorySlugFromSystemAccountName(accountName: string): string | null {
  if (Object.hasOwn(SYSTEM_ACCOUNT_TO_SLUG, accountName)) {
    return SYSTEM_ACCOUNT_TO_SLUG[accountName];
  }
  const fallback = accountName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return fallback || null;
}

export function systemAccountNameFromCategorySlug(slug: string): string | null {
  if (Object.hasOwn(SLUG_TO_SYSTEM_ACCOUNT, slug)) {
    return SLUG_TO_SYSTEM_ACCOUNT[slug];
  }
  return null;
}

// Deterministic rule precedence:
//   1. priority ascending (lower number wins)
//   2. exact before contains
//   3. longest normalized pattern first
//   4. lexicographical normalized pattern, then id
export function compareRulesDeterministically(
  a: Pick<TreasuryCategorizationRule, "id" | "priority" | "match_kind" | "match_pattern">,
  b: Pick<TreasuryCategorizationRule, "id" | "priority" | "match_kind" | "match_pattern">,
): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  const kindRankA = a.match_kind === "exact" ? 0 : 1;
  const kindRankB = b.match_kind === "exact" ? 0 : 1;
  if (kindRankA !== kindRankB) return kindRankA - kindRankB;

  const normA = normalizeRuleText(a.match_pattern);
  const normB = normalizeRuleText(b.match_pattern);
  if (normA.length !== normB.length) return normB.length - normA.length;

  const lexical = normA.localeCompare(normB);
  if (lexical !== 0) return lexical;
  return a.id.localeCompare(b.id);
}

export function sortCategorizationRules(
  rules: readonly TreasuryCategorizationRule[],
): TreasuryCategorizationRule[] {
  return [...rules].sort(compareRulesDeterministically);
}

export function patternMatchesDescription(
  description: string,
  pattern: string,
  matchKind: CategorizationMatchKind,
): boolean {
  const normDesc = normalizeRuleText(description);
  const normPattern = normalizeRuleText(pattern);
  if (!normDesc || !normPattern) return false;
  if (matchKind === "exact") return normDesc === normPattern;
  return normDesc.includes(normPattern);
}

export function matchCategorizationRule(
  candidate: RuleMatchCandidate,
  rules: readonly TreasuryCategorizationRule[],
): RuleMatchResult | null {
  const normDesc = normalizeRuleText(candidate.description);
  if (!normDesc || rules.length === 0) return null;

  const ordered = sortCategorizationRules(rules);
  for (const rule of ordered) {
    if (!rule.active) continue;

    if (candidate.direction) {
      if (rule.direction !== null && rule.direction !== candidate.direction) continue;
      if (candidate.direction === "outflow" && rule.target_category_account_type !== "expense") continue;
      if (candidate.direction === "inflow" && rule.target_category_account_type !== "income") continue;
    }

    const normPattern = normalizeRuleText(rule.match_pattern);
    if (!normPattern) continue;

    const matched = rule.match_kind === "exact"
      ? normDesc === normPattern
      : normDesc.includes(normPattern);
    if (!matched) continue;

    const slug =
      rule.target_category_slug ??
      categorySlugFromSystemAccountName(rule.target_category_account_name) ??
      (rule.target_category_account_type === "income" ? "other_income" : "other");

    return {
      rule,
      categorySlug: slug,
      targetCategoryAccountId: rule.target_category_account_id,
      targetCategoryAccountType: rule.target_category_account_type,
      displayName: rule.display_name?.trim() || null,
      normalizedPattern: normPattern,
    };
  }

  return null;
}

const BANK_PREFIX_PATTERNS = [
  /^compra\s+(?:pos|nacional|internacional|virtual|en|con\s+tarjeta)\s+/i,
  /^pago\s+(?:pse|virtual|sucursal|factura|automatico|tarjeta)\s+/i,
  /^(?:dlo|mp|payu|wompi|bold|epayco|mercadopago)\s*\*\s*/i,
  /^(?:cr|db)\s+/i,
] as const;

// Derives a clean default contains pattern from an immutable bank raw_description.
export function deriveRulePattern(rawDescription: string): string {
  let cleaned = rawDescription
    .replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return "";

  for (const prefix of BANK_PREFIX_PATTERNS) {
    const stripped = cleaned.replace(prefix, "").trim();
    if (stripped.length >= 3) {
      cleaned = stripped;
    }
  }

  // Strip trailing Colombian city/country boilerplate and long numeric reference suffixes when merchant text remains.
  const withoutTrailingNoise = cleaned
    .replace(/\s+(?:bogota|medellin|cali|barranquilla|cartagena|colombia|co|col)\b.*$/i, "")
    .replace(/\s+#?\d{5,}\b.*$/i, "")
    .trim();

  if (normalizeRuleText(withoutTrailingNoise).length >= 3) {
    cleaned = withoutTrailingNoise;
  }

  return cleaned.slice(0, MAX_RULE_PATTERN_LENGTH).trim();
}

export function entryDisplayTitle(
  entry: Pick<TreasuryJournalEntry, "description" | "display_name">,
): string {
  return entry.display_name?.trim() || entry.description;
}

export function entryRawDescription(
  entry: Pick<TreasuryJournalEntry, "description" | "raw_description">,
): string {
  return entry.raw_description?.trim() || entry.description;
}

export function entryCategoryPosting(
  entry: Pick<TreasuryJournalEntry, "postings">,
): TreasuryJournalEntry["postings"][number] | null {
  return entry.postings.find((leg) => leg.account_type === "expense" || leg.account_type === "income") ?? null;
}

export function entryDirection(
  entry: Pick<TreasuryJournalEntry, "entry_kind" | "postings">,
): CategorizationDirection | null {
  if (entry.entry_kind === "income") return "inflow";
  if (entry.entry_kind === "expense" || entry.entry_kind === "fee_or_tax") return "outflow";
  const catLeg = entryCategoryPosting(entry);
  if (catLeg?.account_type === "income") return "inflow";
  if (catLeg?.account_type === "expense") return "outflow";
  return null;
}

export function isEntryReclassifiable(
  entry: Pick<TreasuryJournalEntry, "entry_kind" | "status" | "is_reversed">,
): { canRename: boolean; canRecategorize: boolean } {
  if (entry.status === "voided" || entry.entry_kind === "reversal" || entry.is_reversed) {
    return { canRename: false, canRecategorize: false };
  }
  const canRecategorize =
    entry.entry_kind === "expense" ||
    entry.entry_kind === "income" ||
    entry.entry_kind === "fee_or_tax";
  return { canRename: true, canRecategorize };
}

export function isEntryUncategorized(
  entry: Pick<TreasuryJournalEntry, "entry_kind" | "status" | "is_reversed" | "category_slug" | "postings">,
): boolean {
  if (entry.status === "voided" || entry.is_reversed) return false;
  if (entry.entry_kind !== "expense" && entry.entry_kind !== "income" && entry.entry_kind !== "fee_or_tax") {
    return false;
  }
  if (
    entry.category_slug === null ||
    entry.category_slug === "other" ||
    entry.category_slug === "other_income" ||
    entry.category_slug === "uncategorized"
  ) {
    return true;
  }
  return entry.postings.some(
    (leg) => leg.is_system && (leg.account_name === "Expense:Other" || leg.account_name === "Income:Other"),
  );
}

export function findMatchingUncategorizedEntryIds(
  entries: readonly TreasuryJournalEntry[],
  options: {
    pattern: string;
    matchKind: CategorizationMatchKind;
    direction: CategorizationDirection | null;
    excludeEntryId?: string;
    limit?: number;
  },
): string[] {
  const max = Math.min(options.limit ?? MAX_RECLASSIFY_BATCH_SIZE, MAX_RECLASSIFY_BATCH_SIZE);
  const matched: string[] = [];
  for (const entry of entries) {
    if (matched.length >= max) break;
    if (options.excludeEntryId && entry.id === options.excludeEntryId) continue;
    if (!isEntryUncategorized(entry)) continue;
    const dir = entryDirection(entry);
    if (options.direction && dir !== options.direction) continue;
    const raw = entryRawDescription(entry);
    const title = entryDisplayTitle(entry);
    if (
      patternMatchesDescription(raw, options.pattern, options.matchKind) ||
      patternMatchesDescription(title, options.pattern, options.matchKind)
    ) {
      matched.push(entry.id);
    }
  }
  return matched;
}

export function resolveCategorySystemAccount(
  systemAccounts: readonly TreasurySystemAccount[],
  accountType: "expense" | "income",
  currency: TreasuryCurrency,
  categorySlug: string,
): TreasurySystemAccount | null {
  const sysName = systemAccountNameFromCategorySlug(categorySlug);
  if (!sysName) return null;
  return (
    systemAccounts.find(
      (acct) => acct.account_type === accountType && acct.currency === currency && acct.name === sysName,
    ) ??
    systemAccounts.find((acct) => acct.account_type === accountType && acct.name === sysName) ??
    null
  );
}
