// Deterministic Math Gate, idempotent SHA-256 deduplication, internal transfer detection,
// and double-entry batch builder for The Treasury Statement Importers (Slice 2).

import type {
  TreasuryAccountSummary,
  TreasuryCurrency,
  TreasuryJournalEntry,
  TreasuryPostingDraft,
} from "./ledger";
import type {
  ImportEntryKind,
  LoanPaymentBreakdown,
  ParsedStatement,
  ParsedStatementRow,
  StatementSourceFormat,
} from "./importers/types";
import { hasStatementCurrencyMismatch } from "./importers/parse-utils.ts";
import {
  applyCounterpartToMatchingRows,
  classifySmartImportRow,
  countMatchingCounterpartRows,
  detectRestructuringPairs,
  extractOwnerNameTokens,
  hasTransferPaymentOrAdvanceSignal,
  isCashAdvanceDescription,
  isRetailMerchantDescription,
  normalizeDescriptionForBatchApply,
  rankCounterpartAccounts,
  type SmartMatchingContext,
  type SmartMatchingVaultAccount,
  type SmartMatchReason,
} from "./importers/smart-matching.ts";
import { matchCategorizationRule, type TreasuryCategorizationRule } from "./recategorizer.ts";

export {
  applyCounterpartToMatchingRows,
  classifySmartImportRow,
  countMatchingCounterpartRows,
  detectRestructuringPairs,
  extractOwnerNameTokens,
  hasTransferPaymentOrAdvanceSignal,
  isCashAdvanceDescription,
  isRetailMerchantDescription,
  normalizeDescriptionForBatchApply,
  rankCounterpartAccounts,
  type SmartMatchingContext,
  type SmartMatchingVaultAccount,
  type SmartMatchReason,
};

export interface MathGateResult {
  status: "passed" | "failed" | "unavailable";
  openingBalanceMinor: number | null;
  sumDeltaMinor: number;
  computedClosingMinor: number | null;
  closingBalanceMinor: number | null;
  discrepancyMinor: number;
}

function safeMathGateMinor(value: number | bigint): number {
  const minor = Number(value);
  if (!Number.isSafeInteger(minor)) throw new RangeError("Statement total exceeds safe minor-unit range.");
  return minor;
}

export function evaluateMathGate(statement: ParsedStatement): MathGateResult {
  const { openingBalanceMinor, closingBalanceMinor } = statement;
  const delta = statement.rows.reduce((sum, row) => sum + BigInt(safeMathGateMinor(row.amountMinor)), 0n);
  const sumDeltaMinor = safeMathGateMinor(delta);

  if (openingBalanceMinor === null || closingBalanceMinor === null) {
    return {
      status: "unavailable",
      openingBalanceMinor,
      sumDeltaMinor,
      computedClosingMinor: null,
      closingBalanceMinor,
      discrepancyMinor: 0,
    };
  }

  const computed = BigInt(safeMathGateMinor(openingBalanceMinor)) + delta;
  const discrepancy = BigInt(safeMathGateMinor(closingBalanceMinor)) - computed;
  return {
    status: discrepancy === 0n ? "passed" : "failed",
    openingBalanceMinor,
    sumDeltaMinor,
    computedClosingMinor: safeMathGateMinor(computed),
    closingBalanceMinor,
    discrepancyMinor: safeMathGateMinor(discrepancy),
  };
}

export function isVerifiedZeroActivity(statement: ParsedStatement): boolean {
  return statement.adapterId !== "unknown" &&
    statement.noActivityReported === true &&
    statement.rows.length === 0 &&
    statement.openingBalanceMinor !== null &&
    statement.openingBalanceMinor === statement.closingBalanceMinor;
}

export function statementPredatesOpeningBalance(statement: ParsedStatement, openingDate: string): boolean {
  const end = statement.periodEnd ?? statement.rows.reduce(
    (latest, row) => row.bookingDate > latest ? row.bookingDate : latest,
    "",
  );
  return end !== "" && end < openingDate;
}

export function normalizeDescForDedup(description: string): string {
  return description
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 24);
}

export function assignSameDayOrdinals(
  rows: readonly Pick<ParsedStatementRow, "bookingDate" | "amountMinor" | "description">[],
): number[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const key = `${row.bookingDate}|${row.amountMinor}|${normalizeDescForDedup(row.description)}`;
    const next = (seen.get(key) ?? 0) + 1;
    seen.set(key, next);
    return next;
  });
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export async function computeFileSha256(bytes: Uint8Array): Promise<string> {
  return sha256Hex(bytes);
}

