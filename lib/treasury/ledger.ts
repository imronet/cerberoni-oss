// Pure, deterministic double-entry accounting domain module for The Inner Sanctum -> The Treasury.
// Zero runtime relative imports so Node 24 --experimental-strip-types tests can import directly.
//
// Locked sign convention (shared 1:1 with server/treasury/02-vault-and-ledger.sql):
//   Debit  = positive (+amount_minor)
//   Credit = negative (-amount_minor)
//   Assets (asset_*)           : debit-normal  (+ = cash owned)
//   Liabilities (liability_*)  : credit-normal (- = debt owed; + = credit balance / overpayment)
//   Expenses (expense)         : debit-normal  (+ = expense incurred)
//   Income (income)            : credit-normal (- = income earned)
//   Equity (equity)            : credit-normal (- = opening equity)
//   Net worth per currency     = SUM(asset_balances) + SUM(liability_balances)

import type { CardAlias } from "./card-aliases.ts";

export type TreasuryCurrency = "COP" | "USD" | "EUR";

export type RealAccountType =
  | "asset_bank"
  | "asset_wallet"
  | "asset_cash"
  | "liability_credit_card"
  | "liability_loan";

export type SystemAccountType =
  | "income"
  | "expense"
  | "equity"
  | "fx_trading"
  | "asset_receivable"
  | "liability_payable";
export type TreasuryAccountType = RealAccountType | SystemAccountType;

export type TreasuryGmfRegime = "exempt_350_uvt" | "bajo_monto_65_uvt" | "taxed" | "na";

export type TreasuryEntryKind =
  | "expense"
  | "income"
  | "transfer"
  | "card_payment"
  | "fee_or_tax"
  | "fx_conversion"
  | "opening_balance"
  | "reversal";

export type TreasuryEntryStatus = "provisional" | "reconciled" | "voided";
export type TreasuryEntrySource =
  | "manual"
  | "xls_import"
  | "pdf_import"
  | "csv_import"
  | "email_worker"
  | "ios_sentinel";

export interface TreasuryAccountSummary {
  aliases?: CardAlias[];
  id: string;
  name: string;
  institution: string;
  account_type: RealAccountType;
  currency: TreasuryCurrency;
  last4: string | null;
  is_gmf_exempt: boolean;
  gmf_regime: TreasuryGmfRegime;
  credit_limit_minor: number | null;
  cutoff_day: number | null;
  payment_due_day: number | null;
  interest_rate_ea: number | null;
  yield_rate_ea: number | null;
  bre_b_key: string | null;
  is_secondary?: boolean;
  is_archived: boolean;
  created_at: string;
  balance_minor: number;
  reconciled_minor: number;
  provisional_minor: number;
}

export interface TreasurySystemAccount {
  id: string;
  name: string;
  account_type: SystemAccountType;
  currency: TreasuryCurrency;
}

export interface TreasuryCurrencyTotals {
  currency: TreasuryCurrency;
  liquid_cash_minor: number;
  credit_debt_minor: number;
  net_worth_minor: number;
  reconciled_net_worth_minor: number;
  provisional_delta_minor: number;
  monthly_net_expense_minor: number;
}

export interface TreasuryVaultOverview {
  accounts: TreasuryAccountSummary[];
  system_accounts: TreasurySystemAccount[];
  totals_by_currency: TreasuryCurrencyTotals[];
}

export interface TreasuryPostingView {
  id: number;
  account_id: string;
  account_name: string;
  institution: string;
  account_type: TreasuryAccountType;
  is_system: boolean;
  currency: TreasuryCurrency;
  amount_minor: number;
}

export interface TreasuryJournalEntry {
  id: string;
  booking_date: string;
  entry_kind: TreasuryEntryKind;
  status: TreasuryEntryStatus;
  description: string;
  raw_description?: string;
  display_name?: string;
  category_slug: string | null;
  source: TreasuryEntrySource;
  reversal_of_id: string | null;
  is_reversed: boolean;
  created_at: string;
  updated_at?: string | null;
  reclassified_at?: string | null;
  postings: TreasuryPostingView[];
  original_fx_currency?: "USD" | "EUR" | null;
}

