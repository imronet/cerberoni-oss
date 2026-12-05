// Deterministic Nequi PDF statement parser (operates on PdfTextItem[] extracted in browser RAM).

import {
  type ImportEntryKind,
  type ParsedStatement,
  type ParsedStatementRow,
  type StatementInput,
  type StatementPeriod,
  type TreasurySourceAdapter,
} from "./types.ts";
import {
  normalizeStatementText,
  parseStatementDate,
  PDF_DATE,
  PDF_SHORT_DATE,
  resolveStatementPeriod,
} from "./parse-utils.ts";
import {
  groupPdfItemsByLine,
  PDF_MONEY,
  pdfAmount,
  readPdfBalance,
  readPdfPeriod,
} from "./pdf-reader.ts";

const datedLine = new RegExp(`^(?:${PDF_DATE}|${PDF_SHORT_DATE}|\\d{1,2}\\s+[a-z]{3}\\.?)\\b`, "i");
const otherBankHeaderIdentity =
  /\b(?:nu colombia|cuenta nu|nubank|tu dinero al inicio del mes|lulo\s*bank|banco de bogota|bancodebogota|global66|guamacard|rappicard|rappicuenta)\b/;
const nequiStatementHeader =
  /\b(?:extracto(?:\s+mensual)?\s+(?:de\s+(?:tu\s+cuenta\s+)?)?nequi|nequi\s*[-–—:]\s*(?:extracto|estado\s+de\s+cuenta|movimientos)|nequi\s+s\.?a\.?|estado\s+de\s+cuenta\s+(?:de\s+)?nequi|resumen\s+de\s+(?:tu\s+cuenta\s+)?nequi)\b/;
const nequiPeriodRe =
  /\bpara el periodo de\s*:?\s*(\d{4}[/-]\d{1,2}[/-]\d{1,2})\s+(?:a|al|hasta|-)\s+(\d{4}[/-]\d{1,2}[/-]\d{1,2})\b/;
const nonMovementRe =
  /^(?:saldo\b|retefuente\b|total\b|pagina\b|para el periodo\b|estado de cuenta\b|extracto\b|resumen\b|nequi\b|superintendencia\b|vigilado\b|fecha\s+descripcion\b)/;

function readNequiPeriod(fullNorm: string): StatementPeriod | null {
  const m = fullNorm.match(nequiPeriodRe);
  if (m) {
    const resolved = resolveStatementPeriod(m[1], m[2]);
    if (resolved) return resolved;
  }
  return readPdfPeriod(fullNorm);
}

