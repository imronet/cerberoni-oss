// Deterministic Bancolombia XLSX, HTML-table XLS and delimited statement parser.

import { parseCsvMatrix } from "./csv-reader.ts";
import {
  type ImportEntryKind,
  type ParsedStatement,
  type ParsedStatementRow,
  type StatementInput,
  type StatementPeriod,
  type TreasurySourceAdapter,
} from "./types.ts";
import {
  isStatementInterestCredit,
  normalizeStatementText,
  tryParseStatementAmountMinor,
  parseStatementPeriodDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;/gi, "'")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function classifyBancolombiaMovement(description: string, amountMinor: number): { kind: ImportEntryKind; slug: string } {
  const norm = normalizeStatementText(description);
  if (/\b(4\s*x\s*1[.,]?000|gmf|gravamen\s+movimiento)\b/.test(norm)) return { kind: "fee_or_tax", slug: "gmf" };
  if (isStatementInterestCredit(norm, amountMinor)) return { kind: "income", slug: "other_income" };
  if (/\b(cuota\s+de\s+manejo|intereses|comision)\b/.test(norm)) return { kind: "fee_or_tax", slug: "finance_charges" };
  if (amountMinor > 0) {
    if (/\b(nomina|salario|sueldo)\b/.test(norm)) return { kind: "income", slug: "salary" };
    return { kind: "income", slug: "other_income" };
  }
  return { kind: "expense", slug: "other" };
}

function extractHtmlTableRows(html: string): string[][] {
  const rows: string[][] = [];
  const trMatches = html.match(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi) ?? [];
  for (const tr of trMatches) {
    const cells: string[] = [];
    const tdMatches = tr.match(/<t[dh]\b[^>]*>[\s\S]*?<\/t[dh]>/gi) ?? [];
    for (const td of tdMatches) {
      cells.push(decodeHtmlEntities(td));
    }
    if (cells.length > 0) rows.push(cells);
  }
  return rows;
}

const SUMMARY_LABELS = /^(saldo (?:anterior|inicial|final|actual)|nuevo saldo|total (?:abonos|cargos))\s*:?\s*(.*)$/;

function findBalances(grid: readonly string[][]) {
  let opening: number | null = null;
  let closing: number | null = null;
  for (const [index, row] of grid.entries()) {
    row.forEach((cell, column) => {
      const match = normalizeStatementText(cell).match(SUMMARY_LABELS);
      if (!match) return;
      const [, label, trailing] = match;
      let value: number | null = tryParseStatementAmountMinor(trailing);
      const next = row.slice(column + 1).filter(Boolean)[0];
      if (value === null && next !== undefined) value = tryParseStatementAmountMinor(next);
      if (value === null) value = tryParseStatementAmountMinor(grid[index + 1]?.[column] ?? "");
      if (label === "saldo anterior" || label === "saldo inicial") opening ??= value;
      if (label === "saldo actual" || label === "saldo final" || label === "nuevo saldo") closing ??= value;
    });
    if (opening !== null && closing !== null) break;
  }
  return { opening, closing };
}

function readPeriod(grid: readonly string[][]): StatementPeriod | null {
  for (const [index, row] of grid.entries()) {
    const startCol = row.findIndex((cell) => /^desde\s*:?$/i.test(cell.trim()));
    const endCol = row.findIndex((cell) => /^hasta\s*:?$/i.test(cell.trim()));
    const values = grid[index + 1];
    if (startCol < 0 || endCol < 0 || !values) continue;
    const period = resolveStatementPeriod(values[startCol] ?? "", values[endCol] ?? "");
    if (period) return period;
  }

  const text = grid.flat().join(" ").replace(/\s+/g, " ");
  const start = text.match(/\bdesde\s*:?\s*(\d{4}\/\d{1,2}\/\d{1,2})\b/i)?.[1];
  const end = text.match(/\bhasta\s*:?\s*(\d{4}\/\d{1,2}\/\d{1,2})\b/i)?.[1];
  return start && end ? resolveStatementPeriod(start, end) : null;
}

