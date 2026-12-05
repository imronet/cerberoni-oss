// Pure local statement audit engine and Markdown/JSON report renderer.
// Consumes ParsedStatement + MathGateResult from CERBERONI's real importers without modifying them.

import { normalizeDescriptionForAudit, redactAuditText, stripDiacritics } from "./audit-redactor.ts";
import { groupPdfItemsByLine } from "./importers/pdf-reader.ts";
import {
  hasTransferPaymentOrAdvanceSignal,
  isAdvanceFeeDescription,
  isCashAdvanceDescription,
  isRetailMerchantDescription,
} from "./importers/smart-matching.ts";
import { formatMinorCurrency, type TreasuryCurrency } from "./ledger.ts";
import type { MathGateResult } from "./reconcile.ts";
import type { ParsedStatement, PdfTextItem, StatementSourceFormat } from "./importers/types.ts";

export type AuditFileStatus =
  | "passed_math_gate"
  | "failed_math_gate"
  | "math_unverified"
  | "encrypted_unopened"
  | "parse_error";

export interface AuditedFileInput {
  fileId: string;
  folderTag?: string;
  relativeDepth: number;
  sourceFormat: StatementSourceFormat;
  status: AuditFileStatus;
  statement: ParsedStatement | null;
  mathGate: MathGateResult | null;
  accountHint?: string | null;
  errorMessage?: string | null;
}

export interface AuditedFileSummary {
  fileId: string;
  folderTag: string;
  relativeDepth: number;
  sourceFormat: StatementSourceFormat;
  adapterId: string;
  adapterLabel: string;
  accountSlot: string;
  status: AuditFileStatus;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  rowCount: number;
  openingBalanceMinor: number | null;
  closingBalanceMinor: number | null;
  sumDeltaMinor: number | null;
  discrepancyMinor: number | null;
  warnings: string[];
  errorMessage: string | null;
}

export interface AdapterHealthSummary {
  adapterId: string;
  adapterLabel: string;
  totalFiles: number;
  passedMathGate: number;
  failedMathGate: number;
  mathUnverified: number;
  encryptedUnopened: number;
  parseError: number;
  totalRows: number;
  currencies: string[];
  periodStart: string | null;
  periodEnd: string | null;
}

export interface TransferMatchRowRef {
  fileId: string;
  accountSlot: string;
  bookingDate: string;
  amountMinor: number;
  normDesc: string;
}

export interface TransferMatchPair {
  classification: "unambiguous_1to1" | "ambiguous_multi_match";
  currency: string;
  amountMinor: number;
  dayLag: number;
  outflow: TransferMatchRowRef;
  inflow: TransferMatchRowRef;
}

export interface TransferPatternAggregate {
  sourceAccountSlot: string;
  targetAccountSlot: string;
  sourceNormDesc: string;
  targetNormDesc: string;
  currency: string;
  classification: "unambiguous_1to1" | "ambiguous_multi_match";
  count: number;
  avgDayLag: number;
}

export interface UnmatchedTransferLikeRow {
  accountSlot: string;
  direction: "inflow" | "outflow";
  normDesc: string;
  currency: string;
  count: number;
}

export type ComplexRadarBucket =
  | "cash_advance"
  | "refinancing_restructuring"
  | "installments"
  | "interest_fees_insurance_tax"
  | "fx_conversion";

export interface ComplexRadarEntry {
  bucket: ComplexRadarBucket;
  accountSlot: string;
  adapterId: string;
  count: number;
  inflowCount: number;
  outflowCount: number;
  samples: Array<{ normDesc: string; count: number }>;
}

export interface TopDescriptionEntry {
  rank: number;
  accountSlot: string;
  adapterId: string;
  direction: "inflow" | "outflow";
  normDesc: string;
  count: number;
  sharePct: number;
}

export interface PeriodOverlapIssue {
  prevFileId: string;
  currFileId: string;
  prevPeriod: string;
  currPeriod: string;
  overlapDays: number;
}

export interface PeriodGapIssue {
  prevFileId: string;
  currFileId: string;
  prevPeriodEnd: string;
  currPeriodStart: string;
  gapDays: number;
}

export interface BalanceContinuityIssue {
  kind: "balance_break" | "opening_unavailable";
  prevFileId: string;
  currFileId: string;
  prevClosingMinor: number | null;
  currOpeningMinor: number | null;
  deltaMinor: number | null;
}

export interface AccountSlotContinuityReport {
  accountSlot: string;
  adapterId: string;
  currency: string;
  statementCount: number;
  earliestStart: string | null;
  latestEnd: string | null;
  overlaps: PeriodOverlapIssue[];
  missingMonths: string[];
  periodGaps: PeriodGapIssue[];
  balanceIssues: BalanceContinuityIssue[];
  clean: boolean;
}

export interface LocalAuditReport {
  generatedAtIso: string;
  totals: {
    totalFiles: number;
    passedMathGate: number;
    failedMathGate: number;
    mathUnverified: number;
    encryptedUnopened: number;
    parseError: number;
    totalRows: number;
  };
  adapterHealth: AdapterHealthSummary[];
  nonPassingFiles: AuditedFileSummary[];
  files: AuditedFileSummary[];
  transferMap: {
    totalPairs: number;
    unambiguousPairs: number;
    ambiguousPairs: number;
    patterns: TransferPatternAggregate[];
    unmatchedTransferLike: UnmatchedTransferLikeRow[];
  };
  complexRadar: ComplexRadarEntry[];
  topDescriptions: TopDescriptionEntry[];
  periodContinuity: AccountSlotContinuityReport[];
}

interface NormalizedAuditRow {
  rowId: string;
  fileId: string;
  accountSlot: string;
  adapterId: string;
  currency: string;
  bookingDate: string;
  amountMinor: number;
  normDesc: string;
}

const ADAPTER_BASE_SLOT: Record<string, string> = {
  "bancolombia-xls": "Bancolombia-Ahorros",
  "bancolombia-pdf": "Bancolombia-Ahorros",
  "bogota-pdf": "BdB-Ahorros",
  "bogota-card-pdf": "BdB-TC",
  "bogota-loan-pdf": "BdB-Credito",
  "guama-card-pdf": "GuamaCard",
  "rappi-card-pdf": "RappiCard",
  "rappicuenta-pdf": "RappiCuenta",
  "global66-pdf": "Global66",
  "dale-pdf": "Dale",
  "lulo-pdf": "Lulo",
  "nequi-pdf": "Nequi",
  "nu-pdf": "Nu-Cuenta",
  "generic-csv": "Generic-CSV",
  "generic-xlsx": "Generic-XLSX",
  unknown: "Unknown",
};

const TRANSFER_LIKE_RE =
  /\b(?:transf(?:erencia)?|pse|bre[\s-]?b|transfiya|pago\s+tarjeta|abono\s+tc|nequi|daviplata|lulo|nu|bancolombia|global66)\b/i;

const COMPLEX_BUCKET_RULES: ReadonlyArray<{ bucket: ComplexRadarBucket; pattern: RegExp }> = [
  { bucket: "cash_advance", pattern: /\bavance/i },
  {
    bucket: "refinancing_restructuring",
    pattern: /refinanc|redifer|reestruct|compra\s+de\s+cartera|novacion/i,
  },
  {
    bucket: "interest_fees_insurance_tax",
    pattern: /interes|seguro|cuota\s+de\s+manejo|manejo|comision|gmf|4\s*x\s*1[.,]?000|\biva\b/i,
  },
  {
    bucket: "installments",
    pattern: /cuota|diferido|\bplan\s/i,
  },
  {
    bucket: "fx_conversion",
    pattern: /\b(?:usd|eur|trm|divisa|fx)\b|tasa\s+de\s+cambio|moneda\s+extranjera/i,
  },
];