// Idempotent fingerprint: SHA-256(account_id | booking_date | amount_minor | normalized_desc_24 | same_day_ordinal).
export async function computeDedupFingerprint(params: {
  accountId: string;
  bookingDate: string;
  amountMinor: number;
  description: string;
  sameDayOrdinal: number;
}): Promise<string> {
  const normDesc = normalizeDescForDedup(params.description);
  const raw = `${params.accountId}|${params.bookingDate}|${params.amountMinor}|${normDesc}|${params.sameDayOrdinal}`;
  return sha256Hex(new TextEncoder().encode(raw));
}

export interface TransferMatchCandidate {
  matchedEntryId: string;
  matchedBookingDate: string;
  counterpartyAccountId: string;
  counterpartyAccountName: string;
  suggestedKind: "transfer" | "card_payment";
  recordedTogether: boolean;
}

const statementWindowDays = 4;
const dayMs = 86_400_000;

function isoDateToDays(iso: string): number {
  return Date.parse(iso + "T00:00:00Z") / dayMs;
}

export function statementMatchRange(rows: readonly Pick<ParsedStatementRow, "bookingDate">[]): [string, string] {
  const dates = rows.map((row) => row.bookingDate).sort();
  const date = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
  return [
    date(isoDateToDays(dates[0]) - statementWindowDays),
    date(isoDateToDays(dates[dates.length - 1]) + statementWindowDays),
  ];
}

export interface ProvisionalMatchCandidate {
  entryId: string;
  description: string;
  bookingDate: string;
  amountMinor: number;
  fx: boolean;
}

export function matchProvisionalStatementRows(
  rows: readonly Pick<ParsedStatementRow, "bookingDate" | "amountMinor">[],
  entries: readonly TreasuryJournalEntry[],
  accountId: string,
  currency: TreasuryCurrency,
): Array<ProvisionalMatchCandidate | null> {
  const candidates = entries.flatMap((entry) => {
    if (entry.status !== "provisional" || entry.is_reversed ||
        entry.entry_kind === "reversal" || entry.entry_kind === "opening_balance") return [];
    const target = entry.postings.filter((leg) => leg.account_id === accountId && leg.currency === currency && !leg.is_system);
    if (target.some((leg) => !Number.isSafeInteger(leg.amount_minor))) return [];
    const amount = target.reduce((sum, leg) => sum + BigInt(leg.amount_minor), 0n);
    if (amount === 0n || amount > BigInt(Number.MAX_SAFE_INTEGER) || amount < BigInt(Number.MIN_SAFE_INTEGER)) return [];
    const sameCurrencyOffsets = entry.postings.filter((leg) => leg.account_id !== accountId && leg.currency === currency);
    const hasForeignAmount = entry.original_fx_currency === "USD" || entry.original_fx_currency === "EUR" ||
      (entry.entry_kind === "fx_conversion" && entry.postings.some((leg) => leg.currency === "USD" || leg.currency === "EUR"));
    const canAdjust = currency === "COP" && hasForeignAmount &&
      sameCurrencyOffsets.length > 0 && sameCurrencyOffsets.every((leg) => leg.is_system &&
        leg.account_id === sameCurrencyOffsets[0].account_id);
    return [{ entry, amount, canAdjust, day: isoDateToDays(entry.booking_date) }];
  });

  const matches = rows.map((row) => {
    const amount = BigInt(row.amountMinor);
    const day = isoDateToDays(row.bookingDate);
    return candidates.flatMap((candidate) => {
      const days = Math.abs(day - candidate.day);
      if (days > statementWindowDays || (amount > 0n) !== (candidate.amount > 0n) || amount === 0n) return [];
      const difference = amount - candidate.amount;
      const delta = difference < 0n ? -difference : difference;
      const estimate = candidate.amount < 0n ? -candidate.amount : candidate.amount;
      if (delta !== 0n && (!candidate.canAdjust || delta * 100n > estimate * 3n)) return [];
      return [{ ...candidate, days, delta }];
    }).sort((a, b) => {
      if ((a.delta === 0n) !== (b.delta === 0n)) return a.delta === 0n ? -1 : 1;
      if (a.days !== b.days) return a.days - b.days;
      if (a.delta !== b.delta) return a.delta < b.delta ? -1 : 1;
      return a.entry.id.localeCompare(b.entry.id);
    });
  });
  const used = new Set<string>();
  const result = Array<ProvisionalMatchCandidate | null>(rows.length).fill(null);
  // Reserve exact matches first. Same-day repetitions retain statement row order.
  for (const exact of [true, false]) {
    for (const [index, options] of matches.entries()) {
      if (result[index]) continue;
      const candidate = options.find(({ entry, delta }) => (delta === 0n) === exact && !used.has(entry.id));
      if (!candidate) continue;
      used.add(candidate.entry.id);
      result[index] = {
        entryId: candidate.entry.id, description: candidate.entry.description, bookingDate: candidate.entry.booking_date,
        amountMinor: Number(candidate.amount), fx: candidate.delta !== 0n,
      };
    }
  }
  return result;
}