export interface TreasuryPostingDraft {
  account_id?: string;
  system_account_name?: string;
  currency: TreasuryCurrency;
  amount_minor: number;
}

export interface TreasuryEntryPayload {
  booking_date: string;
  entry_kind: Exclude<TreasuryEntryKind, "reversal">;
  status: "provisional" | "reconciled";
  description: string;
  category_slug: string | null;
  source: TreasuryEntrySource;
  postings: TreasuryPostingDraft[];
}

export const TREASURY_CURRENCIES: readonly TreasuryCurrency[] = ["COP", "USD", "EUR"] as const;

export const TREASURY_EXPENSE_CATEGORIES = [
  { slug: "food", systemAccount: "Expense:Food" },
  { slug: "transport", systemAccount: "Expense:Transport" },
  { slug: "housing", systemAccount: "Expense:Housing" },
  { slug: "utilities", systemAccount: "Expense:Utilities" },
  { slug: "entertainment", systemAccount: "Expense:Entertainment" },
  { slug: "health", systemAccount: "Expense:Health" },
  { slug: "shopping", systemAccount: "Expense:Shopping" },
  { slug: "subscriptions", systemAccount: "Expense:Subscriptions" },
  { slug: "gmf", systemAccount: "Expense:Taxes:GMF" },
  { slug: "finance_charges", systemAccount: "Expense:FinanceCharges" },
  { slug: "other", systemAccount: "Expense:Other" },
] as const;

export const TREASURY_INCOME_CATEGORIES = [
  { slug: "salary", systemAccount: "Income:Salary" },
  { slug: "other_income", systemAccount: "Income:Other" },
] as const;

export const COLOMBIAN_INSTITUTIONS = [
  "Bancolombia",
  "Banco de Bogota",
  "Nequi",
  "Nu",
  "Lulo Bank",
  "RappiCuenta",
  "RappiCard",
  "Global66",
  "Efectivo",
] as const;

export const ASSET_ACCOUNT_TYPES: ReadonlySet<TreasuryAccountType> = new Set([
  "asset_bank",
  "asset_wallet",
  "asset_cash",
]);

export const LIABILITY_ACCOUNT_TYPES: ReadonlySet<TreasuryAccountType> = new Set([
  "liability_credit_card",
  "liability_loan",
]);

export function isAssetAccount(type: TreasuryAccountType): boolean {
  return ASSET_ACCOUNT_TYPES.has(type);
}

export function isLiabilityAccount(type: TreasuryAccountType): boolean {
  return LIABILITY_ACCOUNT_TYPES.has(type);
}

export function assertSafeMinorAmount(value: number, label = "amount_minor"): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`${label} must be a safe integer in minor units.`);
  }
  return value;
}

export function assertPositiveMinorAmount(value: number, label = "amount_minor"): number {
  assertSafeMinorAmount(value, label);
  if (value <= 0) {
    throw new Error(`${label} must be greater than zero.`);
  }
  return value;
}

