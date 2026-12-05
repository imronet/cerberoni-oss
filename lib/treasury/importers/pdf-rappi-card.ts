// Deterministic RappiCard (Davivienda S.A. / RappiPay) PDF credit card statement parser.

import { addStatementDays, interestCharge, liabilityBalance } from "./liability.ts";
import {
  PDF_DATE,
  PDF_MONEY,
  extractItemsInXBand,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfAmount,
  readPdfBalance,
  readPdfColumnValue,
  readPdfPeriod,
} from "./pdf-reader.ts";
import {
  type ParsedStatementRow,
  type PdfLine,
  type PdfTextItem,
  type StatementPeriod,
  type TreasurySourceAdapter,
} from "./types.ts";
import {
  classifyStatementRow,
  normalizeStatementText,
  parseStatementDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";

const isoDateRe = /\b(\d{4}-\d{2}-\d{2})\b/;
const anyMoneyRe = new RegExp(`(?<!\\S)(${PDF_MONEY})(?!\\S)`, "gi");
const onlyAmountRe = new RegExp(`^(?:${PDF_MONEY})$`, "i");
const installmentsRe = /\b(\d{1,3})\s*(?:de|\/)\s*(\d{1,3})\b/i;
const dateMatchRe = new RegExp(`(${PDF_DATE})`, "i");

const nonDataLineRe =
  /^(?:detalle de transacciones|tarjeta\s+fecha\b|fecha\s+descripcion\b|pagina\s+\d+|total\b|subtotal\b|resumen\b|tasas?\b|informacion\b|davivienda\b|rappipay\b|defensor\b|superintendencia\b)/;

function extractCardLast4(lines: readonly PdfLine[]): string | null {
  const extractDigits = (raw: string): string | null => {
    const m = raw.match(/(?:[*\dxX][\s*-]*){4,24}/);
    if (!m) return null;
    const digits = m[0].replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : null;
  };

  for (const label of [
    /\bnumero de tarjeta fisica\b/,
    /\bnumero de tarjeta virtual\b/,
    /\bnumero de tarjeta\b/,
  ]) {
    const colVal = readPdfColumnValue(lines, label, extractDigits);
    if (colVal) return colVal;
    for (const [idx, line] of lines.entries()) {
      const norm = normalizeStatementText(line.text);
      const match = norm.match(label);
      if (!match || match.index === undefined) continue;
      const tail = line.text.slice(match.index + match[0].length);
      const inline = extractDigits(tail);
      if (inline) return inline;
      const next = lines[idx + 1];
      if (next && next.page === line.page && line.y - next.y <= 20) {
        const below = extractDigits(next.text);
        if (below) return below;
      }
    }
  }
  return null;
}

function extractBilledPeriod(firstPage: readonly PdfLine[]): StatementPeriod | null {
  const fullNorm = normalizeStatementText(firstPage.map((line) => line.text).join(" "));
  const startMatches: string[] = [];
  const endMatches: string[] = [];

  for (const line of firstPage) {
    const norm = normalizeStatementText(line.text);
    const desde = norm.match(new RegExp(`\\bdesde\\s*:?\\s*(${PDF_DATE})`, "i"));
    if (desde) {
      const parsed = parseStatementDate(desde[1]);
      if (parsed) startMatches.push(parsed);
    }
    const hasta = norm.match(new RegExp(`\\bhasta\\s*:?\\s*(${PDF_DATE})`, "i"));
    if (hasta) {
      const parsed = parseStatementDate(hasta[1]);
      if (parsed) endMatches.push(parsed);
    }
  }

  if (startMatches.length && endMatches.length) {
    const resolved = resolveStatementPeriod(startMatches[0], endMatches[0]);
    if (resolved) return resolved;
  }

  const colStart = readPdfColumnValue(firstPage, /\bdesde\b/, parseStatementDate);
  const colEnd = readPdfColumnValue(firstPage, /\bhasta\b/, parseStatementDate);
  if (colStart && colEnd) {
    const resolved = resolveStatementPeriod(colStart, colEnd);
    if (resolved) return resolved;
  }

  return readPdfPeriod(fullNorm);
}

function extractPaymentDueDate(firstPage: readonly PdfLine[]): string | null {
  const label = /\b(?:fecha limite de pago|pague antes de|fecha maxima de pago)\b/;
  const colDate = readPdfColumnValue(firstPage, label, (raw) => {
    const m = raw.match(dateMatchRe);
    return m ? parseStatementDate(m[1]) : null;
  });
  if (colDate) return colDate;

  for (const [idx, line] of firstPage.entries()) {
    const norm = normalizeStatementText(line.text);
    const match = norm.match(label);
    if (!match || match.index === undefined) continue;
    const tail = norm.slice(match.index + match[0].length);
    const inline = tail.match(dateMatchRe);
    if (inline) {
      const parsed = parseStatementDate(inline[1]);
      if (parsed) return parsed;
    }
    const next = firstPage[idx + 1];
    if (next && next.page === line.page && line.y - next.y <= 22) {
      const below = normalizeStatementText(next.text).match(dateMatchRe);
      if (below) {
        const parsed = parseStatementDate(below[1]);
        if (parsed) return parsed;
      }
    }
  }
  return null;
}

function readDetallePagoTotal(items: readonly PdfTextItem[]) {
  const page1Items = items.filter((item) => item.page === 1);
  const page1Lines = groupPdfItemsByLine(page1Items);

  let headingX = 300;
  let headingY: number | null = null;
  for (const line of page1Lines) {
    if (!/\bdetalle pago total\b/.test(normalizeStatementText(line.text))) continue;
    const headingItem = line.items.find((item) =>
      /\bdetalle\b|\bpago total\b/.test(normalizeStatementText(item.str)) && item.x >= 250,
    );
    if (headingItem) {
      headingX = Math.max(280, headingItem.x - 15);
      headingY = line.y;
      break;
    }
    headingY = line.y;
    break;
  }

  // Strictly isolate the right-column Detalle pago total block (x >= 300 / headingX)
  // so the Cashback block above and Detalle pago minimo on the left can never bleed in.
  const rightLines = groupPdfItemsByLine(page1Items.filter((item) => item.x >= headingX));
  const blockLines: PdfLine[] = [];
  for (const line of rightLines) {
    if (headingY !== null && line.y > headingY + 3) continue;
    const norm = normalizeStatementText(line.text);
    if (/\bdetalle de transacciones\b/.test(norm)) break;
    blockLines.push(line);
  }

  const openingRaw = readPdfBalance(blockLines, /\bsaldo periodo anterior\b/);
  const consumosMes = readPdfBalance(blockLines, /\bconsumos del mes\b/);
  const currentInterest = readPdfBalance(blockLines, /\bintereses corrientes\b/);
  const lateInterest = readPdfBalance(blockLines, /\bintereses de mora\b/);
  const otherCharges = readPdfBalance(blockLines, /\botros cargos\b/);
  const closingRaw = readPdfBalance(blockLines, /^(?:=\s*)?(?:pago total|total a pagar)\b/);

  return {
    openingRaw,
    closingRaw,
    consumosMes,
    currentInterest,
    lateInterest,
    otherCharges,
  };
}

interface TableColumns {
  dateX: number;
  descMinX: number;
  descMaxX: number;
  valorMinX: number;
}

function detectTableColumns(line: PdfLine): TableColumns | null {
  const norm = normalizeStatementText(line.text);
  if (!/\bfecha\b/.test(norm) || !/\bdescripcion\b/.test(norm) || !/\bvalor\b/.test(norm)) return null;
  const findItem = (re: RegExp) => line.items.find((item) => re.test(normalizeStatementText(item.str)));
  const fecha = findItem(/^fecha\b/);
  const desc = findItem(/^descripcion\b/);
  const valor = findItem(/^valor\b/);
  if (!fecha || !desc || !valor || fecha.x >= desc.x || desc.x >= valor.x) return null;
  return {
    dateX: fecha.x,
    descMinX: desc.x - 10,
    descMaxX: valor.x - 10,
    valorMinX: valor.x - 10,
  };
}

interface ParsedRappiTx {
  orderIndex: number;
  row: ParsedStatementRow;
  isRediferido: boolean;
  isOtherChargeItemized: boolean;
  isFarPrePeriod: boolean;
  isLagPaidOffCandidate: boolean;
}

const itemizedOtherChargeRe =
  /\b(?:costo\s+transaccional|4\s*x\s*1[.,]?000|gmf|comision|reexpedicion|cuota\s+de\s+manejo|seguro|otros?\s+cargos?)\b/;

function parseTransactions(
  lines: readonly PdfLine[],
  period: StatementPeriod | null,
): ParsedRappiTx[] {
  const tableStartIndex = lines.findIndex((line) => {
    const norm = normalizeStatementText(line.text);
    return /\bdetalle de transacciones\b/.test(norm) || detectTableColumns(line) !== null;
  });
  if (tableStartIndex < 0) return [];

  let columns: TableColumns | null = null;
  const tableLines: PdfLine[] = [];
  for (let i = tableStartIndex; i < lines.length; i++) {
    const line = lines[i];
    const detected = detectTableColumns(line);
    if (detected) {
      columns = detected;
      continue;
    }
    const norm = normalizeStatementText(line.text);
    if (nonDataLineRe.test(norm)) continue;
    tableLines.push(line);
  }

  interface Anchor {
    index: number;
    line: PdfLine;
    bookingDate: string;
    dateItem: PdfTextItem;
    isDashCard: boolean;
    valorRaw: number;
    capitalFacturado: number | null;
    valorX: number;
    cuotas: { current: number; total: number } | null;
    cuotasIsNA: boolean;
  }

  const anchors: Anchor[] = [];
  for (const [index, line] of tableLines.entries()) {
    const dateItem = line.items.find((item) => isoDateRe.test(item.str) && item.x < 220);
    if (!dateItem) continue;
    const dateMatch = dateItem.str.match(isoDateRe);
    if (!dateMatch) continue;
    const bookingDate = parseStatementDate(dateMatch[1]);
    if (!bookingDate) continue;

    const cardText = joinPdfTextItems(line.items.filter((item) => item.x < dateItem.x - 2)).trim();
    const isDashCard = cardText === "-" || cardText === "–" || cardText === "—";

    // Collect items strictly to the right of dateItem to find Valor transaccion, Capital facturado, and Cuotas.
    const rightItems = line.items.filter((item) => item.x > dateItem.x + 2);
    if (!rightItems.length) continue;

    const minValorX = columns ? columns.valorMinX : dateItem.x + 60;
    const moneyValues: Array<{ value: number; x: number }> = [];

    for (const item of rightItems) {
      if (item.x < minValorX && !columns) {
        if (!/[$]/.test(item.str)) continue;
      } else if (columns && item.x < columns.valorMinX) {
        continue;
      }
      if (onlyAmountRe.test(item.str.trim())) {
        const parsed = pdfAmount(item.str);
        if (parsed !== null) {
          moneyValues.push({ value: parsed, x: item.x });
        }
      }
    }

    let valorRaw: number | null = moneyValues[0]?.value ?? null;
    let valorX = moneyValues[0]?.x ?? Infinity;
    let capitalFacturado: number | null = moneyValues[1]?.value ?? null;

    // Handle split sign/currency items (e.g., "$-" and "600.000,00" or "$" and "19.100,00")
    if (valorRaw === null) {
      const rightText = joinPdfTextItems(
        columns ? rightItems.filter((item) => item.x >= columns.valorMinX) : rightItems,
      );
      const moneyMatches = [...rightText.matchAll(anyMoneyRe)];
      const parsedMatches: number[] = [];
      for (const m of moneyMatches) {
        if (!columns && !/[$]/.test(m[1])) continue;
        const parsed = pdfAmount(m[1]);
        if (parsed !== null) parsedMatches.push(parsed);
      }
      if (parsedMatches.length > 0) {
        valorRaw = parsedMatches[0];
        capitalFacturado = parsedMatches[1] ?? null;
        const anchorItem = rightItems.find((it) =>
          (columns ? it.x >= columns.valorMinX : it.x >= dateItem.x + 60) && /[$-\d]/.test(it.str),
        );
        valorX = anchorItem?.x ?? (columns?.valorMinX ?? dateItem.x + 120);
      }
    }

    if (valorRaw === null || valorRaw === 0) continue;

    const afterValorText = joinPdfTextItems(rightItems.filter((item) => item.x >= valorX));
    const cuotasMatch = afterValorText.match(installmentsRe);
    const cuotas = cuotasMatch
      ? { current: Number(cuotasMatch[1]), total: Number(cuotasMatch[2]) }
      : null;
    const cuotasIsNA = /\bn\s*\/\s*a\b/i.test(afterValorText);

    anchors.push({
      index,
      line,
      bookingDate,
      dateItem,
      isDashCard,
      valorRaw,
      capitalFacturado,
      valorX,
      cuotas,
      cuotasIsNA,
    });
  }

  const prePeriodCutoff = period ? addStatementDays(period.start, -1) : null;
  const parsedRows: ParsedRappiTx[] = [];
  for (const [anchorIdx, anchor] of anchors.entries()) {
    const descMinX = columns
      ? columns.descMinX
      : anchor.dateItem.x + (anchor.dateItem.width ?? 42) + 2;
    const descMaxX = columns ? columns.descMaxX : anchor.valorX - 6;
    const prevAnchor = anchors[anchorIdx - 1]?.line;
    const nextAnchor = anchors[anchorIdx + 1]?.line;

    const descParts: string[] = [];
    for (const candidate of tableLines) {
      if (candidate.page !== anchor.line.page) continue;
      const dy = candidate.y - anchor.line.y;
      if (Math.abs(dy) > 14) continue;
      if (candidate !== anchor.line) {
        if (isoDateRe.test(candidate.text)) continue;
        if (prevAnchor?.page === anchor.line.page && Math.abs(dy) >= Math.abs(candidate.y - prevAnchor.y)) continue;
        if (nextAnchor?.page === anchor.line.page && Math.abs(dy) > Math.abs(candidate.y - nextAnchor.y)) continue;
        const hasOutsideItems = candidate.items.some(
          (item) => item.x < descMinX - 8 || item.x >= descMaxX + 8,
        );
        if (hasOutsideItems) continue;
      }
      const bandItems =
        candidate === anchor.line
          ? candidate.items.filter(
              (item) =>
                item !== anchor.dateItem &&
                item.x > anchor.dateItem.x + 2 &&
                item.x >= descMinX - 4 &&
                item.x < descMaxX,
            )
          : extractItemsInXBand(candidate.items, { min: descMinX - 4, max: descMaxX });
      const text = joinPdfTextItems(bandItems);
      if (text) descParts.push(text);
    }

    const description = descParts.join(" ").replace(/\s+/g, " ").trim();
    if (!description) continue;

    const normDesc = normalizeStatementText(description);
    const isRediferido = /\b(?:ajuste\s+compra\s+rediferido|rediferido)\b/.test(normDesc);
    const isAjusteCompra = /\bajuste\s+compra\b/.test(normDesc);

    // Skip historical multi-installment and paid-off pre-period rows:
    // - Any installment X de N with X > 1 was already billed in cycle 1.
    // - Pre-period rows that are rediferido, AJUSTE COMPRA carryovers, or N > 1 are historical.
    // - Rows dated exactly 1 day before periodStart with Capital facturado === 0 or Cuotas = N/A
    //   may be single-installment purchases paid off mid-cycle before cut-off: keep as reconciliation
    //   candidates rather than dropping unconditionally.
    if (anchor.cuotas && anchor.cuotas.current > 1) continue;
    let isLagPaidOffCandidate = false;
    if (period && anchor.bookingDate < period.start) {
      if (isRediferido || isAjusteCompra) continue;
      if (anchor.cuotas && anchor.cuotas.total > 1) continue;
      const isPaidOffPrePeriod = anchor.cuotasIsNA || anchor.capitalFacturado === 0;
      if (isPaidOffPrePeriod) {
        if (prePeriodCutoff && anchor.bookingDate === prePeriodCutoff) {
          isLagPaidOffCandidate = true;
        } else {
          continue;
        }
      }
    }

    // Liability sign convention: positive Valor transaccion = outflow (-), negative = inflow (+).
    const amountMinor = -anchor.valorRaw;
    const isPayment = amountMinor > 0 && /\b(?:pago|abono)\b/.test(normDesc);
    const isGmf = /\b(?:gmf|4\s*x\s*1[.,]?000)\b/.test(normDesc);
    const isOtherChargeItemized =
      amountMinor < 0 && (anchor.isDashCard || itemizedOtherChargeRe.test(normDesc));
    const isFee =
      amountMinor < 0 &&
      (isOtherChargeItemized || /\bintereses?\b/.test(normDesc));

    const classification = isPayment
      ? { kind: "card_payment" as const, categorySlug: "card_payment" }
      : amountMinor > 0
        ? { kind: "income" as const, categorySlug: "other_income" }
        : isFee
          ? { kind: "fee_or_tax" as const, categorySlug: isGmf ? "gmf" : "finance_charges" }
          : classifyStatementRow(description, amountMinor, true);

    const isFarPrePeriod = Boolean(prePeriodCutoff && anchor.bookingDate < prePeriodCutoff);

    parsedRows.push({
      orderIndex: parsedRows.length,
      row: {
        bookingDate: anchor.bookingDate,
        description,
        amountMinor,
        suggestedKind: classification.kind,
        suggestedCategorySlug: classification.categorySlug,
      },
      isRediferido,
      isOtherChargeItemized,
      isFarPrePeriod,
      isLagPaidOffCandidate,
    });
  }

  return parsedRows;
}

export const rappiCardPdfAdapter: TreasurySourceAdapter = {
  id: "rappi-card-pdf",
  label: "RappiCard (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf" || !input.pdfItems?.length) return false;
    const text = normalizeStatementText(
      groupPdfItemsByLine(input.pdfItems).map((line) => line.text).join(" "),
    );
    return (
      /\bextracto de tarjeta de credito\b/.test(text) &&
      /\b(?:rappicard|rappipay|rappicard\.co)\b/.test(text)
    );
  },

  parse(input) {
    const items = input.pdfItems ?? [];
    const lines = groupPdfItemsByLine(items);
    const firstPage = lines.filter((line) => line.page === 1);
    const period = extractBilledPeriod(firstPage);
    const paymentDueDate = extractPaymentDueDate(firstPage);
    const accountHint = extractCardLast4(firstPage);
    const summary = readDetallePagoTotal(items);

    const openingBalanceMinor = liabilityBalance(summary.openingRaw);
    const closingBalanceMinor = liabilityBalance(summary.closingRaw);
    const parsedTxs = parseTransactions(lines, period);
    const farPrePeriodTxs = parsedTxs.filter((entry) => entry.isFarPrePeriod);
    const lagPaidOffTxs = parsedTxs.filter((entry) => entry.isLagPaidOffCandidate);
    const primaryTxs = parsedTxs.filter((entry) => !entry.isFarPrePeriod && !entry.isLagPaidOffCandidate);
    const summaryRows: ParsedStatementRow[] = [];
    let rows: ParsedStatementRow[] = primaryTxs.map((entry) => entry.row);

    const endDate = period?.end ?? rows.map((r) => r.bookingDate).sort().at(-1) ?? null;
    if (endDate) {
      if (
        summary.currentInterest &&
        summary.currentInterest > 0 &&
        !rows.some((r) => /\bintereses?\s+corrientes?\b/.test(normalizeStatementText(r.description)))
      ) {
        summaryRows.push(interestCharge(endDate, "Intereses corrientes", summary.currentInterest));
      }
      if (
        summary.lateInterest &&
        summary.lateInterest > 0 &&
        !rows.some((r) => /\bintereses?\s+de\s+mora\b/.test(normalizeStatementText(r.description)))
      ) {
        summaryRows.push(interestCharge(endDate, "Intereses de mora", summary.lateInterest));
      }
      if (summary.otherCharges && summary.otherCharges > 0) {
        // Subtract already-itemized fee/tax rows (e.g. COSTO TRANSACCIONAL, 4 X 1000 SALDO FAVOR)
        // and emit a synthetic Otros cargos row ONLY for the remaining unitemized delta.
        const itemizedOtherChargesMinor = primaryTxs
          .filter((entry) => entry.isOtherChargeItemized)
          .reduce((sum, entry) => sum + Math.abs(entry.row.amountMinor), 0);
        const remainingOtherCharges = Math.abs(summary.otherCharges) - itemizedOtherChargesMinor;
        if (remainingOtherCharges > 0) {
          summaryRows.push(interestCharge(endDate, "Otros cargos", remainingOtherCharges));
        }
      }
    }
    rows = [...rows, ...summaryRows];

    if (openingBalanceMinor !== null && closingBalanceMinor !== null) {
      const calcDiscrepancy = (list: readonly ParsedStatementRow[]) => {
        const delta = list.reduce((sum, r) => sum + BigInt(r.amountMinor), 0n);
        return BigInt(closingBalanceMinor) - (BigInt(openingBalanceMinor) + delta);
      };
      const absBigInt = (n: bigint) => (n < 0n ? -n : n);
      const mergeOrdered = (extras: readonly ParsedRappiTx[], baseRows: readonly ParsedStatementRow[]) => {
        const kept = new Set<ParsedStatementRow>([...baseRows, ...extras.map((e) => e.row)]);
        const orderedTxRows = parsedTxs.filter((e) => kept.has(e.row)).map((e) => e.row);
        const tailRows = baseRows.filter((r) => !parsedTxs.some((e) => e.row === r));
        return [...orderedTxRows, ...tailRows];
      };

      // 1-day settlement-lag candidates (date === periodStart - 1 day, paid off mid-cycle with
      // Capital facturado = 0 or Cuotas = N/A): keep them when keeping them reconciles to $0
      // or strictly reduces abs(discrepancy).
      const baseDisc = calcDiscrepancy(rows);
      if (baseDisc !== 0n && lagPaidOffTxs.length > 0) {
        const withAllLag = mergeOrdered(lagPaidOffTxs, rows);
        const withAllLagDisc = calcDiscrepancy(withAllLag);
        if (withAllLagDisc === 0n) {
          rows = withAllLag;
        } else {
          let bestRows: ParsedStatementRow[] | null =
            absBigInt(withAllLagDisc) < absBigInt(baseDisc) ? withAllLag : null;
          let bestAbs = bestRows ? absBigInt(withAllLagDisc) : absBigInt(baseDisc);
          if (lagPaidOffTxs.length <= 12) {
            const totalMasks = 1 << lagPaidOffTxs.length;
            for (let mask = 1; mask < totalMasks; mask++) {
              let delta = 0n;
              for (let bit = 0; bit < lagPaidOffTxs.length; bit++) {
                if (mask & (1 << bit)) delta += BigInt(lagPaidOffTxs[bit].row.amountMinor);
              }
              const candDisc = baseDisc - delta;
              const candAbs = absBigInt(candDisc);
              if (candAbs < bestAbs) {
                const picked = lagPaidOffTxs.filter((_, bit) => Boolean(mask & (1 << bit)));
                bestRows = mergeOrdered(picked, rows);
                bestAbs = candAbs;
                if (candAbs === 0n) break;
              }
            }
          }
          if (bestRows) rows = bestRows;
        }
      }

      // If far pre-period 1-de-1 rows (date < periodStart - 1 day) are strictly required to reconcile, include them.
      if (calcDiscrepancy(rows) !== 0n && farPrePeriodTxs.length > 0) {
        const withFar = mergeOrdered(farPrePeriodTxs, rows);
        if (calcDiscrepancy(withFar) === 0n) {
          rows = withFar;
        }
      }

      // If remaining pre-period rows cause a discrepancy equal to a prefix of pre-period rows, drop that prefix.
      if (period && calcDiscrepancy(rows) !== 0n) {
        const prePeriodIndices = rows
          .map((r, idx) => (r.bookingDate < period.start ? idx : -1))
          .filter((idx) => idx >= 0);
        for (let count = 1; count <= prePeriodIndices.length; count++) {
          const dropSet = new Set(prePeriodIndices.slice(0, count));
          const candidate = rows.filter((_, idx) => !dropSet.has(idx));
          if (calcDiscrepancy(candidate) === 0n) {
            rows = candidate;
            break;
          }
        }
      }

      // If a same-period AJUSTE COMPRA REDIFERIDO restructuring row remained and removing it
      // yields exact $0 reconciliation against Pago total, drop the non-cash restructuring row.
      const rediferidoSet = new Set(parsedTxs.filter((e) => e.isRediferido).map((e) => e.row));
      if (rediferidoSet.size > 0 && calcDiscrepancy(rows) !== 0n) {
        const withoutRediferido = rows.filter((r) => !rediferidoSet.has(r));
        if (calcDiscrepancy(withoutRediferido) === 0n) {
          rows = withoutRediferido;
        }
      }
    }

    const dates = rows.map((r) => r.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      expectedAccountType: "liability_credit_card",
      sourceFormat: "pdf",
      currency: "COP",
      accountHint,
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      paymentDueDate,
      openingBalanceMinor,
      closingBalanceMinor,
      rows,
      warnings: [],
    };
  },
};