// Flag opposite postings on other accounts within the same statement matching window,
// enforcing an anti-false-positive guard against retail merchant collisions.
export function detectInternalTransferMatches(
  rows: readonly (Pick<ParsedStatementRow, "bookingDate" | "amountMinor" | "suggestedKind"> &
    Partial<Pick<ParsedStatementRow, "description">>)[],
  recentLedgerEntries: readonly TreasuryJournalEntry[],
  targetAccountId: string,
  targetCurrency: TreasuryCurrency,
  targetIsLiability: boolean,
): Array<TransferMatchCandidate | null> {
  const candidates: Array<{
    entryId: string;
    bookingDate: string;
    dayNum: number;
    accountId: string;
    accountName: string;
    isLiability: boolean;
    amountMinor: number;
    recordedTogether: boolean;
    entryKind: string;
    description: string;
  }> = [];

  for (const entry of recentLedgerEntries) {
    if (entry.status === "voided" || entry.is_reversed || entry.entry_kind === "reversal" || entry.entry_kind === "opening_balance") continue;
    const dayNum = isoDateToDays(entry.booking_date);
    const entryDesc = entry.raw_description ?? entry.description ?? "";
    for (const leg of entry.postings) {
      if (leg.is_system) continue;
      if (leg.currency !== targetCurrency) continue;
      if (leg.account_id === targetAccountId) continue;
      candidates.push({
        entryId: entry.id,
        bookingDate: entry.booking_date,
        dayNum,
        accountId: leg.account_id,
        accountName: leg.account_name,
        isLiability: leg.account_type === "liability_credit_card" || leg.account_type === "liability_loan",
        amountMinor: leg.amount_minor,
        recordedTogether: entry.postings.some((posting) => posting.account_id === targetAccountId &&
          posting.currency === targetCurrency && posting.amount_minor === -leg.amount_minor),
        entryKind: entry.entry_kind,
        description: entryDesc,
      });
    }
  }

  return rows.map((row) => {
    if (row.suggestedKind === "fee_or_tax") return null;
    const rowDay = isoDateToDays(row.bookingDate);
    const rowDesc = row.description ?? "";
    const rowIsRetail = isRetailMerchantDescription(rowDesc);
    const rowHasSignal = hasTransferPaymentOrAdvanceSignal(rowDesc, row.suggestedKind);
    const rowIsAdvance = isCashAdvanceDescription(rowDesc) || row.suggestedKind === "transfer";

    const match = candidates.filter((c) => {
      if (c.amountMinor !== -row.amountMinor || Math.abs(c.dayNum - rowDay) > statementWindowDays) {
        return false;
      }
      if (c.recordedTogether) return true;

      // Anti-false-positive guard: NEVER auto-link retail merchant purchases against
      // third-party P2P inflows/outflows or other retail merchant purchases.
      const candIsRetail = isRetailMerchantDescription(c.description);
      if (rowIsRetail || candIsRetail) return false;

      const candHasSignal = hasTransferPaymentOrAdvanceSignal(c.description, c.entryKind);
      if (!rowHasSignal && !candHasSignal) return false;

      // Direction/account-type compatibility:
      // - Liability-to-liability opposite postings are never a normal internal transfer/payment.
      if (targetIsLiability && c.isLiability) return false;

      // - Liability outflow (credit card purchase/advance) vs asset inflow (bank deposit):
      //   only compatible when at least one side is explicitly a cash advance or transfer.
      const candIsAdvance = isCashAdvanceDescription(c.description) || c.entryKind === "transfer";
      if (targetIsLiability && row.amountMinor < 0 && !c.isLiability && !rowIsAdvance && !candIsAdvance) {
        return false;
      }
      if (!targetIsLiability && row.amountMinor > 0 && c.isLiability && !rowIsAdvance && !candIsAdvance) {
        return false;
      }

      return true;
    }).sort((a, b) => Number(b.recordedTogether) - Number(a.recordedTogether) ||
      Math.abs(a.dayNum - rowDay) - Math.abs(b.dayNum - rowDay) ||
      a.entryId.localeCompare(b.entryId) || a.accountId.localeCompare(b.accountId))[0];
    if (!match) return null;
    const isAdvancePair =
      isCashAdvanceDescription(rowDesc) || isCashAdvanceDescription(match.description);
    const suggestedKind: "transfer" | "card_payment" = isAdvancePair
      ? "transfer"
      : targetIsLiability || match.isLiability
        ? "card_payment"
        : "transfer";
    return {
      matchedEntryId: match.entryId,
      matchedBookingDate: match.bookingDate,
      counterpartyAccountId: match.accountId,
      counterpartyAccountName: match.accountName,
      suggestedKind,
      recordedTogether: match.recordedTogether,
    };
  });
}