function deriveBaseAccountSlot(statement: ParsedStatement | null, currency: string): string {
  if (!statement) return "Unknown";
  const adapterId = statement.adapterId || "unknown";
  let base = ADAPTER_BASE_SLOT[adapterId] ?? adapterId;

  if (adapterId === "nu-pdf" && statement.expectedAccountType === "liability_credit_card") {
    base = "Nu-TC";
  } else if (
    adapterId === "bancolombia-pdf" &&
    statement.expectedAccountType === "liability_credit_card"
  ) {
    base = "Bancolombia-TC";
  } else if (
    statement.expectedAccountType === "liability_credit_card" &&
    !base.endsWith("-TC") &&
    base !== "GuamaCard" &&
    base !== "RappiCard"
  ) {
    base = `${base}-TC`;
  } else if (
    statement.expectedAccountType === "liability_loan" &&
    !base.endsWith("-Credito")
  ) {
    base = `${base}-Credito`;
  }

  return currency && currency !== "COP" ? `${base}-${currency}` : base;
}

function assignAccountSlots(records: readonly AuditedFileInput[]): string[] {
  const slotCounters = new Map<string, Map<string, number>>();
  return records.map((rec) => {
    if (!rec.statement || rec.status === "encrypted_unopened" || rec.status === "parse_error") {
      return "Unparsed";
    }
    const currency = rec.statement.currency ?? "COP";
    const base = deriveBaseAccountSlot(rec.statement, currency);
    const folderTag = rec.folderTag?.trim() || "dir_01";
    const hintKey = rec.accountHint?.trim()
      ? `hint:${rec.accountHint.trim()}`
      : `folder:${rec.statement.adapterId}|${currency}|${folderTag}`;
    let hints = slotCounters.get(base);
    if (!hints) {
      hints = new Map<string, number>();
      slotCounters.set(base, hints);
    }
    let idx = hints.get(hintKey);
    if (idx === undefined) {
      idx = hints.size + 1;
      hints.set(hintKey, idx);
    }
    return `${base}#${idx}`;
  });
}