// Parse user-entered major currency amount into integer minor units (cents) without binary float drift.
// Accepts formats like "150000", "150.000", "150,000", "150000.50", "150.000,50", "12.5".
export function toMinorUnits(raw: string | number): number {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) throw new Error("Amount must be a finite number.");
    const fixed = raw.toFixed(2);
    return toMinorUnits(fixed);
  }
  const trimmed = raw.trim().replace(/\s+/g, "").replace(/[$€£]/g, "");
  if (!trimmed) throw new Error("Amount is required.");

  let sign = 1;
  let body = trimmed;
  if (body.startsWith("-")) {
    sign = -1;
    body = body.slice(1);
  } else if (body.startsWith("+")) {
    body = body.slice(1);
  }

  if (!/^[0-9.,]+$/.test(body)) {
    throw new Error("Amount contains invalid characters.");
  }

  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");
  let decimalSep: "." | "," | null = null;

  if (lastDot !== -1 && lastComma !== -1) {
    decimalSep = lastDot > lastComma ? "." : ",";
  } else if (lastDot !== -1) {
    const fracLen = body.length - lastDot - 1;
    const dotCount = (body.match(/\./g) ?? []).length;
    if (dotCount === 1 && (fracLen === 1 || fracLen === 2)) {
      decimalSep = ".";
    }
  } else if (lastComma !== -1) {
    const fracLen = body.length - lastComma - 1;
    const commaCount = (body.match(/,/g) ?? []).length;
    if (commaCount === 1 && (fracLen === 1 || fracLen === 2)) {
      decimalSep = ",";
    }
  }

  let wholeStr = body;
  let fracStr = "00";
  if (decimalSep) {
    const splitIdx = body.lastIndexOf(decimalSep);
    wholeStr = body.slice(0, splitIdx).replace(/[.,]/g, "");
    const rawFrac = body.slice(splitIdx + 1).replace(/[.,]/g, "");
    if (rawFrac.length > 2) throw new Error("Amount supports at most 2 decimal places.");
    fracStr = rawFrac.padEnd(2, "0");
  } else {
    if (/[.,]/.test(body) && !/^\d{1,3}([.,]\d{3})+$/.test(body)) {
      throw new Error("Invalid thousands or decimal grouping.");
    }
    wholeStr = body.replace(/[.,]/g, "");
  }

  if (!/^\d+$/.test(wholeStr || "0") || !/^\d{2}$/.test(fracStr)) {
    throw new Error("Invalid numeric format.");
  }

  const whole = Number(wholeStr || "0");
  const frac = Number(fracStr);
  const minor = sign * (whole * 100 + frac);
  if (!Number.isSafeInteger(minor)) {
    throw new Error("Amount exceeds safe integer range.");
  }
  return minor;
}

function groupThousands(digits: string, separator: string): string {
  return digits.replace(/\B(?=(\d{3})+(?!\d))/g, separator);
}

// Split formatted currency into amount (without currency code suffix) + currency code.
// Single source of truth for UI surfaces that style the currency code separately or mask in Privacy Mode.
export function formatMinorCurrencyParts(
  amountMinor: number,
  currency: TreasuryCurrency,
  options?: { signed?: boolean; showCentsForCop?: boolean; hidden?: boolean },
): { amount: string; currency: TreasuryCurrency } {
  assertSafeMinorAmount(amountMinor);
  if (options?.hidden) {
    return {
      amount: currency === "EUR" ? "\u20AC\u2022\u2022\u2022\u2022\u2022\u2022" : "$\u2022\u2022\u2022\u2022\u2022\u2022",
      currency,
    };
  }
  const negative = amountMinor < 0;
  const abs = Math.abs(amountMinor);
  const whole = Math.floor(abs / 100);
  const cents = abs % 100;
  const signPrefix = negative ? "-" : options?.signed && amountMinor > 0 ? "+" : "";

  if (currency === "COP") {
    const grouped = groupThousands(String(whole), ".");
    const amount = cents === 0 && !options?.showCentsForCop
      ? `${signPrefix}$${grouped}`
      : `${signPrefix}$${grouped},${String(cents).padStart(2, "0")}`;
    return { amount, currency };
  }

  const grouped = groupThousands(String(whole), ",");
  const padded = String(cents).padStart(2, "0");
  if (currency === "EUR") {
    return { amount: `${signPrefix}\u20AC${grouped}.${padded}`, currency };
  }
  return { amount: `${signPrefix}$${grouped}.${padded}`, currency };
}

// Deterministic currency formatter (zero ICU locale drift across Node and browsers).
export function formatMinorCurrency(
  amountMinor: number,
  currency: TreasuryCurrency,
  options?: { signed?: boolean; showCentsForCop?: boolean },
): string {
  const parts = formatMinorCurrencyParts(amountMinor, currency, options);
  if (currency === "EUR") {
    return `${parts.amount.replace("\u20AC", "EUR ")}`;
  }
  return `${parts.amount} ${parts.currency}`;
}