export interface PreparedImportRow {
  index: number;
  bookingDate: string;
  description: string;
  rawDescription?: string;
  displayName?: string | null;
  matchedRuleId?: string | null;
  amountMinor: number;
  entryKind: ImportEntryKind;
  categorySlug: string;
  dedupFingerprint: string;
  sameDayOrdinal: number;
  counterpartyAccountId: string | null;
  counterpartySuggested?: boolean;
  candidateAccountIds?: string[];
  smartReason?: SmartMatchReason | null;
  restructuringPairIndex?: number | null;
  transferMatch: TransferMatchCandidate | null;
  provisionalMatch?: ProvisionalMatchCandidate | null;
  include: boolean;
}

export interface SmartImportPreparationResult {
  rows: PreparedImportRow[];
  summary: {
    autoLinkedCount: number;
    thirdPartyP2pCount: number;
    restructuringExcludedCount: number;
  };
}

export async function prepareSmartImportRows(params: {
  statement: ParsedStatement;
  targetAccount: Pick<TreasuryAccountSummary, "id" | "name" | "institution" | "account_type" | "currency">;
  vaultAccounts: readonly SmartMatchingVaultAccount[];
  ownerDisplayNames?: readonly (string | null | undefined)[];
  ownerNameTokens?: readonly string[];
  recentLedgerEntries: readonly TreasuryJournalEntry[];
  rules: readonly TreasuryCategorizationRule[];
}): Promise<SmartImportPreparationResult> {
  const { statement, targetAccount, vaultAccounts, ownerDisplayNames, ownerNameTokens, recentLedgerEntries, rules } = params;
  const ordinals = assignSameDayOrdinals(statement.rows);
  const payment = statement.loanPayment;

  const provisionalCandidates = payment
    ? recentLedgerEntries.filter((entry) => {
        const principal = entry.postings.find((leg) => leg.account_id === targetAccount.id && leg.currency === targetAccount.currency);
        const funding = entry.postings.find((leg) => leg.account_id !== targetAccount.id && !leg.is_system &&
          (leg.account_type === "asset_bank" || leg.account_type === "asset_wallet" || leg.account_type === "asset_cash") &&
          leg.currency === targetAccount.currency && leg.amount_minor === -payment.paidMinor);
        const charges = payment.paidMinor - payment.principalMinor;
        const finance = entry.postings.find((leg) => leg.is_system && leg.account_name === "Expense:FinanceCharges" &&
          leg.currency === targetAccount.currency && leg.amount_minor === charges);
        return principal?.amount_minor === payment.principalMinor && funding &&
          (charges === 0 ? entry.postings.length === 2 : finance && entry.postings.length === 3);
      })
    : recentLedgerEntries;

  const provisional = matchProvisionalStatementRows(statement.rows, provisionalCandidates, targetAccount.id, targetAccount.currency);
  const transferRows = payment
    ? statement.rows.map((row) => ({ ...row, amountMinor: payment.paidMinor }))
    : statement.rows;
  const targetIsLiability =
    targetAccount.account_type === "liability_credit_card" || targetAccount.account_type === "liability_loan";
  const transferMatches = detectInternalTransferMatches(
    transferRows,
    recentLedgerEntries,
    targetAccount.id,
    targetAccount.currency,
    targetIsLiability,
  );

  const restructuringPairs = payment ? new Map<number, number>() : detectRestructuringPairs(statement.rows);

  const smartCtx: SmartMatchingContext = {
    sourceAccountId: targetAccount.id,
    sourceAccountType: targetAccount.account_type,
    sourceCurrency: targetAccount.currency,
    sourceInstitution: targetAccount.institution,
    sourceName: targetAccount.name,
    vaultAccounts,
    ownerDisplayNames,
    ownerNameTokens,
  };

  let autoLinkedCount = 0;
  let thirdPartyP2pCount = 0;
  let restructuringExcludedCount = 0;

  const rows: PreparedImportRow[] = await Promise.all(
    statement.rows.map(async (row, index) => {
      const sameDayOrdinal = ordinals[index];
      const dedupFingerprint = await computeDedupFingerprint({
        accountId: targetAccount.id,
        bookingDate: row.bookingDate,
        amountMinor: row.amountMinor,
        description: row.description,
        sameDayOrdinal,
      });
      const provisionalMatch = provisional[index] ?? null;
      const rawTransferMatch = transferMatches[index];
      const transferMatch =
        rawTransferMatch?.matchedEntryId === provisionalMatch?.entryId ? null : rawTransferMatch;
      const pairIndex = restructuringPairs.get(index) ?? null;

      if (payment) {
        const baseKind: ImportEntryKind = row.suggestedKind ?? "transfer";
        const baseSlug = row.suggestedCategorySlug ?? "transfer";
        const suggestedCp = !provisionalMatch && transferMatch && !transferMatch.recordedTogether
          ? transferMatch.counterpartyAccountId
          : null;
        if (suggestedCp) autoLinkedCount++;
        return {
          index,
          bookingDate: row.bookingDate,
          description: row.description,
          rawDescription: row.description,
          displayName: null,
          matchedRuleId: null,
          amountMinor: row.amountMinor,
          entryKind: baseKind,
          categorySlug: baseSlug,
          dedupFingerprint,
          sameDayOrdinal,
          counterpartyAccountId: suggestedCp,
          counterpartySuggested: suggestedCp !== null,
          candidateAccountIds: suggestedCp ? [suggestedCp] : [],
          smartReason: suggestedCp ? "ledger_match" : null,
          restructuringPairIndex: null,
          transferMatch,
          provisionalMatch,
          include: true,
        };
      }

      const smart = provisionalMatch
        ? {
            entryKind: row.suggestedKind ?? (row.amountMinor > 0 ? "income" : "expense"),
            categorySlug: row.suggestedCategorySlug ?? (row.amountMinor > 0 ? "other_income" : "other"),
            counterpartyAccountId: null,
            counterpartySuggested: false,
            candidateAccountIds: [] as string[],
            smartReason: null as SmartMatchReason | null,
            include: true,
            restructuringPairIndex: null as number | null,
          }
        : classifySmartImportRow(row, smartCtx, {
            restructuringPairIndex: pairIndex,
            ledgerMatchCounterpartyId: transferMatch?.counterpartyAccountId ?? null,
            ledgerMatchRecordedTogether: transferMatch?.recordedTogether ?? false,
          });

      if (smart.counterpartySuggested && smart.counterpartyAccountId) autoLinkedCount++;
      if (smart.smartReason === "third_party_p2p") thirdPartyP2pCount++;
      if (smart.smartReason === "restructuring_pair" && !smart.include) restructuringExcludedCount++;

      const ruleSuggestion =
        smart.smartReason === "restructuring_pair" || smart.smartReason === "advance_fee"
          ? { displayName: null, entryKind: smart.entryKind, categorySlug: smart.categorySlug, matchedRuleId: null }
          : applyCategorizationRulesToImportRow(
              {
                description: row.description,
                amountMinor: row.amountMinor,
                entryKind: smart.entryKind,
                categorySlug: smart.categorySlug,
                provisionalMatch,
              },
              rules,
            );

      return {
        index,
        bookingDate: row.bookingDate,
        description: row.description,
        rawDescription: row.description,
        displayName: ruleSuggestion.displayName,
        matchedRuleId: ruleSuggestion.matchedRuleId,
        amountMinor: row.amountMinor,
        entryKind: ruleSuggestion.entryKind,
        categorySlug: ruleSuggestion.categorySlug,
        dedupFingerprint,
        sameDayOrdinal,
        counterpartyAccountId: smart.counterpartyAccountId,
        counterpartySuggested: smart.counterpartySuggested,
        candidateAccountIds: smart.candidateAccountIds,
        smartReason: smart.smartReason,
        restructuringPairIndex: smart.restructuringPairIndex,
        transferMatch,
        provisionalMatch,
        include: smart.include,
      };
    }),
  );

  return {
    rows,
    summary: {
      autoLinkedCount,
      thirdPartyP2pCount,
      restructuringExcludedCount,
    },
  };
}

