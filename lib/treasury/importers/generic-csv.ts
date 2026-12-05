// Deterministic column mapping for delimited statements and spreadsheet exports.

import {
  type CsvColumnMapping,
  type ImportEntryKind,
  type ParsedStatement,
  type ParsedStatementRow,
  type StatementInput,
  type TreasurySourceAdapter,
} from "./types.ts";
import { cleanStatementCell, detectStatementCurrency, normalizeStatementText, parseStatementDate, resolveStatementAmounts } from "./parse-utils.ts";
import { detectDelimiter, parseCsvMatrix } from "./csv-reader.ts";
import type { TreasuryCurrency } from "../ledger";

export interface CsvPreviewInfo {
  delimiter: string;
  headers: string[];
  sampleRows: string[][];
  suggestedMapping: CsvColumnMapping;
}

function inspectMatrix(matrix: readonly string[][], delimiter: string, hasHeader = true): CsvPreviewInfo {
  const width = Math.max(0, ...matrix.slice(0, 6).map((row) => row.length));
  const headers = Array.from({ length: width }, (_, col) => hasHeader ? matrix[0]?.[col] ?? "" : "");
  const normHeaders = headers.map(normalizeStatementText);

  const dateCol = Math.max(0, normHeaders.findIndex((h) => /\b(fecha|date|dia)\b/.test(h)));
  const descriptionCol = Math.max(
    dateCol === 0 ? 1 : 0,
    normHeaders.findIndex((h) => /\b(descripcion|description|concepto|detalle|merchant|comercio)\b/.test(h)),
  );
  const amountIdx = normHeaders.findIndex((h) => /\b(valor|monto|amount|importe|total)\b/.test(h));
  const debitIdx = normHeaders.findIndex((h) => /\b(debito|debit|cargo|egreso|salida)\b/.test(h));
  const creditIdx = normHeaders.findIndex((h) => /\b(credito|credit|abono|ingreso|entrada)\b/.test(h));
  const balanceIdx = normHeaders.findIndex((h) => /\b(saldo|balance)\b/.test(h));

  const suggestedMapping: CsvColumnMapping = {
    delimiter,
    hasHeader,
    dateCol,
    descriptionCol,
    ...(amountIdx !== -1 ? { amountCol: amountIdx } : {}),
    ...(amountIdx === -1 && debitIdx !== -1 ? { debitCol: debitIdx } : {}),
    ...(amountIdx === -1 && creditIdx !== -1 ? { creditCol: creditIdx } : {}),
    ...(amountIdx === -1 && debitIdx === -1 && creditIdx === -1 ? { amountCol: Math.min(2, Math.max(0, headers.length - 1)) } : {}),
    ...(balanceIdx !== -1 ? { balanceCol: balanceIdx } : {}),
  };

  return {
    delimiter,
    headers,
    sampleRows: matrix.slice(hasHeader ? 1 : 0, hasHeader ? 6 : 5),
    suggestedMapping,
  };
}

export function inspectCsvPreview(text: string): CsvPreviewInfo {
  const delimiter = detectDelimiter(text);
  return inspectMatrix(cleanTabularRows(parseCsvMatrix(text, delimiter)), delimiter);
}

function cleanTabularRows(rows: readonly string[][]): string[][] {
  return rows.map((row) => row.map(cleanStatementCell)).filter((row) => row.some(Boolean));
}

function spreadsheetTable(rows: readonly string[][]) {
  const data = cleanTabularRows(rows);
  const header = data.findIndex((row) => {
    const headings = row.map(normalizeStatementText);
    return headings.some((cell) => /\b(?:fecha|date|dia)\b/.test(cell)) &&
      headings.some((cell) => /\b(?:valor|monto|amount|importe|debito|debit|credito|credit|descripcion|description)\b/.test(cell));
  });
  if (header >= 0) return { matrix: data.slice(header), hasHeader: true };
  return { matrix: data, hasHeader: !data[0]?.some((cell) => parseStatementDate(cell) !== null) };
}

export function inspectTabularPreview(input: StatementInput): CsvPreviewInfo {
  if (!input.spreadsheetRows) return inspectCsvPreview(input.text ?? "");
  const { matrix, hasHeader } = spreadsheetTable(input.spreadsheetRows);
  return inspectMatrix(matrix, ",", hasHeader);
}