// Colombia 4x1000 (0.004) GMF calculation in pure BigInt integer minor units (half-up, zero floats).
export function computeGmfMinor(amountMinor: number): number {
  assertPositiveMinorAmount(amountMinor);
  const gmf = Number((BigInt(amountMinor) * 4n + 500n) / 1000n);
  return assertSafeMinorAmount(gmf, "gmf_minor");
}

export function assertBalancedPostings(
  postings: readonly { currency: TreasuryCurrency; amount_minor: number }[],
): void {
  if (postings.length < 2) {
    throw new Error("JOURNAL_ENTRY_MIN_POSTINGS");
  }
  const sums = new Map<TreasuryCurrency, number>();
  for (const leg of postings) {
    assertSafeMinorAmount(leg.amount_minor);
    if (leg.amount_minor === 0) {
      throw new Error("TREASURY_ZERO_AMOUNT");
    }
    const prev = sums.get(leg.currency) ?? 0;
    const next = prev + leg.amount_minor;
    assertSafeMinorAmount(next);
    sums.set(leg.currency, next);
  }
  for (const [currency, total] of sums.entries()) {
    if (total !== 0) {
      throw new Error(`UNBALANCED_JOURNAL_ENTRY:${currency}:${total}`);
    }
  }
}

function cleanDescription(value: string): string {
  const clean = value.trim().slice(0, 240);
  if (!clean) throw new Error("Description is required.");
  return clean;
}

function cleanBookingDate(value: string): string {
  const clean = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(clean)) {
    throw new Error("Booking date must be YYYY-MM-DD.");
  }
  return clean;
}

export function buildExpenseEntry(input: {
  bookingDate: string;
  description: string;
  accountId: string;
  currency: TreasuryCurrency;
  amountMinor: number;
  expenseSystemAccount: string;
  categorySlug: string;
  status?: "provisional" | "reconciled";
  source?: TreasuryEntrySource;
}): TreasuryEntryPayload {
  const amount = assertPositiveMinorAmount(input.amountMinor);
  const postings: TreasuryPostingDraft[] = [
    { account_id: input.accountId, currency: input.currency, amount_minor: -amount },
    { system_account_name: input.expenseSystemAccount, currency: input.currency, amount_minor: amount },
  ];
  assertBalancedPostings(postings);
  return {
    booking_date: cleanBookingDate(input.bookingDate),
    entry_kind: "expense",
    status: input.status ?? "provisional",
    description: cleanDescription(input.description),
    category_slug: input.categorySlug,
    source: input.source ?? "manual",
    postings,
  };
}

export function buildIncomeEntry(input: {
  bookingDate: string;
  description: string;
  accountId: string;
  currency: TreasuryCurrency;
  amountMinor: number;
  incomeSystemAccount: string;
  categorySlug: string;
  status?: "provisional" | "reconciled";
  source?: TreasuryEntrySource;
}): TreasuryEntryPayload {
  const amount = assertPositiveMinorAmount(input.amountMinor);
  const postings: TreasuryPostingDraft[] = [
    { account_id: input.accountId, currency: input.currency, amount_minor: amount },
    { system_account_name: input.incomeSystemAccount, currency: input.currency, amount_minor: -amount },
  ];
  assertBalancedPostings(postings);
  return {
    booking_date: cleanBookingDate(input.bookingDate),
    entry_kind: "income",
    status: input.status ?? "provisional",
    description: cleanDescription(input.description),
    category_slug: input.categorySlug,
    source: input.source ?? "manual",
    postings,
  };
}