export function applyCategorizationRulesToImportRow(
  row: {
    description: string;
    amountMinor: number;
    entryKind: ImportEntryKind;
    categorySlug: string;
    provisionalMatch?: ProvisionalMatchCandidate | null;
  },
  rules: readonly TreasuryCategorizationRule[],
): {
  displayName: string | null;
  entryKind: ImportEntryKind;
  categorySlug: string;
  matchedRuleId: string | null;
} {
  if (
    row.provisionalMatch ||
    row.entryKind === "transfer" ||
    row.entryKind === "card_payment" ||
    rules.length === 0
  ) {
    return {
      displayName: null,
      entryKind: row.entryKind,
      categorySlug: row.categorySlug,
      matchedRuleId: null,
    };
  }

  const direction = row.amountMinor > 0 ? "inflow" : "outflow";
  const match = matchCategorizationRule({ description: row.description, direction }, rules);
  if (!match) {
    return {
      displayName: null,
      entryKind: row.entryKind,
      categorySlug: row.categorySlug,
      matchedRuleId: null,
    };
  }

  const nextKind: ImportEntryKind =
    match.categorySlug === "gmf" || match.categorySlug === "finance_charges"
      ? "fee_or_tax"
      : match.targetCategoryAccountType === "income"
        ? "income"
        : "expense";

  return {
    displayName: match.displayName,
    entryKind: nextKind,
    categorySlug: match.categorySlug,
    matchedRuleId: match.rule.id,
  };
}