function parseIsoDayMs(isoDate: string): number {
  const [y, m, d] = isoDate.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function dayDiff(fromIso: string, toIso: string): number {
  return Math.round((parseIsoDayMs(toIso) - parseIsoDayMs(fromIso)) / 86_400_000);
}

function effectivePeriod(statement: ParsedStatement): { start: string | null; end: string | null } {
  let start = statement.periodStart;
  let end = statement.periodEnd;
  if ((!start || !end) && statement.rows.length > 0) {
    const dates = statement.rows.map((r) => r.bookingDate).sort();
    start ??= dates[0] ?? null;
    end ??= dates[dates.length - 1] ?? null;
  }
  return { start, end };
}

function enumerateCoveredMonths(startIso: string, endIso: string): string[] {
  const months: string[] = [];
  let y = Number(startIso.slice(0, 4));
  let m = Number(startIso.slice(5, 7));
  const endY = Number(endIso.slice(0, 4));
  const endM = Number(endIso.slice(5, 7));
  while (y < endY || (y === endY && m <= endM)) {
    months.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
  }
  return months;
}

export function matchCrossAccountTransfers(
  rows: readonly NormalizedAuditRow[],
  maxDayLag = 4,
): {
  pairs: TransferMatchPair[];
  matchedRowIds: Set<string>;
} {
  const outflows = rows.filter((r) => r.amountMinor < 0);
  const inflowsByCurrencyAmount = new Map<string, NormalizedAuditRow[]>();

  for (const row of rows) {
    if (row.amountMinor <= 0) continue;
    const key = `${row.currency}|${row.amountMinor}`;
    const list = inflowsByCurrencyAmount.get(key) ?? [];
    list.push(row);
    inflowsByCurrencyAmount.set(key, list);
  }

  const candidatePairs: Array<{ outflow: NormalizedAuditRow; inflow: NormalizedAuditRow; lag: number }> = [];
  const outflowMatchCounts = new Map<string, number>();
  const inflowMatchCounts = new Map<string, number>();

  for (const out of outflows) {
    const targetAmount = -out.amountMinor;
    const key = `${out.currency}|${targetAmount}`;
    const candidates = inflowsByCurrencyAmount.get(key);
    if (!candidates) continue;

    for (const inf of candidates) {
      if (inf.accountSlot === out.accountSlot) continue;
      const lag = dayDiff(out.bookingDate, inf.bookingDate);
      if (Math.abs(lag) > maxDayLag) continue;

      candidatePairs.push({ outflow: out, inflow: inf, lag });
      outflowMatchCounts.set(out.rowId, (outflowMatchCounts.get(out.rowId) ?? 0) + 1);
      inflowMatchCounts.set(inf.rowId, (inflowMatchCounts.get(inf.rowId) ?? 0) + 1);
    }
  }

  const matchedRowIds = new Set<string>();
  const pairs: TransferMatchPair[] = candidatePairs.map(({ outflow, inflow, lag }) => {
    matchedRowIds.add(outflow.rowId);
    matchedRowIds.add(inflow.rowId);
    const is1to1 =
      (outflowMatchCounts.get(outflow.rowId) ?? 0) === 1 &&
      (inflowMatchCounts.get(inflow.rowId) ?? 0) === 1;
    return {
      classification: is1to1 ? "unambiguous_1to1" : "ambiguous_multi_match",
      currency: outflow.currency,
      amountMinor: inflow.amountMinor,
      dayLag: lag,
      outflow: {
        fileId: outflow.fileId,
        accountSlot: outflow.accountSlot,
        bookingDate: outflow.bookingDate,
        amountMinor: outflow.amountMinor,
        normDesc: outflow.normDesc,
      },
      inflow: {
        fileId: inflow.fileId,
        accountSlot: inflow.accountSlot,
        bookingDate: inflow.bookingDate,
        amountMinor: inflow.amountMinor,
        normDesc: inflow.normDesc,
      },
    };
  });

  return { pairs, matchedRowIds };
}

export function classifyComplexRadarBucket(normDesc: string): ComplexRadarBucket | null {
  for (const rule of COMPLEX_BUCKET_RULES) {
    if (rule.pattern.test(normDesc)) return rule.bucket;
  }
  return null;
}

export function analyzePeriodContinuity(
  files: readonly AuditedFileSummary[],
): AccountSlotContinuityReport[] {
  const bySlot = new Map<string, AuditedFileSummary[]>();
  for (const file of files) {
    if (file.status === "encrypted_unopened" || file.status === "parse_error") continue;
    if (file.accountSlot === "Unparsed") continue;
    const list = bySlot.get(file.accountSlot) ?? [];
    list.push(file);
    bySlot.set(file.accountSlot, list);
  }

  const reports: AccountSlotContinuityReport[] = [];

  for (const [accountSlot, slotFiles] of [...bySlot.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const dated = slotFiles
      .filter((f) => f.periodStart !== null && f.periodEnd !== null)
      .sort(
        (a, b) =>
          a.periodStart!.localeCompare(b.periodStart!) ||
          a.periodEnd!.localeCompare(b.periodEnd!) ||
          a.fileId.localeCompare(b.fileId),
      );

    const overlaps: PeriodOverlapIssue[] = [];
    const periodGaps: PeriodGapIssue[] = [];
    const balanceIssues: BalanceContinuityIssue[] = [];
    const coveredMonths = new Set<string>();

    for (const f of dated) {
      for (const m of enumerateCoveredMonths(f.periodStart!, f.periodEnd!)) {
        coveredMonths.add(m);
      }
    }

    const earliestStart = dated[0]?.periodStart ?? null;
    const latestEnd = dated.reduce<string | null>(
      (max, f) => (!max || f.periodEnd! > max ? f.periodEnd! : max),
      null,
    );

    const missingMonths: string[] = [];
    if (earliestStart && latestEnd) {
      for (const m of enumerateCoveredMonths(earliestStart, latestEnd)) {
        if (!coveredMonths.has(m)) missingMonths.push(m);
      }
    }

    for (let i = 1; i < dated.length; i++) {
      const prev = dated[i - 1];
      const curr = dated[i];

      if (curr.periodStart! <= prev.periodEnd!) {
        const overlapEnd = curr.periodEnd! < prev.periodEnd! ? curr.periodEnd! : prev.periodEnd!;
        const overlapDays = Math.max(1, dayDiff(curr.periodStart!, overlapEnd) + 1);
        overlaps.push({
          prevFileId: prev.fileId,
          currFileId: curr.fileId,
          prevPeriod: `${prev.periodStart}..${prev.periodEnd}`,
          currPeriod: `${curr.periodStart}..${curr.periodEnd}`,
          overlapDays,
        });
        continue;
      }

      const gapDays = dayDiff(prev.periodEnd!, curr.periodStart!) - 1;
      if (gapDays > 5) {
        periodGaps.push({
          prevFileId: prev.fileId,
          currFileId: curr.fileId,
          prevPeriodEnd: prev.periodEnd!,
          currPeriodStart: curr.periodStart!,
          gapDays,
        });
      }

      if (curr.openingBalanceMinor === null || prev.closingBalanceMinor === null) {
        balanceIssues.push({
          kind: "opening_unavailable",
          prevFileId: prev.fileId,
          currFileId: curr.fileId,
          prevClosingMinor: prev.closingBalanceMinor,
          currOpeningMinor: curr.openingBalanceMinor,
          deltaMinor: null,
        });
      } else if (prev.closingBalanceMinor !== curr.openingBalanceMinor) {
        balanceIssues.push({
          kind: "balance_break",
          prevFileId: prev.fileId,
          currFileId: curr.fileId,
          prevClosingMinor: prev.closingBalanceMinor,
          currOpeningMinor: curr.openingBalanceMinor,
          deltaMinor: curr.openingBalanceMinor - prev.closingBalanceMinor,
        });
      }
    }

    const hasRealBreak = balanceIssues.some((b) => b.kind === "balance_break");
    reports.push({
      accountSlot,
      adapterId: slotFiles[0]?.adapterId ?? "unknown",
      currency: slotFiles[0]?.currency ?? "COP",
      statementCount: slotFiles.length,
      earliestStart,
      latestEnd,
      overlaps,
      missingMonths,
      periodGaps,
      balanceIssues,
      clean: overlaps.length === 0 && missingMonths.length === 0 && periodGaps.length === 0 && !hasRealBreak,
    });
  }

  return reports;
}

export function buildLocalAuditReport(
  records: readonly AuditedFileInput[],
  options: {
    redactTerms?: readonly string[];
    generatedAtIso?: string;
  } = {},
): LocalAuditReport {
  const redactTerms = options.redactTerms ?? [];
  const generatedAtIso = options.generatedAtIso ?? new Date().toISOString();
  const slots = assignAccountSlots(records);

  const files: AuditedFileSummary[] = [];
  const allRows: NormalizedAuditRow[] = [];

  for (const [index, rec] of records.entries()) {
    const accountSlot = slots[index];
    const stmt = rec.statement;
    const period = stmt ? effectivePeriod(stmt) : { start: null, end: null };
    const currency = stmt?.currency ?? "COP";
    const adapterId = stmt?.adapterId ?? (rec.status === "encrypted_unopened" ? "encrypted" : "unknown");
    const adapterLabel = redactAuditText(
      stmt?.adapterLabel ?? (rec.status === "encrypted_unopened" ? "Encrypted PDF" : "Unknown"),
      redactTerms,
    );

    const summary: AuditedFileSummary = {
      fileId: rec.fileId,
      folderTag: rec.folderTag?.trim() || "dir_01",
      relativeDepth: rec.relativeDepth,
      sourceFormat: rec.sourceFormat,
      adapterId,
      adapterLabel,
      accountSlot,
      status: rec.status,
      currency,
      periodStart: period.start,
      periodEnd: period.end,
      rowCount: stmt?.rows.length ?? 0,
      openingBalanceMinor: stmt?.openingBalanceMinor ?? null,
      closingBalanceMinor: stmt?.closingBalanceMinor ?? null,
      sumDeltaMinor: rec.mathGate?.sumDeltaMinor ?? null,
      discrepancyMinor: rec.mathGate?.discrepancyMinor ?? null,
      warnings: (stmt?.warnings ?? []).map((w) => redactAuditText(w, redactTerms)),
      errorMessage: rec.errorMessage ? redactAuditText(rec.errorMessage, redactTerms) : null,
    };
    files.push(summary);

    if (stmt && rec.status !== "encrypted_unopened" && rec.status !== "parse_error") {
      for (const [rowIdx, row] of stmt.rows.entries()) {
        allRows.push({
          rowId: `${rec.fileId}:${rowIdx}`,
          fileId: rec.fileId,
          accountSlot,
          adapterId,
          currency,
          bookingDate: row.bookingDate,
          amountMinor: row.amountMinor,
          normDesc: normalizeDescriptionForAudit(row.description, redactTerms),
        });
      }
    }
  }

  // 1. Parser & Math Gate Health
  const adapterMap = new Map<
    string,
    AdapterHealthSummary & { currencySet: Set<string> }
  >();
  for (const f of files) {
    let entry = adapterMap.get(f.adapterId);
    if (!entry) {
      entry = {
        adapterId: f.adapterId,
        adapterLabel: f.adapterLabel,
        totalFiles: 0,
        passedMathGate: 0,
        failedMathGate: 0,
        mathUnverified: 0,
        encryptedUnopened: 0,
        parseError: 0,
        totalRows: 0,
        currencies: [],
        periodStart: null,
        periodEnd: null,
        currencySet: new Set<string>(),
      };
      adapterMap.set(f.adapterId, entry);
    }
    entry.totalFiles += 1;
    entry.totalRows += f.rowCount;
    if (f.status === "passed_math_gate") entry.passedMathGate += 1;
    else if (f.status === "failed_math_gate") entry.failedMathGate += 1;
    else if (f.status === "math_unverified") entry.mathUnverified += 1;
    else if (f.status === "encrypted_unopened") entry.encryptedUnopened += 1;
    else if (f.status === "parse_error") entry.parseError += 1;

    if (f.currency) entry.currencySet.add(f.currency);
    if (f.periodStart && (!entry.periodStart || f.periodStart < entry.periodStart)) {
      entry.periodStart = f.periodStart;
    }
    if (f.periodEnd && (!entry.periodEnd || f.periodEnd > entry.periodEnd)) {
      entry.periodEnd = f.periodEnd;
    }
  }

  const adapterHealth: AdapterHealthSummary[] = [...adapterMap.values()]
    .map(({ currencySet, ...rest }) => ({
      ...rest,
      currencies: [...currencySet].sort(),
    }))
    .sort((a, b) => b.totalFiles - a.totalFiles || a.adapterId.localeCompare(b.adapterId));

  const totals = {
    totalFiles: files.length,
    passedMathGate: files.filter((f) => f.status === "passed_math_gate").length,
    failedMathGate: files.filter((f) => f.status === "failed_math_gate").length,
    mathUnverified: files.filter((f) => f.status === "math_unverified").length,
    encryptedUnopened: files.filter((f) => f.status === "encrypted_unopened").length,
    parseError: files.filter((f) => f.status === "parse_error").length,
    totalRows: allRows.length,
  };

  const nonPassingFiles = files.filter((f) => f.status !== "passed_math_gate");

  // 2. Cross-Account Transfer Map
  const { pairs, matchedRowIds } = matchCrossAccountTransfers(allRows, 4);
  const patternMap = new Map<
    string,
    {
      sourceAccountSlot: string;
      targetAccountSlot: string;
      sourceNormDesc: string;
      targetNormDesc: string;
      currency: string;
      classification: "unambiguous_1to1" | "ambiguous_multi_match";
      count: number;
      sumLag: number;
    }
  >();

  for (const p of pairs) {
    const key = [
      p.outflow.accountSlot,
      p.inflow.accountSlot,
      p.outflow.normDesc,
      p.inflow.normDesc,
      p.currency,
      p.classification,
    ].join("|");
    const existing = patternMap.get(key);
    if (existing) {
      existing.count += 1;
      existing.sumLag += p.dayLag;
    } else {
      patternMap.set(key, {
        sourceAccountSlot: p.outflow.accountSlot,
        targetAccountSlot: p.inflow.accountSlot,
        sourceNormDesc: p.outflow.normDesc,
        targetNormDesc: p.inflow.normDesc,
        currency: p.currency,
        classification: p.classification,
        count: 1,
        sumLag: p.dayLag,
      });
    }
  }

  const patterns: TransferPatternAggregate[] = [...patternMap.values()]
    .map(({ sumLag, ...rest }) => ({
      ...rest,
      avgDayLag: Math.round((sumLag / rest.count) * 100) / 100,
    }))
    .sort((a, b) => b.count - a.count || a.sourceAccountSlot.localeCompare(b.sourceAccountSlot));

  const unmatchedMap = new Map<string, UnmatchedTransferLikeRow>();
  for (const row of allRows) {
    if (matchedRowIds.has(row.rowId)) continue;
    if (!TRANSFER_LIKE_RE.test(row.normDesc)) continue;
    const direction = row.amountMinor >= 0 ? "inflow" : "outflow";
    const key = `${row.accountSlot}|${direction}|${row.currency}|${row.normDesc}`;
    const existing = unmatchedMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      unmatchedMap.set(key, {
        accountSlot: row.accountSlot,
        direction,
        normDesc: row.normDesc,
        currency: row.currency,
        count: 1,
      });
    }
  }

  const unmatchedTransferLike = [...unmatchedMap.values()].sort(
    (a, b) => b.count - a.count || a.accountSlot.localeCompare(b.accountSlot),
  );

  // 3. Complex Credit & Special-Case Radar
  const radarMap = new Map<
    string,
    {
      bucket: ComplexRadarBucket;
      accountSlot: string;
      adapterId: string;
      count: number;
      inflowCount: number;
      outflowCount: number;
      descCounts: Map<string, number>;
    }
  >();

  for (const row of allRows) {
    const bucket = classifyComplexRadarBucket(row.normDesc);
    if (!bucket) continue;
    const key = `${bucket}|${row.accountSlot}|${row.adapterId}`;
    let entry = radarMap.get(key);
    if (!entry) {
      entry = {
        bucket,
        accountSlot: row.accountSlot,
        adapterId: row.adapterId,
        count: 0,
        inflowCount: 0,
        outflowCount: 0,
        descCounts: new Map<string, number>(),
      };
      radarMap.set(key, entry);
    }
    entry.count += 1;
    if (row.amountMinor >= 0) entry.inflowCount += 1;
    else entry.outflowCount += 1;
    entry.descCounts.set(row.normDesc, (entry.descCounts.get(row.normDesc) ?? 0) + 1);
  }

  const complexRadar: ComplexRadarEntry[] = [...radarMap.values()]
    .map(({ descCounts, ...rest }) => ({
      ...rest,
      samples: [...descCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([normDesc, count]) => ({ normDesc, count })),
    }))
    .sort((a, b) => a.bucket.localeCompare(b.bucket) || b.count - a.count);

  // 4. Top 50 Frequent Normalized Descriptions
  const freqMap = new Map<
    string,
    { accountSlot: string; adapterId: string; direction: "inflow" | "outflow"; normDesc: string; count: number }
  >();
  for (const row of allRows) {
    const direction = row.amountMinor >= 0 ? "inflow" : "outflow";
    const key = `${row.accountSlot}|${direction}|${row.normDesc}`;
    const existing = freqMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      freqMap.set(key, {
        accountSlot: row.accountSlot,
        adapterId: row.adapterId,
        direction,
        normDesc: row.normDesc,
        count: 1,
      });
    }
  }

  const topDescriptions: TopDescriptionEntry[] = [...freqMap.values()]
    .sort((a, b) => b.count - a.count || a.accountSlot.localeCompare(b.accountSlot) || a.normDesc.localeCompare(b.normDesc))
    .slice(0, 50)
    .map((item, idx) => ({
      rank: idx + 1,
      ...item,
      sharePct: allRows.length > 0 ? Math.round((item.count / allRows.length) * 10_000) / 100 : 0,
    }));

  // 5. Period Continuity & Overlap Check
  const periodContinuity = analyzePeriodContinuity(files);

  return {
    generatedAtIso,
    totals,
    adapterHealth,
    nonPassingFiles,
    files,
    transferMap: {
      totalPairs: pairs.length,
      unambiguousPairs: pairs.filter((p) => p.classification === "unambiguous_1to1").length,
      ambiguousPairs: pairs.filter((p) => p.classification === "ambiguous_multi_match").length,
      patterns,
      unmatchedTransferLike,
    },
    complexRadar,
    topDescriptions,
    periodContinuity,
  };
}

function mdCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function renderAuditMarkdownReport(report: LocalAuditReport): string {
  const lines: string[] = [];

  lines.push("# CERBERONI Local Statement Audit Report");
  lines.push("");
  lines.push(
    `- Generated: \`${report.generatedAtIso}\` | Files: **${report.totals.totalFiles}** | Rows: **${report.totals.totalRows}**`,
  );
  lines.push(
    `- Math Gate: **${report.totals.passedMathGate}** passed, **${report.totals.failedMathGate}** failed, **${report.totals.mathUnverified}** unverified, **${report.totals.encryptedUnopened}** encrypted_unopened, **${report.totals.parseError}** parse_error`,
  );
  lines.push("");

  // Section 1
  lines.push("## 1. Parser and Math Gate Health");
  lines.push("");
  lines.push(
    "| Adapter | Files | Passed | Failed | Unverified | Encrypted | Error | Rows | Currencies | Period |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- | --- |");
  for (const a of report.adapterHealth) {
    const period = a.periodStart && a.periodEnd ? `${a.periodStart}..${a.periodEnd}` : "-";
    lines.push(
      `| ${mdCell(a.adapterId)} | ${a.totalFiles} | ${a.passedMathGate} | ${a.failedMathGate} | ${a.mathUnverified} | ${a.encryptedUnopened} | ${a.parseError} | ${a.totalRows} | ${a.currencies.join(", ") || "-"} | ${period} |`,
    );
  }
  lines.push("");

  if (report.nonPassingFiles.length > 0) {
    lines.push("### Non-Passing Files");
    lines.push("");
    lines.push("| File | Folder | Slot | Adapter | Status | Currency | Period | Rows | Discrepancy Minor |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | ---: | ---: |");
    for (const f of report.nonPassingFiles.slice(0, 60)) {
      const period = f.periodStart && f.periodEnd ? `${f.periodStart}..${f.periodEnd}` : "-";
      const disc = f.discrepancyMinor !== null ? String(f.discrepancyMinor) : "-";
      lines.push(
        `| ${mdCell(f.fileId)} | ${mdCell(f.folderTag)} | ${mdCell(f.accountSlot)} | ${mdCell(f.adapterId)} | ${f.status} | ${f.currency} | ${period} | ${f.rowCount} | ${disc} |`,
      );
    }
    if (report.nonPassingFiles.length > 60) {
      lines.push(`| ... | +${report.nonPassingFiles.length - 60} more in report.json | | | | | | | |`);
    }
    lines.push("");
  }

  // Section 2
  lines.push("## 2. Cross-Account Transfer Map (+/- 4 days)");
  lines.push("");
  lines.push(
    `- Matched pairs: **${report.transferMap.totalPairs}** (unambiguous 1:1: **${report.transferMap.unambiguousPairs}**, ambiguous multi-match: **${report.transferMap.ambiguousPairs}**)`,
  );
  lines.push("");

  if (report.transferMap.patterns.length > 0) {
    lines.push("| Source -> Target | Class | Ccy | Count | Avg Lag (d) | Source Desc <-> Target Desc |");
    lines.push("| --- | --- | --- | ---: | ---: | --- |");
    for (const p of report.transferMap.patterns.slice(0, 30)) {
      lines.push(
        `| ${mdCell(p.sourceAccountSlot)} -> ${mdCell(p.targetAccountSlot)} | ${p.classification} | ${p.currency} | ${p.count} | ${p.avgDayLag} | ${mdCell(p.sourceNormDesc)} <-> ${mdCell(p.targetNormDesc)} |`,
      );
    }
    lines.push("");
  }

  if (report.transferMap.unmatchedTransferLike.length > 0) {
    lines.push("### Unmatched Transfer-Like Rows");
    lines.push("");
    lines.push("| Account Slot | Dir | Ccy | Count | Normalized Description |");
    lines.push("| --- | --- | --- | ---: | --- |");
    for (const u of report.transferMap.unmatchedTransferLike.slice(0, 25)) {
      lines.push(
        `| ${mdCell(u.accountSlot)} | ${u.direction} | ${u.currency} | ${u.count} | ${mdCell(u.normDesc)} |`,
      );
    }
    lines.push("");
  }

  // Section 3
  lines.push("## 3. Complex Credit and Special-Case Radar");
  lines.push("");
  if (report.complexRadar.length === 0) {
    lines.push("No complex-case rows matched.");
    lines.push("");
  } else {
    lines.push("| Bucket | Slot | Count | In/Out | Top Samples |");
    lines.push("| --- | --- | ---: | --- | --- |");
    for (const c of report.complexRadar.slice(0, 40)) {
      const samples = c.samples.map((s) => `${s.normDesc} (${s.count})`).join("; ");
      lines.push(
        `| ${c.bucket} | ${mdCell(c.accountSlot)} | ${c.count} | ${c.inflowCount}/${c.outflowCount} | ${mdCell(samples)} |`,
      );
    }
    lines.push("");
  }

  // Section 4
  lines.push("## 4. Top 50 Frequent Normalized Descriptions");
  lines.push("");
  lines.push("| # | Slot | Dir | Count | Share % | Normalized Description |");
  lines.push("| ---: | --- | --- | ---: | ---: | --- |");
  for (const t of report.topDescriptions) {
    lines.push(
      `| ${t.rank} | ${mdCell(t.accountSlot)} | ${t.direction} | ${t.count} | ${t.sharePct.toFixed(2)}% | ${mdCell(t.normDesc)} |`,
    );
  }
  lines.push("");

  // Section 5
  lines.push("## 5. Period Continuity and Overlap Check");
  lines.push("");
  lines.push(
    "| Account Slot | Statements | Span | Overlaps | Missing Months | Gaps (>5d) | Balance Breaks | Opening Unavail |",
  );
  lines.push("| --- | ---: | --- | ---: | --- | ---: | ---: | ---: |");
  for (const p of report.periodContinuity) {
    const span = p.earliestStart && p.latestEnd ? `${p.earliestStart}..${p.latestEnd}` : "-";
    const breaks = p.balanceIssues.filter((b) => b.kind === "balance_break").length;
    const unavail = p.balanceIssues.filter((b) => b.kind === "opening_unavailable").length;
    lines.push(
      `| ${mdCell(p.accountSlot)} | ${p.statementCount} | ${span} | ${p.overlaps.length} | ${p.missingMonths.join(", ") || "-"} | ${p.periodGaps.length} | ${breaks} | ${unavail} |`,
    );
  }
  lines.push("");

  const continuityDetails: string[] = [];
  for (const p of report.periodContinuity) {
    for (const o of p.overlaps) {
      continuityDetails.push(
        `- Overlap [${p.accountSlot}]: ${o.prevFileId} (${o.prevPeriod}) vs ${o.currFileId} (${o.currPeriod}), ${o.overlapDays}d`,
      );
    }
    for (const g of p.periodGaps) {
      continuityDetails.push(
        `- Gap [${p.accountSlot}]: ${g.prevFileId} (${g.prevPeriodEnd}) -> ${g.currFileId} (${g.currPeriodStart}), ${g.gapDays}d`,
      );
    }
    for (const b of p.balanceIssues) {
      if (b.kind === "balance_break") {
        continuityDetails.push(
          `- Balance break [${p.accountSlot}]: ${b.prevFileId} closing=${b.prevClosingMinor} vs ${b.currFileId} opening=${b.currOpeningMinor} (delta=${b.deltaMinor})`,
        );
      }
    }
  }
  if (continuityDetails.length > 0) {
    lines.push("### Continuity Details");
    lines.push("");
    for (const detail of continuityDetails.slice(0, 40)) {
      lines.push(detail);
    }
    lines.push("");
  }

  return lines.join("\n");
}

