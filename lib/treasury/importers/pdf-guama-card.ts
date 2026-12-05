import { addStatementDays, interestCharge, liabilityBalance, liabilityDelta } from "./liability.ts";
import {
  PDF_MONEY,
  extractItemsInXBand,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfAmount,
  readPdfBalance,
  readPdfColumnBalance,
} from "./pdf-reader.ts";
import { type ParsedStatementRow, type PdfLine, type TreasurySourceAdapter } from "./types.ts";
import {
  classifyStatementRow,
  normalizeStatementText,
  parseStatementDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";

const billedPeriod = /(\d{1,2}\s+[a-z]{3,}\.?,?\s+\d{4})\s*[-–—]\s*(\d{1,2}\s+[a-z]{3,}\.?,?\s+\d{4})/;
const dateCell = /^\d{1,2}\s+[a-z]{3}\.?\s+\d{4}$/i;
const amountCell = new RegExp("^(" + PDF_MONEY + ")(?=\\s|$)", "i");
const headerLineRe = /\bfecha\b.*\bdescripcion\b|\bvalor\s+cuota\b|\bcuotas\b.*\bintereses\b/;
const descBand = { min: 75, max: 160 };

function joinWrappedFragments(upper: string, lower: string): string {
  const cleanUpper = upper.trim();
  const cleanLower = lower.trim();
  if (!cleanUpper) return cleanLower;
  if (!cleanLower) return cleanUpper;

  // Hard character-wrapped merchant/domain names (e.g., "STEAMGAMES.C" + "OM 12345" -> "STEAMGAMES.COM 12345").
  const brokenDomainSuffix = /\.[A-Za-z0-9]{1,2}$/.test(cleanUpper) && /^[A-Za-z0-9]/.test(cleanLower);
  const trailingJoinPunct = /[*./-]$/.test(cleanUpper) && /^[A-Za-z0-9]/.test(cleanLower);
  const hardTokenWrap =
    !/\s/.test(cleanUpper) &&
    cleanUpper.length >= 10 &&
    /^[A-Za-z]{1,4}(?:\s|$)/.test(cleanLower);

  if (brokenDomainSuffix || trailingJoinPunct || hardTokenWrap) {
    return cleanUpper + cleanLower;
  }
  return `${cleanUpper} ${cleanLower}`;
}

export const guamaCardPdfAdapter: TreasurySourceAdapter = {
  id: "guama-card-pdf",
  label: "GuamaCard (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = normalizeStatementText(groupPdfItemsByLine(input.pdfItems ?? []).map((line) => line.text).join(" "));
    return ["resumen del periodo", "deuda del mes", "deuda de proximos meses", "periodo facturado", "pago minimo", "deuda total"]
      .every((label) => text.includes(label)) && /\b(?:tarjetas|cuota de manejo)\b/.test(text);
  },

  parse(input) {
    const items = input.pdfItems ?? [];
    const lines = groupPdfItemsByLine(items);
    const firstPage = lines.filter((line) => line.page === 1);
    const text = normalizeStatementText(firstPage.map((line) => line.text).join(" "));
    const range = text.match(billedPeriod);
    const period = range ? resolveStatementPeriod(range[1], range[2]) : null;
    const firstBookingDate = period ? addStatementDays(period.start, -3) : null;
    const closingLabel = /\bdeuda total\b/;
    const interestLabel = /\bintereses corrientes\b/;
    const closing = readPdfColumnBalance(firstPage, closingLabel) ?? readPdfBalance(firstPage, closingLabel);
    const interest = readPdfColumnBalance(firstPage, interestLabel) ?? readPdfBalance(firstPage, interestLabel);

    const anchors = lines.flatMap((line) =>
      line.items
        .filter((item) => item.x < 70 && dateCell.test(item.str.trim()))
        .map((dateItem) => ({ ...line, y: dateItem.y, dateItem })),
    );
    const anchorLineSet = new Set<PdfLine>(anchors.map((a) => lines.find((l) => l.page === a.page && Math.abs(l.y - a.y) <= 2.5)!).filter(Boolean));
    const claimedLines = new Set<PdfLine>();
    const rows: ParsedStatementRow[] = [];

    for (const [index, anchor] of anchors.entries()) {
      const bookingDate = parseStatementDate(anchor.dateItem.str);
      if (!period || !firstBookingDate || !bookingDate || bookingDate > period.end) continue;

      const baseline = items
        .filter((item) => item.page === anchor.page && Math.abs(item.y - anchor.y) <= 2.5)
        .sort((a, b) => a.x - b.x);
      const installmentText = joinPdfTextItems(baseline.filter((item) => item.x >= 220 && item.x <= 265));
      const installments = installmentText.match(/^(\d+)(?:\s*\/\s*\d+)?$/);

      const inlineDesc = joinPdfTextItems(extractItemsInXBand(baseline, descBand));
      const prevAnchor = anchors[index - 1];
      const nextAnchor = anchors[index + 1];

      let description = "";
      if (!inlineDesc) {
        // Vertically centered 2-line wrap (e.g., +5.5px above and -5.4px below anchor baseline).
        const centeredParts: string[] = [];
        for (const line of lines) {
          if (line.page !== anchor.page || anchorLineSet.has(line) || claimedLines.has(line)) continue;
          if (headerLineRe.test(normalizeStatementText(line.text))) continue;
          const dy = line.y - anchor.y;
          if (Math.abs(dy) > 8.5) continue;
          if (prevAnchor?.page === anchor.page && Math.abs(dy) >= Math.abs(line.y - prevAnchor.y)) continue;
          if (nextAnchor?.page === anchor.page && Math.abs(dy) > Math.abs(line.y - nextAnchor.y)) continue;
          const fragment = joinPdfTextItems(extractItemsInXBand(line.items, descBand));
          if (fragment) {
            centeredParts.push(fragment);
            claimedLines.add(line);
          }
        }
        description = centeredParts.join(" ").trim();
      } else {
        // Check for an upper continuation line <= 12px above the anchor (e.g., "STEAMGAMES.C" + "OM [NUM]").
        const upperFragments: string[] = [];
        for (const line of lines) {
          if (line.page !== anchor.page || anchorLineSet.has(line) || claimedLines.has(line)) continue;
          if (headerLineRe.test(normalizeStatementText(line.text))) continue;
          const dy = line.y - anchor.y;
          if (dy <= 2.5 || dy > 12.5) continue;
          if (prevAnchor?.page === anchor.page && line.y >= prevAnchor.y - 2.5) continue;
          // Ensure this upper line only carries description-column content (no dates or amounts).
          const hasNonDesc = line.items.some((item) => item.x < 70 || item.x >= 160);
          if (hasNonDesc) continue;
          const fragment = joinPdfTextItems(extractItemsInXBand(line.items, descBand));
          if (fragment) {
            upperFragments.push(fragment);
            claimedLines.add(line);
          }
        }
        description = upperFragments.length
          ? joinWrappedFragments(upperFragments.join(" "), inlineDesc)
          : inlineDesc;
      }

      // Deferred purchases enter the ledger in their original billing period.
      if (bookingDate < firstBookingDate && installments && Number(installments[1]) > 1) continue;
      if (!description) continue;

      const amountText = joinPdfTextItems(baseline.filter((item) => item.x >= 160 && item.x <= 215));
      const value = amountText.match(amountCell);
      if (!value) continue;
      const original = pdfAmount(value[1]);
      if (!original) continue;

      const norm = normalizeStatementText(description);
      const isPayment =
        /\b(?:pago\s+pse|debito\s+automatico)\b/.test(norm) ||
        (!installments && /^(?:pago|abono)\b/.test(norm));
      const amountMinor = liabilityDelta(original, isPayment ? "credit" : "charge");
      const classification = isPayment
        ? { kind: "card_payment" as const, categorySlug: "card_payment" }
        : classifyStatementRow(description, amountMinor, true);
      rows.push({
        bookingDate,
        description,
        amountMinor,
        suggestedKind: classification.kind,
        suggestedCategorySlug: classification.categorySlug,
      });
    }
    if (period && interest !== null && interest > 0) {
      rows.push(interestCharge(period.end, "Intereses corrientes", interest));
    }

    return {
      adapterId: this.id,
      adapterLabel: this.label,
      expectedAccountType: "liability_credit_card",
      sourceFormat: "pdf",
      currency: "COP",
      periodStart: period?.start ?? null,
      periodEnd: period?.end ?? null,
      openingBalanceMinor: null,
      closingBalanceMinor: liabilityBalance(closing),
      rows,
      warnings: [],
    };
  },
};