export const genericCsvAdapter: TreasurySourceAdapter = {
  id: "generic-csv",
  label: "Generic CSV",
  formats: ["csv", "xls"],

  detect(input: StatementInput): boolean {
    return input.format === "csv" || (input.format === "xls" && Boolean(input.text));
  },

  parse(input: StatementInput): ParsedStatement {
    const text = input.text ?? "";
    const spreadsheet = input.spreadsheetRows ? spreadsheetTable(input.spreadsheetRows) : null;
    const delimiter = input.csvMapping?.delimiter ?? detectDelimiter(text);
    const matrix = spreadsheet?.matrix ?? cleanTabularRows(parseCsvMatrix(text, delimiter));
    const mapping = input.csvMapping ?? inspectMatrix(matrix, delimiter, spreadsheet?.hasHeader).suggestedMapping;
    const startIdx = mapping.hasHeader === false ? 0 : 1;
    const currencyColumn = startIdx === 1
      ? matrix[0]?.findIndex((cell) => /^(?:moneda|currency|divisa)$/.test(normalizeStatementText(cell))) ?? -1
      : -1;
    const currencies = new Set<TreasuryCurrency>();
    if (currencyColumn >= 0) {
      for (const row of matrix.slice(startIdx)) {
        const code = row[currencyColumn]?.trim().toUpperCase();
        if (code === "COP" || code === "USD" || code === "EUR") currencies.add(code);
      }
    }
    const currency = currencies.size === 1 ? [...currencies][0]
      : detectStatementCurrency(matrix.map((row) => row.join(" ")).join("\n"));

    const rows: ParsedStatementRow[] = [];
    const warnings: string[] = [];
    let previousBalance: number | null = null;

    for (let i = startIdx; i < matrix.length; i++) {
      const cells = matrix[i];
      const bookingDate = parseStatementDate(cells[mapping.dateCol] ?? "");
      if (!bookingDate) continue;
      const description = (cells[mapping.descriptionCol] ?? "").trim();
      if (!description) continue;

      const { amountMinor, rawBalanceMinor, balanceMatches } = resolveStatementAmounts({
        amount: cells[mapping.amountCol ?? -1],
        debit: cells[mapping.debitCol ?? -1],
        credit: cells[mapping.creditCol ?? -1],
        balance: cells[mapping.balanceCol ?? -1],
      }, previousBalance, mapping.invertSign);
      previousBalance = rawBalanceMinor;
      if (balanceMatches === false && !warnings.length) warnings.push("Running balance does not match the mapped amounts.");
      if (amountMinor === null || amountMinor === 0) continue;

      const kind: ImportEntryKind = amountMinor > 0 ? "income" : "expense";
      rows.push({
        bookingDate,
        description,
        amountMinor,
        rawBalanceMinor,
        suggestedKind: kind,
        suggestedCategorySlug: amountMinor > 0 ? "other_income" : "other",
      });
    }

    let openingBalanceMinor: number | null = null;
    let closingBalanceMinor: number | null = null;
    if (rows.length > 0) {
      if (rows[0].rawBalanceMinor != null) {
        const opening = Number(BigInt(rows[0].rawBalanceMinor) - BigInt(rows[0].amountMinor));
        if (Number.isSafeInteger(opening)) openingBalanceMinor = opening;
      }
      if (rows[rows.length - 1].rawBalanceMinor != null) {
        closingBalanceMinor = rows[rows.length - 1].rawBalanceMinor!;
      }
    }

    const dates = rows.map((r) => r.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: input.format,
      currency,
      periodStart: dates[0] ?? null,
      periodEnd: dates[dates.length - 1] ?? null,
      openingBalanceMinor,
      closingBalanceMinor,
      rows,
      warnings,
    };
  },
};

export const genericSpreadsheetAdapter: TreasurySourceAdapter = {
  ...genericCsvAdapter,
  id: "generic-xlsx",
  label: "Generic spreadsheet",
  formats: ["xls"],
  detect(input) {
    return input.format === "xls" && input.spreadsheetRows !== undefined;
  },
};