export const bancolombiaXlsAdapter: TreasurySourceAdapter = {
  id: "bancolombia-xls",
  label: "Bancolombia (XLS / XLSX / CSV)",
  formats: ["xls", "csv"],

  detect(input: StatementInput): boolean {
    if (input.format !== "xls" && input.format !== "csv") return false;
    if (input.spreadsheetRows) {
      return input.spreadsheetRows.some((row) => {
        const headings = new Set(row.map((cell) => normalizeStatementText(cell).replace(/\s*:\s*$/, "")));
        return ["saldo anterior", "total abonos", "total cargos", "saldo actual"].every((heading) => headings.has(heading)) ||
          ["fecha", "descripcion", "sucursal", "dcto.", "valor", "saldo"].every((heading) => headings.has(heading)) ||
          headings.has("fin estado de cuenta");
      });
    }
    if (input.filename.toLowerCase().includes("bancolombia")) return true;
    const norm = normalizeStatementText(input.text ?? "");
    return /\bbancolombia\b/.test(norm) ||
      (/\bfecha\b/.test(norm) && /\bdescripcion\b/.test(norm) && /\bvalor\b/.test(norm));
  },

  parse(input: StatementInput): ParsedStatement {
    const text = input.text ?? "";
    const grid = input.spreadsheetRows ??
      (/<table\b/i.test(text) ? extractHtmlTableRows(text) : parseCsvMatrix(text));
    const end = grid.findIndex((row) => row.some((cell) => /^fin estado de cuenta\b/.test(normalizeStatementText(cell))));
    const statementGrid = end < 0 ? grid : grid.slice(0, end);
    const period = readPeriod(statementGrid);
    const { opening, closing } = findBalances(statementGrid);

    const warnings: string[] = [];
    const rows: ParsedStatementRow[] = [];
    let columns: { date: number; description: number; value: number; balance: number } | null = null;
    for (const cells of statementGrid) {
      const headings = cells.map(normalizeStatementText);
      const date = headings.findIndex((cell) => /^fecha(?: |$)/.test(cell ?? ""));
      if (date >= 0) {
        const description = headings.findIndex((cell) => /descripcion|concepto/.test(cell ?? ""));
        const value = headings.findIndex((cell) => /^valor(?: |$)/.test(cell ?? ""));
        if (description >= 0 && value >= 0) {
          columns = { date, description, value, balance: headings.findIndex((cell) => cell?.includes("saldo")) };
        }
        continue;
      }
      if (!columns) continue;
      const bookingDate = parseStatementPeriodDate(cells[columns.date] ?? "", period);
      const description = cells[columns.description]?.trim();
      if (!bookingDate || !description) continue;

      const amountMinor = tryParseStatementAmountMinor(cells[columns.value] ?? "");
      if (amountMinor === null || amountMinor === 0) continue;
      const classified = classifyBancolombiaMovement(description, amountMinor);
      rows.push({
        bookingDate,
        description,
        amountMinor,
        rawBalanceMinor: tryParseStatementAmountMinor(cells[columns.balance] ?? ""),
        suggestedKind: classified.kind,
        suggestedCategorySlug: classified.slug,
      });
    }
    if (!columns) warnings.push("No se encontro la tabla de movimientos de Bancolombia.");

    const first = rows[0];
    const last = rows.at(-1);
    const dates = rows.map((row) => row.bookingDate).sort();
    const derivedOpening = first?.rawBalanceMinor == null ? null : first.rawBalanceMinor - first.amountMinor;
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: input.format,
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      openingBalanceMinor: opening ?? (Number.isSafeInteger(derivedOpening) ? derivedOpening : null),
      closingBalanceMinor: closing ?? last?.rawBalanceMinor ?? null,
      rows,
      warnings,
    };
  },
};