const EXPENSE_SYSTEM_MAP: Record<string, string> = {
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
};

const INCOME_SYSTEM_MAP: Record<string, string> = {
  salary: "Income:Salary",
  other_income: "Income:Other",
};

interface ImportBatchEntryFields {
  booking_date: string;
  entry_kind: ImportEntryKind;
  description: string;
  raw_description?: string;
  display_name?: string;
  category_slug: string | null;
  source: "xls_import" | "csv_import" | "pdf_import";
  dedup_fingerprint: string;
}

export type ImportBatchEntryPayload = ImportBatchEntryFields & (
  { postings: TreasuryPostingDraft[] } |
  { provisional_entry_id: string; statement_amount_minor: number }
);

export interface ImportBatchRpcPayload {
  account_id: string;
  source_format: StatementSourceFormat;
  filename: string;
  file_sha256: string;
  period_start: string | null;
  period_end: string | null;
  opening_balance_minor: number | null;
  closing_balance_minor: number | null;
  entries: ImportBatchEntryPayload[];
}

export function isBalancedLoanPayment(payment: LoanPaymentBreakdown): boolean {
  const inputs = [payment.principalMinor, payment.currentInterestMinor, payment.lateInterestMinor, payment.otherChargesMinor];
  return Number.isSafeInteger(payment.paidMinor) && inputs.every((amount) => Number.isSafeInteger(amount) && amount >= 0) &&
    inputs.reduce((total, amount) => total + BigInt(amount), 0n) === BigInt(payment.paidMinor);
}

