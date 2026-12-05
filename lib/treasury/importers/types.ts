// Shared statement input, preview, and posting types.

import type { TreasuryCurrency } from "../ledger";

export type StatementSourceFormat = "xls" | "csv" | "pdf";

export type ImportEntryKind = "expense" | "income" | "transfer" | "card_payment" | "fee_or_tax";

export interface PdfTextItem {
  str: string;
  x: number;
  y: number;
  width?: number;
  page: number;
}

export interface PdfLine {
  page: number;
  y: number;
  items: PdfTextItem[];
  text: string;
}

export interface StatementColumnMapping {
  dateCol: number;
  descriptionCol: number;
  amountCol?: number;
  debitCol?: number;
  creditCol?: number;
  balanceCol?: number;
  invertSign?: boolean;
}

export interface CsvColumnMapping extends StatementColumnMapping {
  delimiter?: string;
  hasHeader?: boolean;
}

export interface PdfTable {
  headers: string[];
  cells: string[][];
  suggestedMapping: StatementColumnMapping;
  period: StatementPeriod | null;
}

export interface ParsedStatementRow {
  bookingDate: string;
  description: string;
  /** Signed ledger delta on the target account (Debit +, Credit -). */
  amountMinor: number;
  rawBalanceMinor?: number | null;
  suggestedKind?: ImportEntryKind;
  suggestedCategorySlug?: string;
  isSubRow?: boolean;
}

export type ImportLiabilityAccountType = "liability_credit_card" | "liability_loan";

export interface LoanPaymentBreakdown {
  paidMinor: number;
  principalMinor: number;
  currentInterestMinor: number;
  lateInterestMinor: number;
  otherChargesMinor: number;
  charges: { description: string; amountMinor: number }[];
}

export interface ParsedStatement {
  adapterId: string;
  adapterLabel: string;
  sourceFormat: StatementSourceFormat;
  /** Currency explicitly identified in the statement. */
  currency?: TreasuryCurrency;
  /** Non-sensitive last-4 / stable account identifier for grouping statements of the same account. */
  accountHint?: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  /** Signed ledger balance at period start (Assets +, Liabilities -). */
  openingBalanceMinor: number | null;
  /** Signed ledger balance at period end (Assets +, Liabilities -). */
  closingBalanceMinor: number | null;
  closingLabel?: string;
  expectedAccountType?: ImportLiabilityAccountType;
  paymentDueDate?: string | null;
  loanPayment?: LoanPaymentBreakdown;
  noActivityReported?: boolean;
  pdfTable?: PdfTable;
  rows: ParsedStatementRow[];
  warnings: string[];
}

export interface StatementInput {
  filename: string;
  format: StatementSourceFormat;
  currency: TreasuryCurrency;
  text?: string;
  spreadsheetRows?: readonly string[][];
  pdfItems?: readonly PdfTextItem[];
  csvMapping?: CsvColumnMapping;
}

export interface TreasurySourceAdapter {
  id: string;
  label: string;
  formats: readonly StatementSourceFormat[];
  detect(input: StatementInput): boolean;
  parse(input: StatementInput): ParsedStatement;
  filterFallbackPdfItems?(items: readonly PdfTextItem[]): readonly PdfTextItem[];
}

export interface StatementImportBatchSummary {
  id: string;
  account_id: string;
  account_name: string;
  institution: string;
  currency: TreasuryCurrency;
  source_format: StatementSourceFormat;
  filename: string;
  file_sha256: string;
  period_start: string | null;
  period_end: string | null;
  opening_balance_minor: number | null;
  closing_balance_minor: number | null;
  tx_count: number;
  status: "committed" | "reverted";
  created_at: string;
}

export interface StatementPeriod {
  start: string;
  end: string;
}