// --- PII-Safe Layout Dump Mode ---

const HIGH_SIGNAL_LAYOUT_RE =
  /\b(?:saldo|anterior|actual|final|corte|total|resumen|rendimiento|retefuente|interes|impuesto|gmf|4\s*x\s*1[.,]?000|novacion|refinanc|redifer|avance|cuota|comision|usd|dolar|trm|moneda|periodo|desde|hasta|sin\s+movimientos)\b/i;

export interface LayoutDumpRawInput {
  pdfItems?: readonly PdfTextItem[];
  spreadsheetRows?: readonly string[][];
  text?: string;
}

export function selectFilesForLayoutDump(
  files: readonly AuditedFileSummary[],
  spec: string,
): AuditedFileSummary[] {
  const trimmed = spec.trim();
  if (!trimmed) return [];

  if (trimmed.toLowerCase() === "non-passing") {
    const selected: AuditedFileSummary[] = [];
    const perGroup = new Map<string, number>();
    for (const f of files) {
      if (f.status === "passed_math_gate") continue;
      const groupKey = `${f.adapterId}|${f.folderTag}`;
      const count = perGroup.get(groupKey) ?? 0;
      if (count >= 2) continue;
      perGroup.set(groupKey, count + 1);
      selected.push(f);
      if (selected.length >= 12) break;
    }
    return selected;
  }

  const wanted = new Set(
    trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return files.filter((f) => wanted.has(f.fileId));
}

function selectSmartPdfLineIndices(
  lines: readonly { page: number; text: string }[],
  maxLines: number,
): number[] {
  if (lines.length <= maxLines) {
    return lines.map((_, idx) => idx);
  }

  const selected = new Set<number>();
  const add = (idx: number) => {
    if (selected.size < maxLines && idx >= 0 && idx < lines.length) {
      selected.add(idx);
    }
  };

  // 1. Always keep all lines from page 1 (up to 65 lines).
  let page1Count = 0;
  for (let i = 0; i < lines.length && page1Count < 65; i++) {
    if (lines[i].page === 1) {
      add(i);
      page1Count++;
    }
  }

  // 2. High-signal accounting/summary lines on later pages.
  for (let i = 0; i < lines.length && selected.size < maxLines; i++) {
    if (selected.has(i)) continue;
    const norm = stripDiacritics(lines[i].text);
    if (HIGH_SIGNAL_LAYOUT_RE.test(norm)) {
      add(i);
    }
  }

  // 3. First 10 and last 15 lines of the document.
  for (let i = 0; i < Math.min(10, lines.length) && selected.size < maxLines; i++) add(i);
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 15) && selected.size < maxLines; i--) {
    add(i);
  }

  return [...selected].sort((a, b) => a - b);
}

