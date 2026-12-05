import {
  PDF_DATE,
  PDF_SHORT_DATE,
  attachPdfCell,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfAmount,
  readPdfBalance,
  readPdfPeriod,
} from "./pdf-reader.ts";
import { type ParsedStatementRow, type PdfTextItem, type TreasurySourceAdapter } from "./types.ts";
import {
  classifyStatementRow,
  normalizeStatementText,
  parseStatementDate,
  parseStatementPeriodDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";

const detailsColumnX = 240;
const movementPrefix = /^(\d{2}\/\d{2})\s+([A-Z0-9]{4})\b\s+(.+)$/;
const usMagnitude = "\\$?\\s*(?:\\d{1,3}(?:,\\d{3})+|\\d+)\\.\\d{2}";
const usAmount = "(?:[-+−]\\s*)?" + usMagnitude + "|\\(" + usMagnitude + "\\)";
const endingAmounts = new RegExp("(?:^|\\s)(" + usAmount + ")\\s+(" + usAmount + ")$");
const movementEnd = /\b(?:fin movimientos|alcancias asociadas a tu cuenta)\b/;
const periodDate = "(" + PDF_DATE + "|" + PDF_SHORT_DATE + "|[a-z]+\\.?\\s+\\d{1,2}(?:\\s+\\d{4})?)";
const periodLabels = new RegExp("\\bdesde\\s*:?\\s*" + periodDate + "\\s+hasta\\s*:?\\s*" + periodDate + "\\b");

function readStatementLines(items: readonly PdfTextItem[]) {
  const lines = groupPdfItemsByLine(items, 2.5);
  const stop = lines.findIndex((line) => movementEnd.test(normalizeStatementText(line.text)));
  return stop < 0 ? lines : lines.slice(0, stop);
}

export const bogotaSavingsPdfAdapter: TreasurySourceAdapter = {
  id: "bogota-savings-pdf",
  label: "Banco de Bogotá (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = normalizeStatementText(groupPdfItemsByLine(input.pdfItems ?? [], 2.5).map((line) => line.text).join(" "));
    const savingsTitle = /\bextracto (?:de )?cuenta (?:de )?ahorros\b/.test(text);
    const savingsSummary = /\bsaldo inicial\s*:/.test(text) &&
      /\btotal\s+4\s*x\s*1[.,]?000\s+gmf\s*:/.test(text) &&
      /\bsaldo final\s*:/.test(text);
    return savingsTitle || savingsSummary;
  },

  filterFallbackPdfItems(items) {
    return readStatementLines(items).flatMap((line) => line.items);
  },

  parse(input) {
    const statementLines = readStatementLines(input.pdfItems ?? []);
    const text = normalizeStatementText(statementLines.map((line) => line.text).join(" "));
    const headerYear = statementLines
      .map((line) => normalizeStatementText(line.text).match(/\bfecha(?: de)? extracto\b.*?\b((?:19|20)\d{2}|2100)\b/)?.[1])
      .find(Boolean);
    const fullDate = text.match(/\b\d{1,2}\/\d{1,2}\/(\d{4})\b/);
    const year = Number(headerYear ?? fullDate?.[1]) || undefined;
    const bounds = text.match(periodLabels);
    const period = (bounds ? resolveStatementPeriod(bounds[1], bounds[2], year) : null) ?? readPdfPeriod(text, year);
    const rows: ParsedStatementRow[] = [];

    for (let index = 0; index < statementLines.length; index++) {
      const line = statementLines[index];
      const amounts = line.text.match(endingAmounts);
      if (!amounts || amounts.index === undefined) continue;
      const left = joinPdfTextItems(line.items.filter((item) => item.x < detailsColumnX));
      const match = left.replace(endingAmounts, "").trimEnd().match(movementPrefix);
      if (!match) continue;

      const bookingDate = period ? parseStatementPeriodDate(match[1], period) : parseStatementDate(match[1], year);
      const amountMinor = pdfAmount(amounts[1]);
      const rawBalanceMinor = pdfAmount(amounts[2]);
      if (!bookingDate || amountMinor === null || amountMinor === 0 || rawBalanceMinor === null) continue;

      const description = attachPdfCell(statementLines, line, { min: 80, max: detailsColumnX }, {
        alignment: "top",
        maxOffset: Infinity,
        startIndex: index,
        baselineText: match[3],
        continueBelow(next, preceding) {
          const gap = preceding.y - next.y;
          return gap >= 4 && gap <= 12 && next.items[0].x >= 80 && next.items[0].x <= 130 &&
            next.items.every((item) => item.x < detailsColumnX) && !endingAmounts.test(next.text) &&
            !/^(?:\d{2}\/\d{2}\b|pagina\b|saldo\b|totales?\b)/.test(normalizeStatementText(next.text));
        },
      });

      const classification = match[2] === "GT09"
        ? { kind: "fee_or_tax" as const, categorySlug: "gmf" }
        : classifyStatementRow(description, amountMinor);
      rows.push({
        bookingDate, description, amountMinor, rawBalanceMinor,
        suggestedKind: classification.kind, suggestedCategorySlug: classification.categorySlug,
      });
    }

    const dates = rows.map((row) => row.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      openingBalanceMinor: readPdfBalance(statementLines, /\bsaldo inicial\b/),
      closingBalanceMinor: readPdfBalance(statementLines, /\bsaldo final\b/),
      rows,
      warnings: [],
    };
  },
};
