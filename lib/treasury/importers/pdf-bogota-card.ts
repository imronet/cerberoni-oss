import { addStatementDays, interestCharge, liabilityBalance, liabilityDelta, previousStatementMonth } from "./liability.ts";
import {
  PDF_MONEY,
  extractItemsInXBand,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfAmount,
  readPdfBalance,
  readPdfColumnValue,
  readPdfDatesBelow,
} from "./pdf-reader.ts";
import { type ParsedStatementRow, type PdfLine, type PdfTextItem, type TreasurySourceAdapter } from "./types.ts";
import { classifyStatementRow, normalizeStatementText, parseStatementDate } from "./parse-utils.ts";
import type { TreasuryCurrency } from "../ledger";

const cardDate = String.raw`\d{1,2}/\d{1,2}/\d{4}`;
const dateCell = new RegExp("^" + cardDate + "$");
const numberOrBlank = "(?:" + PDF_MONEY + "|[-–—])";
const movementWithDesc = new RegExp(
  "^\\w[\\w/-]*\\s+(.+?)\\s+(" + cardDate + ")\\s+(" + cardDate + ")\\s+(\\d+)\\s+(" + PDF_MONEY +
  ")(?:\\s+(?:[\\d.,]+\\s*%?|[-–—])\\s+(" + numberOrBlank + ")\\s+(\\d+|[-–—])\\s+(" + numberOrBlank + "))?$",
  "i",
);
const tailFieldsRe = new RegExp(
  "^(\\d+)\\s+(" + PDF_MONEY +
  ")(?:\\s+(?:[\\d.,]+\\s*%?|[-–—])\\s+(" + numberOrBlank + ")\\s+(\\d+|[-–—])\\s+(" + numberOrBlank + "))?$",
  "i",
);
const nonDescFragmentRe =
  /^(?:utilizaciones del periodo|comprobante\b|descripcion\b|fecha\b|pagina\s+\d+|fin movimientos\b|terminos\b|usd\b|eur\b)/;

interface ParsedCardAnchor {
  lineIndex: number;
  line: PdfLine;
  inlineDescription: string;
  transactionDate: string;
  processDate: string;
  term: string;
  amount: string;
  monthly?: string;
  remaining?: string;
  balance?: string;
  receiptItem?: PdfTextItem;
  txDateItem?: PdfTextItem;
}

function readDate(lines: PdfLine[], label: string): string | null {
  const heading = new RegExp("\\b" + label + "\\b");
  const inline = new RegExp(heading.source + "\\s*:?\\s*(" + cardDate + ")");
  for (const line of lines) {
    const raw = normalizeStatementText(line.text).match(inline)?.[1];
    if (raw) return parseStatementDate(raw);
  }
  return null;
}

function extractCardLast4(firstPage: readonly PdfLine[]): string | null {
  const parseLast4 = (raw: string): string | null => {
    const m = raw.match(/(?:[*\dxX][\s*-]*){4,24}/);
    if (!m) return null;
    const digits = m[0].replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : null;
  };

  for (const label of [/\btarjeta\s+numero\b/, /\bnumero\s+de\s+tarjeta\b/]) {
    const colVal = readPdfColumnValue(firstPage, label, parseLast4);
    if (colVal) return colVal;
    for (const [idx, line] of firstPage.entries()) {
      const norm = normalizeStatementText(line.text);
      const match = norm.match(label);
      if (!match || match.index === undefined) continue;
      const inline = parseLast4(line.text.slice(match.index + match[0].length));
      if (inline) return inline;
      const next = firstPage[idx + 1];
      if (next && next.page === line.page && line.y - next.y <= 20) {
        const below = parseLast4(next.text);
        if (below) return below;
      }
    }
  }
  return null;
}

function detectBillingCurrency(firstPage: readonly PdfLine[]): TreasuryCurrency {
  const summaryLines: string[] = [];
  for (const line of firstPage) {
    const norm = normalizeStatementText(line.text);
    if (/\butilizaciones del periodo\b/.test(norm)) break;
    summaryLines.push(norm);
  }
  const summaryText = summaryLines.join(" ");
  if (/\b(?:moneda\s*:?\s*usd|dolares|pago total\s*(?:en\s+)?(?:usd|dolares)|estado de cuenta\s+en\s+dolares|us\s*\$)\b/.test(summaryText)) {
    return "USD";
  }
  return "COP";
}