export function buildImportBatchPayload(params: {
  account: Pick<TreasuryAccountSummary, "id" | "currency"> & Partial<Pick<TreasuryAccountSummary, "account_type">>;
  statement: ParsedStatement;
  filename: string;
  fileSha256: string;
  rows: readonly PreparedImportRow[];
}): ImportBatchRpcPayload {
  const source: "xls_import" | "csv_import" | "pdf_import" =
    params.statement.sourceFormat === "pdf"
      ? "pdf_import"
      : params.statement.sourceFormat === "xls"
        ? "xls_import"
        : "csv_import";

  if (hasStatementCurrencyMismatch(params.statement, params.account.currency)) {
    throw new Error("Statement currency does not match the destination account.");
  }
  const { loanPayment, expectedAccountType } = params.statement;
  if (expectedAccountType && params.account.account_type !== expectedAccountType) {
    throw new Error("Statement destination does not match the liability account type.");
  }
  const entries: ImportBatchEntryPayload[] = [];
  for (const row of params.rows) {
    if (!row.include || row.amountMinor === 0) continue;

    const rawDesc = (row.rawDescription ?? row.description).trim().slice(0, 240);
    const cleanDisplay = (row.displayName?.trim() || row.description.trim()).slice(0, 240);
    const fields: ImportBatchEntryFields = {
      booking_date: row.bookingDate,
      entry_kind: row.entryKind,
      description: cleanDisplay,
      ...(row.rawDescription !== undefined || row.displayName
        ? { raw_description: rawDesc, display_name: cleanDisplay }
        : {}),
      category_slug: row.categorySlug || null,
      source,
      dedup_fingerprint: row.dedupFingerprint,
    };
    if (row.provisionalMatch) {
      entries.push({ ...fields, provisional_entry_id: row.provisionalMatch.entryId, statement_amount_minor: row.amountMinor });
      continue;
    }

    const linked = row.entryKind === "transfer" || row.entryKind === "card_payment";
    if (linked && (!row.counterpartyAccountId || row.counterpartyAccountId === params.account.id)) {
      throw new Error("A transfer or card payment requires a counterparty account.");
    }

    let counterLeg: TreasuryPostingDraft;
    let financeLeg: TreasuryPostingDraft | undefined;
    if (loanPayment) {
      if (!row.counterpartyAccountId || row.counterpartyAccountId === params.account.id || row.entryKind !== "transfer" ||
          row.amountMinor !== loanPayment.principalMinor || !isBalancedLoanPayment(loanPayment) || entries.length > 0) {
        throw new Error("Invalid split loan payment.");
      }
      const charges = loanPayment.paidMinor - loanPayment.principalMinor;
      counterLeg = {
        account_id: row.counterpartyAccountId,
        currency: params.account.currency,
        amount_minor: -loanPayment.paidMinor,
      };
      if (charges > 0) {
        financeLeg = { system_account_name: "Expense:FinanceCharges", currency: params.account.currency, amount_minor: charges };
      }
    } else if (linked && row.counterpartyAccountId) {
      counterLeg = {
        account_id: row.counterpartyAccountId,
        currency: params.account.currency,
        amount_minor: -row.amountMinor,
      };
    } else if (row.entryKind === "income") {
      counterLeg = {
        system_account_name: INCOME_SYSTEM_MAP[row.categorySlug] ?? "Income:Other",
        currency: params.account.currency,
        amount_minor: -row.amountMinor,
      };
    } else if (row.entryKind === "fee_or_tax") {
      counterLeg = {
        system_account_name: row.categorySlug === "gmf" ? "Expense:Taxes:GMF" : "Expense:FinanceCharges",
        currency: params.account.currency,
        amount_minor: -row.amountMinor,
      };
    } else {
      counterLeg = {
        system_account_name: EXPENSE_SYSTEM_MAP[row.categorySlug] ?? "Expense:Other",
        currency: params.account.currency,
        amount_minor: -row.amountMinor,
      };
    }

    entries.push({
      ...fields,
      postings: [
        {
          account_id: params.account.id,
          currency: params.account.currency,
          amount_minor: row.amountMinor,
        },
        counterLeg,
        ...(financeLeg ? [financeLeg] : []),
      ],
    });
  }

  return {
    account_id: params.account.id,
    source_format: params.statement.sourceFormat,
    filename: params.filename.trim().slice(0, 240),
    file_sha256: params.fileSha256,
    period_start: params.statement.periodStart,
    period_end: params.statement.periodEnd,
    opening_balance_minor: params.statement.openingBalanceMinor,
    closing_balance_minor: params.statement.closingBalanceMinor,
    entries,
  };
}