export const nequiPdfAdapter: TreasurySourceAdapter = {
  id: "nequi-pdf",
  label: "Nequi (PDF)",
  formats: ["pdf"],

  detect(input: StatementInput): boolean {
    if (input.format !== "pdf" || !input.pdfItems?.length) return false;
    const lines = groupPdfItemsByLine(input.pdfItems);
    const fullText = normalizeStatementText(lines.map((line) => line.text).join(" "));

    const firstPageHeader = lines
      .filter((line) => line.page === 1)
      .slice(0, 14)
      .filter((line) => !datedLine.test(line.text.trim()))
      .map((line) => normalizeStatementText(line.text));
    const headerText = firstPageHeader.join(" ");

    // Only reject other banks when they own the page-1 header (never because of transfers or Nequi's Bancolombia footer).
    if (otherBankHeaderIdentity.test(headerText)) return false;
    if (/\bsucursal virtual personas\b/.test(headerText)) return false;
    if (/\bbancolombia\b/.test(headerText) && !/\bnequi\b/.test(fullText) && !nequiPeriodRe.test(fullText)) {
      return false;
    }

    if (nequiStatementHeader.test(fullText)) return true;

    // Official Nequi monthly PDFs (including image-logo layouts) carry "para el periodo de: YYYY/MM/DD a YYYY/MM/DD"
    // alongside Saldo anterior / Saldo actual (and often Retefuente).
    if (nequiPeriodRe.test(fullText) && /\bsaldo anterior\b/.test(fullText) && /\bsaldo actual\b/.test(fullText)) {
      return true;
    }

    return firstPageHeader.some(
      (line) =>
        /\bnequi\b/.test(line) &&
        !/\b(?:transferencia|envio|pago|recarga|abono)\s+(?:a|de|desde|por)\s+nequi\b/.test(line),
    );
  },

  parse(input: StatementInput): ParsedStatement {
    const items = input.pdfItems ?? [];
    const lines = groupPdfItemsByLine(items);
    const fullNorm = normalizeStatementText(lines.map((line) => line.text).join(" "));
    const period = readNequiPeriod(fullNorm);
    const rows: ParsedStatementRow[] = [];
    const warnings: string[] = [];

    const amountToken = "(" + PDF_MONEY + ")";
    const txRe = new RegExp(`^(${PDF_DATE})\\s+(.+?)\\s+${amountToken}(?:\\s+${amountToken})?$`, "i");
    const anyAmountRe = new RegExp(`(?<!\\S)(?:${PDF_MONEY})(?!\\S)`, "i");

    for (const [index, line] of lines.entries()) {
      const norm = normalizeStatementText(line.text);
      if (nequiPeriodRe.test(norm) || nonMovementRe.test(norm)) continue;

      const match = line.text.match(txRe);
      if (!match) continue;
      const bookingDate = parseStatementDate(match[1]);
      if (!bookingDate) continue;
      let description = match[2].trim();
      const amountMinor = pdfAmount(match[3]);
      if (amountMinor === null || amountMinor === 0) continue;
      const rawBalanceMinor = match[4] ? pdfAmount(match[4]) : null;

      // Preserve wrapped description lines directly below the transaction anchor.
      const next = lines[index + 1];
      if (
        next &&
        next.page === line.page &&
        line.y - next.y > 2 &&
        line.y - next.y <= 14 &&
        !datedLine.test(next.text.trim()) &&
        !nonMovementRe.test(normalizeStatementText(next.text)) &&
        !anyAmountRe.test(next.text) &&
        next.items.every((item) => item.x >= 80 && item.x < 340)
      ) {
        description = `${description} ${next.text.trim()}`.replace(/\s+/g, " ").trim();
      }

      const isGmf = /\b(4\s*x\s*1[.,]?000|gmf)\b/i.test(description);
      const suggestedKind: ImportEntryKind = isGmf ? "fee_or_tax" : amountMinor > 0 ? "income" : "expense";
      rows.push({
        bookingDate,
        description,
        amountMinor,
        rawBalanceMinor,
        suggestedKind,
        suggestedCategorySlug: isGmf ? "gmf" : amountMinor > 0 ? "other_income" : "other",
      });
    }

    // Parse "Saldo anterior" and "Saldo actual" strictly from the left summary column (x < 265) first
    // so "Retefuente $0.00" on the right half (x ~ 508) of the same line is never mistaken for Saldo actual.
    const leftSummaryLines = groupPdfItemsByLine(items.filter((item) => item.x < 265));
    const openingBalanceMinor =
      readPdfBalance(leftSummaryLines, /\bsaldo (?:anterior|inicial)\b/) ??
      readPdfBalance(lines, /\bsaldo (?:anterior|inicial)\b/);
    const closingBalanceMinor =
      readPdfBalance(leftSummaryLines, /\b(?:saldo actual|saldo final|nuevo saldo)\b/) ??
      readPdfBalance(lines, /\b(?:saldo actual|saldo final|nuevo saldo)\b/);

    const zeroActivity =
      rows.length === 0 &&
      openingBalanceMinor !== null &&
      closingBalanceMinor !== null &&
      openingBalanceMinor === closingBalanceMinor;

    const dates = rows.map((r) => r.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      currency: "COP",
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates[dates.length - 1] ?? null,
      openingBalanceMinor,
      closingBalanceMinor,
      rows,
      warnings,
      noActivityReported: zeroActivity,
    };
  },
};