function parseAnchorLine(line: PdfLine, lineIndex: number): ParsedCardAnchor | null {
  const dateIndices = line.items.flatMap((item, index) => (dateCell.test(item.str.trim()) ? [index] : []));
  if (dateIndices.length >= 2) {
    const [txIdx, procIdx] = dateIndices;
    if (procIdx === txIdx + 1) {
      const receiptItem = txIdx >= 1 ? line.items[0] : undefined;
      const receipt = receiptItem?.str.trim() ?? "";
      const hasValidReceipt = !receiptItem || /^\d{1,12}$/.test(receipt) || /^\[num\]$/i.test(receipt);
      if (hasValidReceipt) {
        const inlineDescription =
          txIdx > 1 ? joinPdfTextItems(line.items.slice(1, txIdx)) : "";
        const tailStr = line.items
          .slice(procIdx + 1)
          .map((item) => item.str.trim())
          .join(" ");
        const tailMatch = tailStr.match(tailFieldsRe);
        if (tailMatch) {
          return {
            lineIndex,
            line,
            inlineDescription,
            transactionDate: line.items[txIdx].str.trim(),
            processDate: line.items[procIdx].str.trim(),
            term: tailMatch[1],
            amount: tailMatch[2],
            monthly: tailMatch[3],
            remaining: tailMatch[4],
            balance: tailMatch[5],
            receiptItem,
            txDateItem: line.items[txIdx],
          };
        }
      }
    }
  }

  const m = line.text.match(movementWithDesc);
  if (m) {
    return {
      lineIndex,
      line,
      inlineDescription: m[1].trim(),
      transactionDate: m[2],
      processDate: m[3],
      term: m[4],
      amount: m[5],
      monthly: m[6],
      remaining: m[7],
      balance: m[8],
    };
  }
  return null;
}

function readBillingSummary(rightColumn: PdfLine[]) {
  const totalHeading = rightColumn.findIndex((line) => /^pago total\b/.test(normalizeStatementText(line.text)));
  const lines = totalHeading < 0 ? rightColumn : rightColumn.slice(totalHeading);
  const opening = readPdfBalance(lines, /^saldo anterior\b/);
  const credits = readPdfBalance(lines, /^[-−]?\s*pagos y creditos\b/);
  const purchases = readPdfBalance(lines, /^\+?\s*compras\b/);
  const advances = readPdfBalance(lines, /^\+?\s*avances\b/);
  const currentInterest = readPdfBalance(lines, /^\+?\s*intereses corrientes\b(?:\s*\(\d+\))?/);
  const lateInterest = readPdfBalance(lines, /^\+?\s*intereses de mora\b(?:\s*\(\d+\))?/);
  const otherCharges = readPdfBalance(lines, /^\+?\s*otros cargos y debitos\b(?:\s*\(\d+\))?/);
  const closing = readPdfBalance(lines, /^=\s*pago total\b/) ?? readPdfBalance(lines, /^pago total\b/);
  const components = [opening, credits, purchases, advances, currentInterest, lateInterest, otherCharges];
  const complete = closing !== null && components.every((value): value is number => value !== null);
  const summaryDiff = complete
    ? Number(
        BigInt(closing) -
          components.reduce((sum, value, index) => sum + BigInt(index === 1 ? -Math.abs(value) : value), 0n),
      )
    : 0;
  const inconsistent = complete && summaryDiff !== 0;
  return { opening, closing, credits, purchases, advances, currentInterest, lateInterest, summaryDiff, inconsistent };
}

