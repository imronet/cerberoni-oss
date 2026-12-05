// Cuenta Nu savings and Tarjeta Nu credit statements share the dated transaction layout.
import {
  PDF_DATE,
  PDF_MONEY,
  PDF_SHORT_DATE,
  groupPdfItemsByLine,
  pdfAmount,
  readPdfBalance,
  readPdfColumnBalance,
  readPdfPeriod,
} from "./pdf-reader.ts";
import {
  type ImportEntryKind,
  type ParsedStatementRow,
  type PdfLine,
  type StatementPeriod,
  type TreasurySourceAdapter,
} from "./types.ts";
import {
  normalizeStatementText,
  parseStatementDate,
  parseStatementPeriodDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";

const savingsOpening = /\btu dinero al inicio del mes\b/;
const savingsClosing = /\btu dinero a(?:l)? final del mes\b/;
const dateToken = PDF_DATE + "|" + PDF_SHORT_DATE + "|\\d{1,2}\\s+[a-z]{3}\\.?";
const movement = new RegExp("^(" + dateToken + ")\\s+(.+?)\\s+(" + PDF_MONEY + ")$", "i");
const gmf = /\b(?:4\s*x\s*1[.,]?000|gmf)\b/i;

// Compact Nu period headers: "01 - 31 ENE 2026", "Periodo: 01 - 30 SEP 2026", "01 DIC - 31 DIC 2026".
const compactSameMonthPeriodRe =
  /\b(\d{1,2})\s*[-–—]\s*(\d{1,2})\s+([a-z]{3,})\.?\s+(?:de\s+)?(20\d{2})\b/;
const compactCrossMonthPeriodRe =
  /\b(\d{1,2})\s+([a-z]{3,})\.?\s*[-–—]\s*(\d{1,2})\s+([a-z]{3,})\.?\s+(?:de\s+)?(20\d{2})\b/;

const savingsAdjustments = [
  {
    label: /\brendimiento total de tu cuenta\b/,
    canonicalDescription: "Rendimiento total de tu cuenta",
    dated: /\brendimientos?\b/,
    sign: 1,
    category: "other_income",
  },
  {
    label: /\bimpuesto (?:del )?4\s*x\s*1[.,]?000\b/,
    canonicalDescription: "Impuesto del 4x1000",
    dated: gmf,
    sign: -1,
    category: "gmf",
  },
  {
    label: /\bcostos? por retiros?\b/,
    canonicalDescription: "Costos por retiro",
    dated: /\b(?:costos?|comision) (?:por|de) retiros?\b/,
    sign: -1,
    category: "finance_charges",
  },
] as const;

function readCompactNuPeriod(text: string): StatementPeriod | null {
  const norm = normalizeStatementText(text);
  const sameMonth = norm.match(compactSameMonthPeriodRe);
  if (sameMonth) {
    const [, startDay, endDay, month, year] = sameMonth;
    const resolved = resolveStatementPeriod(`${startDay} ${month} ${year}`, `${endDay} ${month} ${year}`);
    if (resolved) return resolved;
  }
  const crossMonth = norm.match(compactCrossMonthPeriodRe);
  if (crossMonth) {
    const [, startDay, startMonth, endDay, endMonth, year] = crossMonth;
    const resolved = resolveStatementPeriod(
      `${startDay} ${startMonth} ${year}`,
      `${endDay} ${endMonth} ${year}`,
    );
    if (resolved) return resolved;
  }
  return null;
}

function readSavingsMonth(lines: readonly PdfLine[]): StatementPeriod | null {
  for (const line of lines) {
    const text = normalizeStatementText(line.text);
    const label = text.match(/^(?:(?:extracto|periodo|mes)(?: de(?:l)?)?\s*:?\s*)?([a-z]+)\.?\s+(?:de\s+)?(20\d{2})$/);
    if (!label) continue;
    const start = parseStatementDate("01 " + label[1] + " " + label[2]);
    if (!start) continue;
    const [year, month] = start.split("-").map(Number);
    const end = new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10);
    return { start, end };
  }
  return null;
}

