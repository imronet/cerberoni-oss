import { liabilityBalance, liabilityDelta } from "./liability.ts";
import {
  PDF_MONEY,
  groupPdfItemsByLine,
  pdfAmount,
  readPdfBalance,
  readPdfDatesBelow,
} from "./pdf-reader.ts";
import { type LoanPaymentBreakdown, type PdfLine, type TreasurySourceAdapter } from "./types.ts";
import { normalizeStatementText, parseStatementDate } from "./parse-utils.ts";

const itemizedCharges = new RegExp("^(.+?)\\s+(" + PDF_MONEY + ")$", "i");

function readCharges(lines: PdfLine[], totalMinor: number): LoanPaymentBreakdown["charges"] {
  const heading = lines.findIndex((line) => /\bdescripcion (?:de )?otros cargos\b/.test(normalizeStatementText(line.text)));
  if (heading < 0 || totalMinor === 0) return [];
  const rows: LoanPaymentBreakdown["charges"] = [];
  let total = 0n;
  for (const line of lines.slice(heading + 1)) {
    const match = line.text.match(itemizedCharges);
    if (!match && /^(?:valor|descripcion)$/i.test(line.text)) continue;
    if (!match) break;
    const amountMinor = pdfAmount(match[2]);
    if (amountMinor === null || amountMinor <= 0 || total + BigInt(amountMinor) > BigInt(totalMinor)) break;
    rows.push({ description: match[1], amountMinor });
    total += BigInt(amountMinor);
    if (total === BigInt(totalMinor)) break;
  }
  return rows;
}

export const bogotaLoanPdfAdapter: TreasurySourceAdapter = {
  id: "bogota-loan-pdf",
  label: "Banco de Bogotá Libre Destino (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = normalizeStatementText(groupPdfItemsByLine(input.pdfItems ?? []).map((line) => line.text).join(" "));
    return ["extracto libre destino", "detalle de pago anterior", "saldo a capital anterior", "abono a capital"]
      .every((label) => text.includes(label));
  },

  parse(input) {
    const firstPage = (input.pdfItems ?? []).filter((item) => item.page === 1);
    const lines = groupPdfItemsByLine(firstPage);
    const left = groupPdfItemsByLine(firstPage.filter((item) => item.x < 360));
    const priorPaymentHeading = left.findIndex((line) => /^detalle de pago anterior\b/.test(normalizeStatementText(line.text)));
    const details = left.slice(priorPaymentHeading + 1);
    const cutoff = /\bfecha de corte\b/;
    const inlineDate = lines.map((line) => normalizeStatementText(line.text)
      .match(/\bfecha de corte\b\s*:?\s*(\d{1,2}\/\d{1,2}\/\d{4})/)?.[1]).find(Boolean);
    const numberDate = lines.map((line) => normalizeStatementText(line.text)
      .match(/\bnro\.?\s*:?\s*(\d{4})(\d{2})(\d{2})(?=\d|[a-z])/)?.slice(1).join("-")).find(Boolean);
    const rightDates = readPdfDatesBelow(lines, cutoff, 300, 20);
    const cutoffBelow = rightDates.length > 1 ? rightDates.at(-1) : readPdfDatesBelow(lines, cutoff, 490, 20).at(-1);
    const bookingDate = cutoffBelow ?? (inlineDate ? parseStatementDate(inlineDate) : null) ??
      (numberDate ? parseStatementDate(numberDate) : null);
    const opening = readPdfBalance(details, /^saldo a capital anterior\b/);
    const closing = readPdfBalance(details, /^saldo a capital\b(?!\s+anterior)/);
    const paid = readPdfBalance(details, /^pago anterior\b/);
    const principal = readPdfBalance(details, /^abono a capital\b/);
    const interest = readPdfBalance(details, /^intereses corrientes\b/);
    const lateInterest = readPdfBalance(details, /^intereses de mora\b/);
    const charges = readPdfBalance(details, /^otros cargos\b/);
    const loanPayment: LoanPaymentBreakdown | undefined =
      paid !== null && principal !== null && interest !== null && lateInterest !== null && charges !== null
        ? {
          paidMinor: paid, principalMinor: principal, currentInterestMinor: interest, lateInterestMinor: lateInterest,
          otherChargesMinor: charges, charges: readCharges(details, charges),
        }
        : undefined;

    return {
      adapterId: this.id,
      adapterLabel: this.label,
      expectedAccountType: "liability_loan",
      sourceFormat: "pdf",
      periodStart: bookingDate,
      periodEnd: bookingDate,
      openingBalanceMinor: liabilityBalance(opening),
      closingBalanceMinor: liabilityBalance(closing),
      loanPayment,
      rows: bookingDate && loanPayment && loanPayment.principalMinor > 0 ? [{
        bookingDate,
        description: "Abono a capital",
        amountMinor: liabilityDelta(loanPayment.principalMinor, "credit"),
        suggestedKind: "transfer",
        suggestedCategorySlug: "transfer",
      }] : [],
      warnings: [],
    };
  },
};