export const bogotaCardPdfAdapter: TreasurySourceAdapter = {
  id: "bogota-card-pdf",
  label: "Banco de Bogotá Credit Card (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = normalizeStatementText(groupPdfItemsByLine(input.pdfItems ?? []).map((line) => line.text).join(" "));
    return /\bextracto (?:de )?tarjeta cr\s*e\s*dito\b/.test(text) &&
      /\bpago total\b/.test(text) && /\bsaldo anterior\b/.test(text) && /\butilizaciones del periodo\b/.test(text) &&
      (/\bbanco\s*de\s*bogota\b/.test(text) || /\bcomprobante\b(?=.*\bplazo\b)(?=.*\bcuotas\b)/.test(text));
  },

  parse(input) {
    const items = input.pdfItems ?? [];
    const lines = groupPdfItemsByLine(items);
    const firstPage = lines.filter((line) => line.page === 1);
    const currency = detectBillingCurrency(firstPage);
    const accountHint = extractCardLast4(firstPage);
    const summary = readBillingSummary(groupPdfItemsByLine(items.filter((item) => item.page === 1 && item.x >= 225)));
    const [billingBelow, dueBelow] = readPdfDatesBelow(firstPage, /\bfecha (?:de )?facturacion\b/, 380, 25);
    const billingDate = readDate(firstPage, "fecha (?:de )?facturacion") ?? billingBelow ?? null;
    const paymentDueDate = readDate(firstPage, "fecha limite de pago") ?? dueBelow ?? null;
    const priorCutoff = billingDate ? previousStatementMonth(billingDate) : null;

    // Collect movement anchors up to FIN MOVIMIENTOS.
    const anchors: ParsedCardAnchor[] = [];
    let endIndex = lines.length;
    for (const [index, line] of lines.entries()) {
      if (!billingDate || !priorCutoff || /^fin movimientos\b/.test(normalizeStatementText(line.text))) {
        endIndex = index;
        break;
      }
      const parsed = parseAnchorLine(line, index);
      if (parsed) anchors.push(parsed);
    }

    const anchorIndexSet = new Set(anchors.map((a) => a.lineIndex));
    const rows: ParsedStatementRow[] = [];

    for (const [anchorIdx, anchor] of anchors.entries()) {
      const bookingDate = parseStatementDate(anchor.processDate);
      // The processing date determines which cycle first recognized the full original amount.
      if (!parseStatementDate(anchor.transactionDate) || !bookingDate || !billingDate || !priorCutoff) continue;
      if (bookingDate <= priorCutoff || bookingDate > billingDate) continue;

      const termNum = Number(anchor.term);
      const remainingNum = anchor.remaining && /^\d+$/.test(anchor.remaining) ? Number(anchor.remaining) : null;
      // Skip historical multi-installment rows already booked in an earlier cycle (Pendientes < Plazo - 1).
      // New multi-installment purchases have Pendientes === Plazo - 1 (or 00 if paid off immediately).
      if (termNum > 1 && remainingNum !== null && remainingNum > 0 && remainingNum < termNum - 1) continue;

      const original = pdfAmount(anchor.amount);
      if (!original) continue;

      let description = anchor.inlineDescription;
      if (!description) {
        // Vertically centered 2-line description (e.g. y=471 "ANULACION COMPRA MERCADO" + y=467 anchor + y=463 "PAGO*FC").
        const minX = anchor.receiptItem
          ? Math.max(anchor.receiptItem.x + (anchor.receiptItem.width ?? 22), 52)
          : 52;
        const maxX = anchor.txDateItem ? anchor.txDateItem.x - 2 : 190;
        const prevAnchor = anchors[anchorIdx - 1]?.line;
        const nextAnchor = anchors[anchorIdx + 1]?.line;
        const fragments: string[] = [];

        for (let i = 0; i < endIndex; i++) {
          if (anchorIndexSet.has(i)) continue;
          const candidate = lines[i];
          if (candidate.page !== anchor.line.page) continue;
          const dy = candidate.y - anchor.line.y;
          if (Math.abs(dy) > 7) continue;
          if (prevAnchor?.page === anchor.line.page && Math.abs(dy) >= Math.abs(candidate.y - prevAnchor.y)) continue;
          if (nextAnchor?.page === anchor.line.page && Math.abs(dy) > Math.abs(candidate.y - nextAnchor.y)) continue;
          const normCand = normalizeStatementText(candidate.text);
          if (nonDescFragmentRe.test(normCand) || /\b(?:usd|eur)\b/.test(normCand)) continue;
          if (candidate.items.some((item) => dateCell.test(item.str.trim()))) continue;
          const text = joinPdfTextItems(extractItemsInXBand(candidate.items, { min: minX, max: maxX }));
          if (text) fragments.push(text);
        }
        description = fragments.join(" ").replace(/\s+/g, " ").trim();
      }
      if (!description) continue;

      const text = normalizeStatementText(description);
      const monthlyMinor = anchor.monthly ? pdfAmount(anchor.monthly) : null;
      const balanceMinor = anchor.balance ? pdfAmount(anchor.balance) : null;
      const payment = /\b(?:pago\s+(?:t\.?\s*credito|tarjeta)|pago\s+(?:pse|recibido))\b/.test(text);
      const isCreditAdjustment = /\b(?:cashback|devolucion|reembolso|abono|anulacion|reverso|extorno|ajuste\s+interes\s+credito)\b/.test(text);
      const fee = !isCreditAdjustment && /\b(?:seg(?:uro)?\s+deud|comision|cuota\s+de\s+manejo|intereses?)\b/.test(text);
      const credit =
        payment ||
        original < 0 ||
        isCreditAdjustment ||
        (!fee && termNum === 0 && (monthlyMinor === null || monthlyMinor === 0) && (balanceMinor === null || balanceMinor === 0));
      const amountMinor = liabilityDelta(original, credit ? "credit" : "charge");
      const classification = payment
        ? { kind: "card_payment" as const, categorySlug: "card_payment" }
        : credit
          ? { kind: "income" as const, categorySlug: "other_income" }
          : fee
            ? { kind: "fee_or_tax" as const, categorySlug: "finance_charges" }
            : classifyStatementRow(description, amountMinor, true);
      rows.push({
        bookingDate,
        description,
        amountMinor,
        suggestedKind: classification.kind,
        suggestedCategorySlug: classification.categorySlug,
      });
    }

    let currentInterestRow: ParsedStatementRow | null = null;
    if (billingDate) {
      if (summary.currentInterest) {
        currentInterestRow = interestCharge(billingDate, "Intereses corrientes", summary.currentInterest);
        rows.push(currentInterestRow);
      }
      if (summary.lateInterest) {
        rows.push(interestCharge(billingDate, "Intereses de mora", summary.lateInterest));
      }
    }

    const openingBalanceMinor = liabilityBalance(summary.opening);
    const closingBalanceMinor = liabilityBalance(summary.closing);
    const warnings: string[] = [];
    let reconciledRounding = false;

    // Reconcile unitemized credit/reversal included in printed "- Pagos y Creditos" when itemized purchases match "+ Compras" 100%.
    if (
      summary.credits !== null &&
      summary.purchases !== null &&
      openingBalanceMinor !== null &&
      closingBalanceMinor !== null &&
      billingDate
    ) {
      const itemizedPurchasesMinor = rows
        .filter(
          (row) =>
            row.amountMinor < 0 &&
            row.suggestedKind !== "fee_or_tax" &&
            !/\bavance\b/.test(normalizeStatementText(row.description)),
        )
        .reduce((sum, row) => sum + Math.abs(row.amountMinor), 0);
      const itemizedPaymentsAndCreditsMinor = rows
        .filter(
          (row) =>
            row.amountMinor > 0 &&
            !/\bajuste\s+interes\s+credito\b/.test(normalizeStatementText(row.description)),
        )
        .reduce((sum, row) => sum + row.amountMinor, 0);
      const unitemizedCreditMinor = Math.abs(summary.credits) - itemizedPaymentsAndCreditsMinor;

      if (itemizedPurchasesMinor === Math.abs(summary.purchases) && unitemizedCreditMinor > 0) {
        const currentDelta = rows.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n);
        const remainingAfterCredit =
          BigInt(closingBalanceMinor) -
          (BigInt(openingBalanceMinor) + currentDelta + BigInt(unitemizedCreditMinor));
        if (remainingAfterCredit >= -200n && remainingAfterCredit <= 200n) {
          rows.push({
            bookingDate: billingDate,
            description: "Abono o reversión no detallada en extracto",
            amountMinor: unitemizedCreditMinor,
            suggestedKind: "income",
            suggestedCategorySlug: "other_income",
          });
          warnings.push(
            `Added unitemized credit/reversal (${(unitemizedCreditMinor / 100).toFixed(2)} COP) reported in Pagos y Créditos.`,
          );
        }
      }
    }

    // Reconcile Banco de Bogota's +/-1-2 COP integer-peso rounding on Intereses Corrientes / Pago Total.
    if (openingBalanceMinor !== null && closingBalanceMinor !== null && billingDate) {
      const sumDelta = rows.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n);
      const discrepancyMinor = Number(
        BigInt(closingBalanceMinor) - (BigInt(openingBalanceMinor) + sumDelta),
      );
      const hasInterestActivity =
        (summary.currentInterest !== null && summary.currentInterest > 0) ||
        rows.some((row) => /\bajuste\s+interes\s+credito\b/.test(normalizeStatementText(row.description)));

      if (discrepancyMinor !== 0 && Math.abs(discrepancyMinor) <= 200 && hasInterestActivity) {
        const formattedCop = `${discrepancyMinor > 0 ? "+" : ""}${(discrepancyMinor / 100).toFixed(2)}`;
        if (currentInterestRow && currentInterestRow.amountMinor + discrepancyMinor < 0) {
          currentInterestRow.amountMinor += discrepancyMinor;
          warnings.push(`Adjusted Intereses corrientes by ${formattedCop} COP for statement peso rounding.`);
        } else {
          rows.push({
            bookingDate: billingDate,
            description: "Redondeo intereses extracto",
            amountMinor: discrepancyMinor,
            suggestedKind: "fee_or_tax",
            suggestedCategorySlug: "finance_charges",
          });
          warnings.push(`Reconciled ${formattedCop} COP statement interest rounding.`);
        }
        reconciledRounding = true;
      }
    }

    if (summary.inconsistent && !(reconciledRounding && Math.abs(summary.summaryDiff) <= 200)) {
      warnings.push("The printed credit card summary does not reconcile.");
    }

    return {
      adapterId: this.id,
      adapterLabel: this.label,
      expectedAccountType: "liability_credit_card",
      sourceFormat: "pdf",
      currency,
      accountHint,
      periodStart: priorCutoff ? addStatementDays(priorCutoff, 1) : null,
      periodEnd: billingDate,
      paymentDueDate,
      openingBalanceMinor,
      closingBalanceMinor,
      rows,
      warnings,
    };
  },
};