// Transfer between two owned accounts in the same currency.
// Strictly $0 expense impact for the principal transfer; optional 4x1000 GMF leg routes only to Expense:Taxes:GMF.
export function buildTransferEntry(input: {
  bookingDate: string;
  description: string;
  fromAccountId: string;
  toAccountId: string;
  currency: TreasuryCurrency;
  amountMinor: number;
  applyGmf?: boolean;
  status?: "provisional" | "reconciled";
  source?: TreasuryEntrySource;
}): TreasuryEntryPayload {
  if (input.fromAccountId === input.toAccountId) {
    throw new Error("Source and destination accounts must differ.");
  }
  const amount = assertPositiveMinorAmount(input.amountMinor);
  const gmf = input.applyGmf ? computeGmfMinor(amount) : 0;
  const postings: TreasuryPostingDraft[] = [
    { account_id: input.fromAccountId, currency: input.currency, amount_minor: -(amount + gmf) },
    { account_id: input.toAccountId, currency: input.currency, amount_minor: amount },
    ...(gmf > 0
      ? [{ system_account_name: "Expense:Taxes:GMF", currency: input.currency, amount_minor: gmf }]
      : []),
  ];
  assertBalancedPostings(postings);
  return {
    booking_date: cleanBookingDate(input.bookingDate),
    entry_kind: "transfer",
    status: input.status ?? "provisional",
    description: cleanDescription(input.description),
    category_slug: gmf > 0 ? "transfer_gmf" : "transfer",
    source: input.source ?? "manual",
    postings,
  };
}

// Credit card / loan payment: Debit Liability (+amount) reduces debt, Credit Asset (-amount) reduces cash.
// Strictly $0 expense impact (avoids double counting purchases already recorded on the card).
export function buildCardPaymentEntry(input: {
  bookingDate: string;
  description: string;
  fromAssetAccountId: string;
  toLiabilityAccountId: string;
  currency: TreasuryCurrency;
  amountMinor: number;
  applyGmf?: boolean;
  status?: "provisional" | "reconciled";
  source?: TreasuryEntrySource;
}): TreasuryEntryPayload {
  if (input.fromAssetAccountId === input.toLiabilityAccountId) {
    throw new Error("Asset and liability accounts must differ.");
  }
  const amount = assertPositiveMinorAmount(input.amountMinor);
  const gmf = input.applyGmf ? computeGmfMinor(amount) : 0;
  const postings: TreasuryPostingDraft[] = [
    { account_id: input.fromAssetAccountId, currency: input.currency, amount_minor: -(amount + gmf) },
    { account_id: input.toLiabilityAccountId, currency: input.currency, amount_minor: amount },
    ...(gmf > 0
      ? [{ system_account_name: "Expense:Taxes:GMF", currency: input.currency, amount_minor: gmf }]
      : []),
  ];
  assertBalancedPostings(postings);
  return {
    booking_date: cleanBookingDate(input.bookingDate),
    entry_kind: "card_payment",
    status: input.status ?? "provisional",
    description: cleanDescription(input.description),
    category_slug: "card_payment",
    source: input.source ?? "manual",
    postings,
  };
}

// Opening balance entry honoring strict Debit(+) / Credit(-) polarity:
//   - Asset account with starting cash A > 0: Debit Asset (+A), Credit Equity:OpeningBalances (-A).
//   - Liability account with starting debt D > 0: Credit Liability (-D), Debit Equity:OpeningBalances (+D).
export function buildOpeningBalanceEntry(input: {
  bookingDate: string;
  accountId: string;
  accountName: string;
  accountType: RealAccountType;
  currency: TreasuryCurrency;
  startingAmountMinor: number;
}): TreasuryEntryPayload {
  const amount = assertPositiveMinorAmount(input.startingAmountMinor);
  const signedAccountMinor = isLiabilityAccount(input.accountType) ? -amount : amount;
  const postings: TreasuryPostingDraft[] = [
    { account_id: input.accountId, currency: input.currency, amount_minor: signedAccountMinor },
    { system_account_name: "Equity:OpeningBalances", currency: input.currency, amount_minor: -signedAccountMinor },
  ];
  assertBalancedPostings(postings);
  return {
    booking_date: cleanBookingDate(input.bookingDate),
    entry_kind: "opening_balance",
    status: "reconciled",
    description: cleanDescription(`Saldo inicial: ${input.accountName}`),
    category_slug: "opening_balance",
    source: "manual",
    postings,
  };
}

