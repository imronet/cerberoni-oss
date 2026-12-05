import {
  PDF_DATE,
  PDF_MONEY,
  groupPdfItemsByLine,
  pdfAmount,
  readPdfBalance,
  readPdfColumnBalance,
  readPdfPeriod,
} from "./pdf-reader.ts";
import { type ParsedStatementRow, type TreasurySourceAdapter } from "./types.ts";
import { normalizeStatementText, parseStatementPeriodDate } from "./parse-utils.ts";

const identifiedMovement = new RegExp(
  "^\\S+\\s+(" + PDF_DATE + ")\\s+" + PDF_DATE + "\\s+(.+?)\\s+((?=[+−-])" + PDF_MONEY + ")$",
  "i",
);
const movement = new RegExp("^(" + PDF_DATE + ")\\s+(.+?)\\s+(" + PDF_MONEY + ")(?:\\s+(" + PDF_MONEY + "))?$", "i");

export const luloPdfAdapter: TreasurySourceAdapter = {
  id: "lulo-pdf",
  label: "Lulo Bank (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = normalizeStatementText(groupPdfItemsByLine(input.pdfItems ?? []).map((line) => line.text).join(" "));
    return /\blulo\s*bank\b/.test(text);
  },

  parse(input) {
    const lines = groupPdfItemsByLine(input.pdfItems ?? []);
    const period = readPdfPeriod(lines.map((line) => line.text).join(" "));
    const rows: ParsedStatementRow[] = [];

    for (const line of lines) {
      if (readPdfPeriod(line.text)) continue;
      const match = line.text.match(identifiedMovement) ?? line.text.match(movement);
      if (!match) continue;
      const bookingDate = parseStatementPeriodDate(match[1], period);
      const description = match[2].trim();
      const amountMinor = pdfAmount(match[3]);
      if (!bookingDate || amountMinor === null || amountMinor === 0) continue;

      const isGmf = /\b(4x1000|gmf)\b/i.test(description);
      rows.push({
        bookingDate,
        description,
        amountMinor,
        rawBalanceMinor: match[4] ? pdfAmount(match[4]) : null,
        suggestedKind: isGmf ? "fee_or_tax" : amountMinor > 0 ? "income" : "expense",
        suggestedCategorySlug: isGmf ? "gmf" : amountMinor > 0 ? "other_income" : "other",
      });
    }

    const dates = rows.map((row) => row.bookingDate).sort();
    const openingLabel = /\bsaldo (?:anterior|inicial|al inicio (?:de|del) mes)\b/;
    const closingLabel = /\b(?:saldo al corte|saldo final|nuevo saldo)\b/;
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      openingBalanceMinor: readPdfColumnBalance(lines, openingLabel) ?? readPdfBalance(lines, openingLabel),
      closingBalanceMinor: readPdfColumnBalance(lines, closingLabel) ?? readPdfBalance(lines, closingLabel),
      rows,
      warnings: [],
    };
  },
};