function formatRedactedPdfLines(
  pdfItems: readonly PdfTextItem[],
  maxLines: number,
  redactTerms: readonly string[],
): { pageCount: number; formattedLines: string[] } {
  const grouped = groupPdfItemsByLine(pdfItems);
  const pageCount = grouped.reduce((max, l) => (l.page > max ? l.page : max), 0);
  const indices = selectSmartPdfLineIndices(grouped, maxLines);

  const out: string[] = [];
  let prevIdx = -1;
  for (const idx of indices) {
    if (prevIdx !== -1 && idx - prevIdx > 1) {
      out.push(`[... ${idx - prevIdx - 1} lines omitted ...]`);
    }
    const line = grouped[idx];
    const itemsStr = line.items
      .map((item) => {
        const redacted = redactAuditText(item.str, redactTerms).replace(/"/g, "'");
        return `x=${Math.round(item.x)}:"${redacted}"`;
      })
      .join(" | ");
    out.push(`[p${line.page} y=${Math.round(line.y)}] ${itemsStr}`);
    prevIdx = idx;
  }
  if (prevIdx !== -1 && prevIdx < grouped.length - 1) {
    out.push(`[... ${grouped.length - 1 - prevIdx} lines omitted ...]`);
  }

  return { pageCount, formattedLines: out };
}

function formatRedactedTabularRows(
  raw: LayoutDumpRawInput,
  redactTerms: readonly string[],
): string[] {
  if (raw.spreadsheetRows && raw.spreadsheetRows.length > 0) {
    const rows = raw.spreadsheetRows;
    const indices = new Set<number>();
    for (let i = 0; i < Math.min(25, rows.length); i++) indices.add(i);
    for (let i = Math.max(0, rows.length - 10); i < rows.length; i++) indices.add(i);
    const sorted = [...indices].sort((a, b) => a - b);
    const out: string[] = [];
    let prev = -1;
    for (const idx of sorted) {
      if (prev !== -1 && idx - prev > 1) {
        out.push(`[... ${idx - prev - 1} rows omitted ...]`);
      }
      const cells = rows[idx]
        .map((cell, cIdx) => `c${cIdx}:"${redactAuditText(cell, redactTerms).replace(/"/g, "'")}"`)
        .join(" | ");
      out.push(`[r${idx}] ${cells}`);
      prev = idx;
    }
    return out;
  }

  if (raw.text) {
    const textLines = raw.text.split(/\r?\n/);
    const indices = new Set<number>();
    for (let i = 0; i < Math.min(25, textLines.length); i++) indices.add(i);
    for (let i = Math.max(0, textLines.length - 10); i < textLines.length; i++) indices.add(i);
    const sorted = [...indices].sort((a, b) => a - b);
    const out: string[] = [];
    let prev = -1;
    for (const idx of sorted) {
      if (prev !== -1 && idx - prev > 1) {
        out.push(`[... ${idx - prev - 1} lines omitted ...]`);
      }
      out.push(`[l${idx}] ${redactAuditText(textLines[idx], redactTerms)}`);
      prev = idx;
    }
    return out;
  }

  return ["(no raw layout available)"];
}

export function renderLayoutDumpMarkdown(params: {
  summary: AuditedFileSummary;
  statement: ParsedStatement | null;
  rawInput: LayoutDumpRawInput;
  maxLines?: number;
  redactTerms?: readonly string[];
}): string {
  const { summary, statement, rawInput, maxLines = 110, redactTerms = [] } = params;
  const period =
    summary.periodStart && summary.periodEnd
      ? `${summary.periodStart}..${summary.periodEnd}`
      : "-";

  let pageCount = 0;
  let layoutLines: string[];
  if (summary.sourceFormat === "pdf" && rawInput.pdfItems) {
    const pdfOut = formatRedactedPdfLines(rawInput.pdfItems, maxLines, redactTerms);
    pageCount = pdfOut.pageCount;
    layoutLines = pdfOut.formattedLines;
  } else {
    layoutLines = formatRedactedTabularRows(rawInput, redactTerms);
  }

  const lines: string[] = [];
  lines.push(`## Layout Dump: ${summary.fileId}`);
  lines.push("");
  lines.push("### 1. Header Metadata");
  lines.push("");
  lines.push(`- fileId: \`${summary.fileId}\``);
  lines.push(`- folderTag: \`${summary.folderTag}\``);
  lines.push(`- adapterId: \`${summary.adapterId}\``);
  lines.push(`- accountSlot: \`${summary.accountSlot}\``);
  lines.push(`- status: \`${summary.status}\``);
  lines.push(`- currency: \`${summary.currency}\``);
  lines.push(`- period: \`${period}\``);
  lines.push(`- pageCount: ${pageCount}`);
  lines.push(`- rowCount: ${summary.rowCount}`);
  lines.push(`- openingBalanceMinor: ${summary.openingBalanceMinor ?? "null"}`);
  lines.push(`- closingBalanceMinor: ${summary.closingBalanceMinor ?? "null"}`);
  lines.push(`- sumDeltaMinor: ${summary.sumDeltaMinor ?? "null"}`);
  lines.push(`- discrepancyMinor: ${summary.discrepancyMinor ?? "null"}`);
  lines.push(
    `- warnings: ${summary.warnings.length ? summary.warnings.join(" | ") : "none"}`,
  );
  lines.push("");

  lines.push("### 2. Redacted Raw Layout");
  lines.push("");
  lines.push("```text");
  for (const l of layoutLines) {
    lines.push(l);
  }
  lines.push("```");
  lines.push("");

  lines.push("### 3. Parsed Output Sample (up to 12 rows)");
  lines.push("");
  if (!statement || statement.rows.length === 0) {
    lines.push("No parsed rows.");
  } else {
    lines.push("| Date | Dir | Amount Minor | Description |");
    lines.push("| --- | --- | ---: | --- |");
    for (const row of statement.rows.slice(0, 12)) {
      const dir = row.amountMinor >= 0 ? "inflow" : "outflow";
      const desc = redactAuditText(row.description, redactTerms);
      lines.push(`| ${row.bookingDate} | ${dir} | ${row.amountMinor} | ${mdCell(desc)} |`);
    }
  }
  lines.push("");

  return lines.join("\n");
}

export function renderLayoutsBundle(dumps: readonly string[]): string {
  const header = [
    "# CERBERONI Local Statement Layout Bundle",
    "",
    `- Dumped files: **${dumps.length}**`,
    "",
  ].join("\n");
  return header + dumps.join("\n---\n\n");
}

// --- Local-Only Backfill Cheatsheet Mode (Unredacted, Gitignored) ---

export interface CheatsheetFileMeta {
  folderName?: string;
  fileName?: string;
}

export interface CheatsheetCandidateRef {
  fileId: string;
  fileName: string;
  folderName: string;
  accountSlot: string;
  bookingDate: string;
  amountMinor: number;
  rawDesc: string;
  dayLag: number;
}

export interface CheatsheetRowEntry {
  bookingDate: string;
  amountMinor: number;
  currency: string;
  rawDesc: string;
  matchStatus: "1:1 MATCH" | "MULTI" | "UNMATCHED";
  candidates: CheatsheetCandidateRef[];
}

export interface CheatsheetStatementGroup {
  fileId: string;
  fileName: string;
  periodStart: string | null;
  periodEnd: string | null;
  currency: string;
  rows: CheatsheetRowEntry[];
}

export interface CheatsheetAccountGroup {
  groupKey: string;
  folderName: string;
  accountSlot: string;
  adapterId: string;
  statements: CheatsheetStatementGroup[];
}

export interface BackfillCheatsheet {
  generatedAtIso: string;
  totalRows: number;
  matched1to1Count: number;
  multiMatchCount: number;
  unmatchedCount: number;
  groups: CheatsheetAccountGroup[];
}

const CHEATSHEET_TRANSFER_LIKE_RE =
  /\b(?:transf(?:erencia)?|pse|bre[\s-]?b|transfiya|pago\s+tarjeta|abono\s+tc|nequi|daviplata|lulo|nu|bancolombia|global66|banco\s+de\s+bogota|banco\s+davivienda|davivienda|guama(?:card)?|transferencia\s+cta\s+suc\s+virtual|envio\s+a\s+otra\s+llave|pago\s+pse|avance|disposicion|pago\s+cuota\s+cartera|cuota\s+cartera)\b/i;

function normalizeForCheatsheetMatch(raw: string): string {
  return stripDiacritics(raw).toLowerCase().replace(/\s+/g, " ").trim();
}

function matchesOwnNameTerm(rawDesc: string, redactTerms: readonly string[]): boolean {
  if (redactTerms.length === 0) return false;
  const norm = normalizeForCheatsheetMatch(rawDesc);
  if (!norm) return false;
  for (const term of redactTerms) {
    const normTerm = normalizeForCheatsheetMatch(term);
    if (normTerm.length >= 3 && norm.includes(normTerm)) {
      return true;
    }
  }
  return false;
}

function isCheatsheetTransferLike(
  rawDesc: string,
  suggestedKind: string | undefined,
  redactTerms: readonly string[],
): boolean {
  if (hasTransferPaymentOrAdvanceSignal(rawDesc, suggestedKind)) return true;
  const norm = normalizeForCheatsheetMatch(rawDesc);
  if (!norm) return false;
  if (CHEATSHEET_TRANSFER_LIKE_RE.test(norm)) return true;
  return matchesOwnNameTerm(rawDesc, redactTerms);
}

function formatCheatsheetAmount(amountMinor: number, currency: string): string {
  if (currency === "COP" || currency === "USD" || currency === "EUR") {
    return formatMinorCurrency(amountMinor, currency as TreasuryCurrency, { signed: true });
  }
  const sign = amountMinor > 0 ? "+" : amountMinor < 0 ? "-" : "";
  const abs = (Math.abs(amountMinor) / 100).toFixed(2);
  return `${sign}${abs} ${currency}`;
}

function formatDayLag(dayLag: number): string {
  if (dayLag === 0) return "0d";
  return dayLag > 0 ? `+${dayLag}d` : `${dayLag}d`;
}

function resolveFileMeta(
  fileMeta: ReadonlyMap<string, CheatsheetFileMeta> | Record<string, CheatsheetFileMeta> | undefined,
  fileId: string,
): CheatsheetFileMeta | undefined {
  if (!fileMeta) return undefined;
  if (fileMeta instanceof Map) return fileMeta.get(fileId);
  return (fileMeta as Record<string, CheatsheetFileMeta>)[fileId];
}

interface CheatsheetInternalRow {
  rowId: string;
  rowIdx: number;
  fileId: string;
  fileName: string;
  folderName: string;
  accountSlot: string;
  adapterId: string;
  currency: string;
  periodStart: string | null;
  periodEnd: string | null;
  bookingDate: string;
  amountMinor: number;
  rawDesc: string;
  suggestedKind?: string;
  isLiability: boolean;
  isRetail: boolean;
  isFeeOrTax: boolean;
  hasSignal: boolean;
  isAdvance: boolean;
}

/**
 * Builds an unredacted local-only backfill cheatsheet mapping transfer-like,
 * own-account, card-payment, and cash-advance rows across scanned statements.
 */
export function buildBackfillCheatsheet(
  records: readonly AuditedFileInput[],
  options: {
    fileMeta?: ReadonlyMap<string, CheatsheetFileMeta> | Record<string, CheatsheetFileMeta>;
    redactTerms?: readonly string[];
    generatedAtIso?: string;
    maxDayLag?: number;
  } = {},
): BackfillCheatsheet {
  const redactTerms = options.redactTerms ?? [];
  const generatedAtIso = options.generatedAtIso ?? new Date().toISOString();
  const maxDayLag = options.maxDayLag ?? 4;
  const slots = assignAccountSlots(records);

  const allRows: CheatsheetInternalRow[] = [];
  const rowsByCurrencyAmount = new Map<string, CheatsheetInternalRow[]>();

  for (const [index, rec] of records.entries()) {
    const stmt = rec.statement;
    if (!stmt || rec.status === "encrypted_unopened" || rec.status === "parse_error") {
      continue;
    }

    const accountSlot = slots[index];
    const period = effectivePeriod(stmt);
    const currency = stmt.currency ?? "COP";
    const meta = resolveFileMeta(options.fileMeta, rec.fileId);
    const folderName = meta?.folderName?.trim() || rec.folderTag?.trim() || "dir_01";
    const fileName = meta?.fileName?.trim() || rec.fileId;
    const isLiability =
      stmt.expectedAccountType === "liability_credit_card" ||
      stmt.expectedAccountType === "liability_loan";

    for (const [rowIdx, row] of stmt.rows.entries()) {
      const isRetail = isRetailMerchantDescription(row.description);
      const isAdvanceFee = isAdvanceFeeDescription(row.description);
      const isFeeOrTax = row.suggestedKind === "fee_or_tax" || isAdvanceFee;
      const hasSignal = hasTransferPaymentOrAdvanceSignal(row.description, row.suggestedKind);
      const isAdvance = isCashAdvanceDescription(row.description) || row.suggestedKind === "transfer";

      const internalRow: CheatsheetInternalRow = {
        rowId: `${rec.fileId}:${rowIdx}`,
        rowIdx,
        fileId: rec.fileId,
        fileName,
        folderName,
        accountSlot,
        adapterId: stmt.adapterId || "unknown",
        currency,
        periodStart: period.start,
        periodEnd: period.end,
        bookingDate: row.bookingDate,
        amountMinor: row.amountMinor,
        rawDesc: row.description,
        suggestedKind: row.suggestedKind,
        isLiability,
        isRetail,
        isFeeOrTax,
        hasSignal,
        isAdvance,
      };
      allRows.push(internalRow);

      if (row.amountMinor !== 0) {
        const key = `${currency}|${row.amountMinor}`;
        const list = rowsByCurrencyAmount.get(key) ?? [];
        list.push(internalRow);
        rowsByCurrencyAmount.set(key, list);
      }
    }
  }

  let matched1to1Count = 0;
  let multiMatchCount = 0;
  let unmatchedCount = 0;

  const groupMap = new Map<
    string,
    {
      groupKey: string;
      folderName: string;
      accountSlot: string;
      adapterId: string;
      statementMap: Map<string, CheatsheetStatementGroup & { rowEntries: Array<{ rowIdx: number; entry: CheatsheetRowEntry }> }>;
    }
  >();

  for (const row of allRows) {
    const rowBlockedRetail = row.isRetail && !row.hasSignal;
    const candidates: CheatsheetCandidateRef[] = [];

    if (row.amountMinor !== 0 && !row.isFeeOrTax && !rowBlockedRetail) {
      const oppositeKey = `${row.currency}|${-row.amountMinor}`;
      const pool = rowsByCurrencyAmount.get(oppositeKey) ?? [];

      for (const cand of pool) {
        if (cand.accountSlot === row.accountSlot) continue;
        if (cand.isFeeOrTax) continue;
        const candBlockedRetail = cand.isRetail && !cand.hasSignal;
        if (candBlockedRetail) continue;

        const lag = dayDiff(row.bookingDate, cand.bookingDate);
        if (Math.abs(lag) > maxDayLag) continue;

        // Anti-false-positive guard matching lib/treasury/reconcile.ts
        if (!row.hasSignal && !cand.hasSignal) continue;
        if (row.isLiability && cand.isLiability) continue;
        if (
          row.isLiability &&
          row.amountMinor < 0 &&
          !cand.isLiability &&
          !row.isAdvance &&
          !cand.isAdvance
        ) {
          continue;
        }
        if (
          !row.isLiability &&
          row.amountMinor > 0 &&
          cand.isLiability &&
          !row.isAdvance &&
          !cand.isAdvance
        ) {
          continue;
        }

        candidates.push({
          fileId: cand.fileId,
          fileName: cand.fileName,
          folderName: cand.folderName,
          accountSlot: cand.accountSlot,
          bookingDate: cand.bookingDate,
          amountMinor: cand.amountMinor,
          rawDesc: cand.rawDesc,
          dayLag: lag,
        });
      }
    }

    candidates.sort(
      (a, b) =>
        Math.abs(a.dayLag) - Math.abs(b.dayLag) ||
        a.bookingDate.localeCompare(b.bookingDate) ||
        a.accountSlot.localeCompare(b.accountSlot) ||
        a.fileName.localeCompare(b.fileName),
    );

    const includeAsUnmatched =
      candidates.length === 0 &&
      !row.isFeeOrTax &&
      !rowBlockedRetail &&
      isCheatsheetTransferLike(row.rawDesc, row.suggestedKind, redactTerms);

    if (candidates.length === 0 && !includeAsUnmatched) {
      continue;
    }

    const matchStatus: CheatsheetRowEntry["matchStatus"] =
      candidates.length === 1 ? "1:1 MATCH" : candidates.length > 1 ? "MULTI" : "UNMATCHED";

    if (matchStatus === "1:1 MATCH") matched1to1Count += 1;
    else if (matchStatus === "MULTI") multiMatchCount += 1;
    else unmatchedCount += 1;

    const groupKey = `${row.folderName} / ${row.accountSlot}`;
    let group = groupMap.get(groupKey);
    if (!group) {
      group = {
        groupKey,
        folderName: row.folderName,
        accountSlot: row.accountSlot,
        adapterId: row.adapterId,
        statementMap: new Map(),
      };
      groupMap.set(groupKey, group);
    }

    let stmtGroup = group.statementMap.get(row.fileId);
    if (!stmtGroup) {
      stmtGroup = {
        fileId: row.fileId,
        fileName: row.fileName,
        periodStart: row.periodStart,
        periodEnd: row.periodEnd,
        currency: row.currency,
        rows: [],
        rowEntries: [],
      };
      group.statementMap.set(row.fileId, stmtGroup);
    }

    stmtGroup.rowEntries.push({
      rowIdx: row.rowIdx,
      entry: {
        bookingDate: row.bookingDate,
        amountMinor: row.amountMinor,
        currency: row.currency,
        rawDesc: row.rawDesc,
        matchStatus,
        candidates,
      },
    });
  }

  const groups: CheatsheetAccountGroup[] = [...groupMap.values()]
    .sort((a, b) => a.folderName.localeCompare(b.folderName) || a.accountSlot.localeCompare(b.accountSlot))
    .map((g) => {
      const statements: CheatsheetStatementGroup[] = [...g.statementMap.values()]
        .sort(
          (a, b) =>
            (a.periodStart ?? "").localeCompare(b.periodStart ?? "") ||
            (a.periodEnd ?? "").localeCompare(b.periodEnd ?? "") ||
            a.fileId.localeCompare(b.fileId),
        )
        .map(({ rowEntries, ...rest }) => ({
          ...rest,
          rows: rowEntries
            .sort(
              (a, b) =>
                a.entry.bookingDate.localeCompare(b.entry.bookingDate) || a.rowIdx - b.rowIdx,
            )
            .map((r) => r.entry),
        }));

      return {
        groupKey: g.groupKey,
        folderName: g.folderName,
        accountSlot: g.accountSlot,
        adapterId: g.adapterId,
        statements,
      };
    });

  return {
    generatedAtIso,
    totalRows: matched1to1Count + multiMatchCount + unmatchedCount,
    matched1to1Count,
    multiMatchCount,
    unmatchedCount,
    groups,
  };
}

export function renderBackfillCheatsheetMarkdown(cheatsheet: BackfillCheatsheet): string {
  const lines: string[] = [];

  lines.push("# CERBERONI Local Backfill Cheatsheet");
  lines.push("");
  lines.push("> **LOCAL-ONLY -- DO NOT SHARE OR COMMIT**");
  lines.push(
    "> This file contains unredacted transaction descriptions, local folder names, and statement file names for owner 2026 backfill reference only. It is gitignored under `tmp/treasury-audit/`.",
  );
  lines.push("");
  lines.push(
    `- Generated: \`${cheatsheet.generatedAtIso}\` | Rows needing attention: **${cheatsheet.totalRows}** (\`1:1 MATCH\`: **${cheatsheet.matched1to1Count}**, \`MULTI\`: **${cheatsheet.multiMatchCount}**, \`UNMATCHED\`: **${cheatsheet.unmatchedCount}**)`,
  );
  lines.push("");

  if (cheatsheet.groups.length === 0) {
    lines.push("No transfer-like, own-account, card-payment, or cash-advance rows found.");
    lines.push("");
    return lines.join("\n");
  }

  for (const group of cheatsheet.groups) {
    lines.push(`## ${group.folderName} / ${group.accountSlot}`);
    lines.push("");

    for (const stmt of group.statements) {
      const period =
        stmt.periodStart && stmt.periodEnd ? `${stmt.periodStart}..${stmt.periodEnd}` : "-";
      lines.push(`### ${stmt.fileName} (${period})`);
      lines.push("");
      lines.push(
        "| Date | Amount | Description | Match Status | Suggested Counterpart | Counterpart Detail (date, description, file) |",
      );
      lines.push("| --- | ---: | --- | --- | --- | --- |");

      for (const row of stmt.rows) {
        const amountStr = formatCheatsheetAmount(row.amountMinor, row.currency);
        let statusStr = "UNMATCHED";
        let counterpartStr = "likely third-party or secondary account";
        let detailStr = "-";

        if (row.matchStatus === "1:1 MATCH" && row.candidates.length === 1) {
          const c = row.candidates[0];
          statusStr = "1:1 MATCH";
          counterpartStr = `${c.folderName} / ${c.accountSlot}`;
          detailStr = `${c.bookingDate} (${formatDayLag(c.dayLag)}), ${c.rawDesc}, ${c.fileName}`;
        } else if (row.matchStatus === "MULTI" && row.candidates.length > 1) {
          statusStr = `MULTI (${row.candidates.length})`;
          const top = row.candidates.slice(0, 3);
          const uniqueTargets = [
            ...new Set(top.map((c) => `${c.folderName} / ${c.accountSlot}`)),
          ];
          counterpartStr =
            uniqueTargets.join("; ") + (row.candidates.length > 3 ? "; ..." : "");
          const details = top.map(
            (c, idx) =>
              `${idx + 1}) ${c.bookingDate} (${formatDayLag(c.dayLag)}) [${c.folderName} / ${c.accountSlot}]: ${c.rawDesc} (${c.fileName})`,
          );
          if (row.candidates.length > 3) {
            details.push(`+${row.candidates.length - 3} more`);
          }
          detailStr = details.join("; ");
        }

        lines.push(
          `| ${row.bookingDate} | ${mdCell(amountStr)} | ${mdCell(row.rawDesc)} | ${statusStr} | ${mdCell(counterpartStr)} | ${mdCell(detailStr)} |`,
        );
      }
      lines.push("");
    }
  }

  return lines.join("\n");
}