// Multi-currency FX conversion balanced independently per currency via FX:Trading legs.
export function buildFxConversionEntry(input: {
  bookingDate: string;
  description: string;
  fromAccountId: string;
  fromCurrency: TreasuryCurrency;
  fromAmountMinor: number;
  toAccountId: string;
  toCurrency: TreasuryCurrency;
  toAmountMinor: number;
  status?: "provisional" | "reconciled";
  source?: TreasuryEntrySource;
}): TreasuryEntryPayload {
  if (input.fromCurrency === input.toCurrency) {
    throw new Error("FX conversion requires two different currencies.");
  }
  const fromAmt = assertPositiveMinorAmount(input.fromAmountMinor, "fromAmountMinor");
  const toAmt = assertPositiveMinorAmount(input.toAmountMinor, "toAmountMinor");
  const postings: TreasuryPostingDraft[] = [
    { account_id: input.fromAccountId, currency: input.fromCurrency, amount_minor: -fromAmt },
    { system_account_name: "FX:Trading", currency: input.fromCurrency, amount_minor: fromAmt },
    { system_account_name: "FX:Trading", currency: input.toCurrency, amount_minor: -toAmt },
    { account_id: input.toAccountId, currency: input.toCurrency, amount_minor: toAmt },
  ];
  assertBalancedPostings(postings);
  return {
    booking_date: cleanBookingDate(input.bookingDate),
    entry_kind: "fx_conversion",
    status: input.status ?? "provisional",
    description: cleanDescription(input.description),
    category_slug: "fx_conversion",
    source: input.source ?? "manual",
    postings,
  };
}

export function buildReversalPostings<T extends { currency: TreasuryCurrency; amount_minor: number }>(
  originalPostings: readonly T[],
): T[] {
  assertBalancedPostings(originalPostings);
  const reversed = originalPostings.map((leg) => ({
    ...leg,
    amount_minor: assertSafeMinorAmount(-leg.amount_minor),
  }));
  assertBalancedPostings(reversed);
  return reversed;
}

export function creditCardUtilization(
  balanceMinor: number,
  creditLimitMinor: number | null,
): { debtMinor: number; limitMinor: number; ratio: number } | null {
  assertSafeMinorAmount(balanceMinor);
  if (creditLimitMinor === null || !Number.isSafeInteger(creditLimitMinor) || creditLimitMinor <= 0) {
    return null;
  }
  const debtMinor = Math.max(0, -balanceMinor);
  const ratio = Math.min(1, debtMinor / creditLimitMinor);
  return { debtMinor, limitMinor: creditLimitMinor, ratio };
}

export function summarizeVaultByCurrency(
  accounts: readonly {
    account_type: TreasuryAccountType;
    currency: TreasuryCurrency;
    balance_minor: number;
    is_archived?: boolean;
  }[],
): Array<{
  currency: TreasuryCurrency;
  liquidCashMinor: number;
  creditDebtMinor: number;
  netWorthMinor: number;
}> {
  const byCurrency = new Map<TreasuryCurrency, { liquid: number; debt: number; net: number }>();
  for (const account of accounts) {
    if (account.is_archived) continue;
    assertSafeMinorAmount(account.balance_minor);
    const isAsset = isAssetAccount(account.account_type);
    const isLiability = isLiabilityAccount(account.account_type);
    if (!isAsset && !isLiability) continue;

    const bucket = byCurrency.get(account.currency) ?? { liquid: 0, debt: 0, net: 0 };
    if (isAsset) bucket.liquid += account.balance_minor;
    if (isLiability) bucket.debt += Math.max(0, -account.balance_minor);
    bucket.net += account.balance_minor;
    assertSafeMinorAmount(bucket.liquid);
    assertSafeMinorAmount(bucket.debt);
    assertSafeMinorAmount(bucket.net);
    byCurrency.set(account.currency, bucket);
  }
  return TREASURY_CURRENCIES
    .filter((currency) => byCurrency.has(currency))
    .map((currency) => {
      const bucket = byCurrency.get(currency)!;
      return {
        currency,
        liquidCashMinor: bucket.liquid,
        creditDebtMinor: bucket.debt,
        netWorthMinor: bucket.net,
      };
    });
}