export const nuPdfAdapter: TreasurySourceAdapter = {
  id: "nu-pdf",
  label: "Nu Colombia (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = normalizeStatementText(groupPdfItemsByLine(input.pdfItems ?? []).map((line) => line.text).join(" "));
    return /\b(?:nu colombia|nubank|deuda restante|cuenta nu|tu dinero al inicio del mes)\b/.test(text);
  },

  parse(input) {
    const lines = groupPdfItemsByLine(input.pdfItems ?? []);
    const fullText = normalizeStatementText(lines.map((line) => line.text).join(" "));
    const hasSavingsSummary = lines.some((line) => savingsOpening.test(normalizeStatementText(line.text)));
    const isCreditCard = !hasSavingsSummary && /\b(?:deuda restante|tarjeta de credito|cupo)\b/.test(fullText);
    const yearMatch = fullText.match(/\b(20\d{2})\b/);
    const fallbackYear = yearMatch ? Number(yearMatch[1]) : undefined;
    const period =
      readCompactNuPeriod(fullText) ??
      readPdfPeriod(fullText, fallbackYear) ??
      (isCreditCard ? null : readSavingsMonth(lines));
    const rows: ParsedStatementRow[] = [];

    for (const line of lines) {
      const text = line.text;
      // Attach installment or FX details to the preceding movement.
      if (/^(?:\u21AA|->)/.test(text)) {
        const subNote = text.replace(/^(?:\u21AA|->)\s*/, "").trim();
        const previous = rows.at(-1);
        if (previous && subNote) {
          previous.description = (previous.description + " (" + subNote + ")").slice(0, 240);
          previous.isSubRow = true;
        }
        continue;
      }
      if (readCompactNuPeriod(text) || readPdfPeriod(text, fallbackYear)) continue;
      const match = text.match(movement);
      if (!match) continue;
      const bookingDate = period
        ? parseStatementPeriodDate(match[1], period)
        : parseStatementDate(match[1], fallbackYear);
      const description = match[2].trim();
      const rawMinor = pdfAmount(match[3]);
      if (!bookingDate || rawMinor === null || rawMinor === 0) continue;

      const isPayment = /\b(pago\s+recibido|abono|pago\s+pse|pago\s+tarjeta)\b/i.test(description);
      const amountMinor = isCreditCard ? (isPayment ? Math.abs(rawMinor) : -rawMinor) : rawMinor;
      const isGmf = gmf.test(description);
      const isFee = isGmf || /\b(intereses?|cuota\s+de\s+manejo)\b/i.test(description);
      const suggestedKind: ImportEntryKind = isFee
        ? "fee_or_tax"
        : isCreditCard && amountMinor > 0
          ? "card_payment"
          : amountMinor > 0 ? "income" : "expense";
      rows.push({
        bookingDate,
        description,
        amountMinor,
        suggestedKind,
        suggestedCategorySlug: isFee
          ? (isGmf ? "gmf" : "finance_charges")
          : suggestedKind === "card_payment"
            ? "card_payment"
            : suggestedKind === "income" ? "other_income" : "other",
      });
    }

    const datesBeforeSynthetic = rows.map((row) => row.bookingDate).sort();
    const syntheticDate = period?.end ?? datesBeforeSynthetic.at(-1) ?? null;

    if (!isCreditCard && syntheticDate) {
      for (const { label, canonicalDescription, dated, sign, category } of savingsAdjustments) {
        if (rows.some((row) => dated.test(normalizeStatementText(row.description)))) continue;
        const amount = readPdfBalance(lines, label) ?? readPdfColumnBalance(lines, label);
        if (!amount) continue;
        rows.push({
          bookingDate: syntheticDate,
          description: canonicalDescription,
          amountMinor: sign * Math.abs(amount),
          suggestedKind: sign > 0 ? "income" : "fee_or_tax",
          suggestedCategorySlug: category,
        });
      }
    }

    const genericOpening = readPdfBalance(lines, /^(?:saldo (?:anterior|inicial)|deuda anterior)\b/);
    const debtRemaining = isCreditCard ? readPdfBalance(lines, /^deuda restante\b/) : null;
    const genericClosing = readPdfBalance(lines, /^(?:saldo final|total a pagar)\b/);
    const opening = isCreditCard
      ? genericOpening
      : readPdfBalance(lines, savingsOpening) ?? readPdfColumnBalance(lines, savingsOpening) ?? genericOpening;
    const closing = isCreditCard
      ? debtRemaining ?? genericClosing
      : readPdfBalance(lines, savingsClosing) ?? readPdfColumnBalance(lines, savingsClosing) ?? genericClosing;
    const dates = rows.map((row) => row.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: isCreditCard ? "Nu Colombia Tarjeta (PDF)" : "Cuenta Nu (PDF)",
      sourceFormat: "pdf",
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      openingBalanceMinor: opening === null ? null : isCreditCard ? -Math.abs(opening) : opening,
      closingBalanceMinor: closing === null ? null : isCreditCard ? -Math.abs(closing) : closing,
      closingLabel: debtRemaining === null ? undefined : "Deuda restante",
      expectedAccountType: isCreditCard ? "liability_credit_card" : undefined,
      rows,
      warnings: [],
    };
  },
};