// Net expenses strictly sum postings hitting `expense` accounts (excluding voided entries).
// Transfers (Asset <-> Asset) and Card Payments (Liability <-> Asset) contribute $0 automatically.
export function computeNetExpensesMinor(
  entries: readonly {
    status: TreasuryEntryStatus;
    postings: readonly {
      account_type: TreasuryAccountType;
      currency: TreasuryCurrency;
      amount_minor: number;
    }[];
  }[],
  currency: TreasuryCurrency,
): number {
  let total = 0;
  for (const entry of entries) {
    if (entry.status === "voided") continue;
    for (const posting of entry.postings) {
      if (posting.currency === currency && posting.account_type === "expense") {
        assertSafeMinorAmount(posting.amount_minor);
        total += posting.amount_minor;
        assertSafeMinorAmount(total);
      }
    }
  }
  return total;
}

// Extract the human-readable headline signed amount for a journal entry row in The Ledger.
export function ledgerHeadlineAmount(entry: TreasuryJournalEntry): {
  amountMinor: number;
  currency: TreasuryCurrency;
  secondary?: { amountMinor: number; currency: TreasuryCurrency };
} | null {
  if (!entry.postings.length) return null;
  const realPostings = entry.postings.filter((p) => !p.is_system);

  if (entry.entry_kind === "fx_conversion" && realPostings.length >= 2) {
    const outgoing = realPostings.find((p) => p.amount_minor < 0) ?? realPostings[0];
    const incoming = realPostings.find((p) => p.amount_minor > 0 && p.currency !== outgoing.currency) ?? realPostings[1];
    return {
      amountMinor: incoming.amount_minor,
      currency: incoming.currency,
      secondary: { amountMinor: outgoing.amount_minor, currency: outgoing.currency },
    };
  }

  if (entry.entry_kind === "transfer" || entry.entry_kind === "card_payment") {
    const incoming = realPostings.find((p) => p.amount_minor > 0) ?? realPostings[0] ?? entry.postings[0];
    return { amountMinor: incoming.amount_minor, currency: incoming.currency };
  }

  const primary = realPostings[0] ?? entry.postings[0];
  return { amountMinor: primary.amount_minor, currency: primary.currency };
}

export type UtilizationTier = "normal" | "warning" | "critical";

export function utilizationTier(ratio: number): UtilizationTier {
  if (!Number.isFinite(ratio) || ratio < 0.8) return "normal";
  if (ratio < 1) return "warning";
  return "critical";
}

export interface UtilizationDisplay {
  pct: number;
  fillWidthPercent: number;
  tier: UtilizationTier | "masked";
  label: string;
}

// Reusable privacy-safe utilization formatter (shared across Treasury liabilities and future sinking-fund bars).
export function formatUtilizationDisplay(
  util: { debtMinor: number; limitMinor: number; ratio: number },
  currency: TreasuryCurrency,
  hidden: boolean,
): UtilizationDisplay {
  if (hidden) {
    const maskedLimit = formatMinorCurrencyParts(util.limitMinor, currency, { hidden: true }).amount;
    return {
      pct: 0,
      fillWidthPercent: 0,
      tier: "masked",
      label: `\u2022\u2022% \u00B7 ${maskedLimit}`,
    };
  }
  const pct = Math.round(util.ratio * 100);
  return {
    pct,
    fillWidthPercent: Math.min(100, Math.max(0, pct)),
    tier: utilizationTier(util.ratio),
    label: `${pct}% \u00B7 ${formatMinorCurrency(util.limitMinor, currency)}`,
  };
}

export type VaultTabFilter = "active" | "assets" | "liabilities" | "archived";

export interface VaultBandSubtotal {
  currency: TreasuryCurrency;
  amountMinor: number;
}

export interface VaultGroupedAccounts {
  primaryAssets: TreasuryAccountSummary[];
  primaryLiabilities: TreasuryAccountSummary[];
  secondaryAccounts: TreasuryAccountSummary[];
  archivedAccounts: TreasuryAccountSummary[];
  autoExpandSecondary: boolean;
}

export function summarizeBandByCurrency(
  accounts: readonly TreasuryAccountSummary[],
  mode: "asset" | "liability" | "mixed",
): VaultBandSubtotal[] {
  const sums = new Map<TreasuryCurrency, number>();
  for (const account of accounts) {
    const delta = mode === "liability"
      ? Math.max(0, -account.balance_minor)
      : account.balance_minor;
    const prev = sums.get(account.currency) ?? 0;
    const next = prev + delta;
    assertSafeMinorAmount(next);
    sums.set(account.currency, next);
  }
  return TREASURY_CURRENCIES
    .filter((currency) => sums.has(currency))
    .map((currency) => ({ currency, amountMinor: sums.get(currency)! }));
}

export function groupVaultAccounts(
  accounts: readonly TreasuryAccountSummary[],
  options: { tab: VaultTabFilter; query?: string },
): VaultGroupedAccounts {
  if (options.tab === "archived") {
    return {
      primaryAssets: [],
      primaryLiabilities: [],
      secondaryAccounts: [],
      archivedAccounts: [...accounts],
      autoExpandSecondary: false,
    };
  }

  const primaryAssets: TreasuryAccountSummary[] = [];
  const primaryLiabilities: TreasuryAccountSummary[] = [];
  const secondaryAccounts: TreasuryAccountSummary[] = [];

  for (const account of accounts) {
    if (Boolean(account.is_secondary)) {
      secondaryAccounts.push(account);
    } else if (isAssetAccount(account.account_type)) {
      primaryAssets.push(account);
    } else if (isLiabilityAccount(account.account_type)) {
      primaryLiabilities.push(account);
    }
  }

  return {
    primaryAssets,
    primaryLiabilities,
    secondaryAccounts,
    archivedAccounts: [],
    autoExpandSecondary: Boolean(options.query?.trim()) && secondaryAccounts.length > 0,
  };
}

export function hasNonZeroTelemetry(row: TreasuryCurrencyTotals): boolean {
  return (
    row.liquid_cash_minor !== 0
    || row.credit_debt_minor !== 0
    || row.net_worth_minor !== 0
    || row.monthly_net_expense_minor !== 0
  );
}

export function selectTelemetryCurrency(
  totals: readonly TreasuryCurrencyTotals[],
  currencyFilter: "all" | TreasuryCurrency,
): {
  active: TreasuryCurrencyTotals | null;
  otherNonZero: TreasuryCurrencyTotals[];
} {
  if (!totals.length) return { active: null, otherNonZero: [] };

  const active = currencyFilter !== "all"
    ? (totals.find((row) => row.currency === currencyFilter) ?? null)
    : (totals.find((row) => row.currency === "COP")
      ?? totals.find(hasNonZeroTelemetry)
      ?? totals[0]
      ?? null);

  if (!active) return { active: null, otherNonZero: [] };

  const otherNonZero = currencyFilter === "all"
    ? totals.filter((row) => row.currency !== active.currency && hasNonZeroTelemetry(row))
    : [];

  return { active, otherNonZero };
}

export function maskMonetaryValue(formatted: string, hidden: boolean): string {
  if (!hidden) return formatted;
  if (formatted.includes("\u20AC")) return "\u20AC\u2022\u2022\u2022\u2022\u2022\u2022";
  if (formatted.includes("$")) return "$\u2022\u2022\u2022\u2022\u2022\u2022";
  return "\u2022\u2022\u2022\u2022";
}
