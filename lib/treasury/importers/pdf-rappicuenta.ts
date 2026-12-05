// Deterministic RappiCuenta (RappiPay Compania de Financiamiento) PDF savings statement parser.
// Supports Layout A (Jan-Oct 2026) and Layout B (Nov 2026+ with Saldo total across bolsillos/bovedas).

import {
  PDF_DATE,
  PDF_MONEY,
  PDF_SHORT_DATE,
  extractItemsInXBand,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfAmount,
  readPdfBalance,
  readPdfColumnBalance,
  readPdfColumnValue,
  readPdfPeriod,
  readPdfRowAmounts,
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
  parseStatementPeriodDate,
  resolveStatementPeriod,
} from "./parse-utils.ts";

const onlyAmountRe = new RegExp(`^(?:${PDF_MONEY})$`, "i");
const leadingAmountRe = new RegExp(`^(${PDF_MONEY})(?=\\s|$)`, "i");
const endingAmountRe = new RegExp(`(?:^|\\s)(${PDF_MONEY})$`, "i");
const anyMoneyRe = new RegExp(`(?<!\\S)(${PDF_MONEY})(?!\\S)`, "gi");
const dateTokenRe = new RegExp(
  `^(${PDF_DATE}|${PDF_SHORT_DATE}|\\d{1,2}\\s+[a-z]{3,}\\.?)(?=\\s|$)`,
  "i",
);
const generatedDateRe = new RegExp(`generado el\\s*:?\\s*(${PDF_DATE})`, "i");
const periodRangeRe =
  /(?:\bperiodo\s*:?\s*)?(\d{1,2}\s+[a-z]{3,}\.?(?:\s+\d{4})?)\s*[-–—]\s*(\d{1,2}\s+[a-z]{3,}\.?(?:\s+\d{4})?)(?:\s*\(\d+\s+dias?\))?/i;

const summaryOrHeaderRe =
  /^(?:extracto\b|rappicuenta\b|rappipay\b|periodo\b|numero de cuenta\b|saldo\b|saldo\s+(?:anterior|final|total|disponible|en\s+bolsillos|en\s+bovedas|al\s+final)|deposito de garantia\b|total\b|movimientos\b|detalle\b|fecha\s+(?:descripcion|movimiento|concepto)\b|pagina\s+\d+|sin movimientos\b|no\s+(?:tienes|registra|hubo|se\s+registraron)\s+movimientos\b|superintendencia\b|vigilado\b)/;

function extractAccountLast4(lines: readonly PdfLine[]): string | null {
  const extractDigits = (raw: string): string | null => {
    const m = raw.match(/(?:[*\dxX][\s*-]*){4,24}/);
    if (!m) return null;
    const digits = m[0].replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : null;
  };
  const label = /\bnumero de cuenta\b/;
  const colVal = readPdfColumnValue(lines, label, extractDigits);
  if (colVal) return colVal;

  for (const [idx, line] of lines.entries()) {
    const norm = normalizeStatementText(line.text);
    const match = norm.match(label);
    if (!match || match.index === undefined) continue;
    const inline = extractDigits(line.text.slice(match.index + match[0].length));
    if (inline) return inline;
    const next = lines[idx + 1];
    if (next && next.page === line.page && line.y - next.y <= 22) {
      const below = extractDigits(next.text);
      if (below) return below;
    }
  }
  return null;
}

function extractPeriod(lines: readonly PdfLine[], fullNorm: string): StatementPeriod | null {
  const genMatch = fullNorm.match(generatedDateRe);
  const genDate = genMatch ? parseStatementDate(genMatch[1]) : null;
  const yearFallbackMatch = fullNorm.match(/\b(20\d{2})\b/);
  const refYear = genDate
    ? Number(genDate.slice(0, 4))
    : yearFallbackMatch
      ? Number(yearFallbackMatch[1])
      : undefined;

  for (const line of lines) {
    const norm = normalizeStatementText(line.text);
    const match = norm.match(periodRangeRe);
    if (!match) continue;
    const [, startRaw, endRaw] = match;
    const hasExplicitYear = /\b20\d{2}\b/.test(startRaw) || /\b20\d{2}\b/.test(endRaw);
    let targetYear = refYear;
    if (!hasExplicitYear && genDate && targetYear) {
      const candidateEnd = parseStatementDate(endRaw, targetYear);
      // A December statement generated in January of the next year belongs to year - 1.
      if (candidateEnd && candidateEnd > genDate) {
        targetYear -= 1;
      }
    }
    const resolved = resolveStatementPeriod(startRaw, endRaw, targetYear);
    if (resolved) return resolved;
  }

  return readPdfPeriod(fullNorm, refYear);
}

function readNearbyRightAmount(
  pageItems: readonly PdfTextItem[],
  lines: readonly PdfLine[],
  label: RegExp,
  maxDy = 6,
): number | null {
  for (const line of lines) {
    const norm = normalizeStatementText(line.text);
    const match = norm.match(label);
    if (!match || match.index === undefined) continue;

    // 1. Inline amount to the right of the label on the same PdfLine.
    const tail = norm.slice(match.index + match[0].length).replace(/^\s*:\s*/, "").trim();
    const inlineRaw = tail.match(leadingAmountRe)?.[1] ?? tail.match(endingAmountRe)?.[1];
    if (inlineRaw) {
      const minor = pdfAmount(inlineRaw);
      if (minor !== null) return minor;
    }

    // 2. Vertically offset amount on a nearby row (e.g., Layout A Saldo anterior at y=627
    //    with its amount at y=630 on the holder-name row at x >= 450).
    const labelItem =
      line.items.find((item) => label.test(normalizeStatementText(item.str))) ?? line.items[0];
    const labelRightX = labelItem ? labelItem.x + (labelItem.width ?? 40) : 0;

    const candidates = pageItems
      .filter(
        (item) =>
          item.page === line.page &&
          item.x > labelRightX &&
          Math.abs(item.y - line.y) <= maxDy &&
          onlyAmountRe.test(item.str.trim()),
      )
      .sort(
        (a, b) =>
          Math.abs(a.y - line.y) - Math.abs(b.y - line.y) ||
          b.x - a.x,
      );

    for (const candidate of candidates) {
      const minor = pdfAmount(candidate.str);
      if (minor !== null) return minor;
    }

    // Check joined items at x >= 420 within maxDy (handles split sign/currency items like "+" and "$168.31").
    const nearbyRight = pageItems.filter(
      (item) =>
        item.page === line.page &&
        item.x >= Math.max(420, labelRightX) &&
        Math.abs(item.y - line.y) <= maxDy,
    );
    if (nearbyRight.length) {
      const grouped = groupPdfItemsByLine(nearbyRight, 2).sort(
        (a, b) => Math.abs(a.y - line.y) - Math.abs(b.y - line.y),
      );
      for (const candidateLine of grouped) {
        if (onlyAmountRe.test(candidateLine.text.trim())) {
          const minor = pdfAmount(candidateLine.text);
          if (minor !== null) return minor;
        }
      }
    }
  }

  return readPdfBalance(lines, label) ?? readPdfColumnBalance(lines, label);
}

interface SplitColumns {
  dateMaxX: number;
  descBand: { min: number; max: number };
  debit?: { min: number; max: number };
  credit?: { min: number; max: number };
  amount?: { min: number; max: number };
  balance?: { min: number; max: number };
}

function detectTableHeader(line: PdfLine): SplitColumns | null {
  const norm = normalizeStatementText(line.text);
  if (!/\bfecha\b/.test(norm)) return null;
  const find = (re: RegExp) => line.items.find((item) => re.test(normalizeStatementText(item.str)));
  const fecha = find(/^fecha\b/);
  const desc = find(/^(?:descripcion|movimiento|concepto|detalle)\b/);
  if (!fecha || !desc || fecha.x >= desc.x) return null;

  const debit = find(/^(?:debitos?|egresos?|salidas?|cargos?)\b/);
  const credit = find(/^(?:creditos?|ingresos?|entradas?|abonos?)\b/);
  const amount = find(/^(?:valor|monto|importe)\b/);
  const balance = find(/^saldos?\b/);

  const firstMoney = [debit, credit, amount, balance]
    .filter((i): i is PdfTextItem => Boolean(i))
    .sort((a, b) => a.x - b.x)[0];
  if (!firstMoney || firstMoney.x <= desc.x) return null;

  const descBand = { min: desc.x - 10, max: firstMoney.x - 8 };
  const dateMaxX = desc.x - 4;

  if (debit && credit) {
    const left = debit.x < credit.x ? debit : credit;
    const right = debit.x < credit.x ? credit : debit;
    const mid = (left.x + right.x) / 2;
    const balMin = balance && balance.x > right.x ? (right.x + balance.x) / 2 : Infinity;
    return {
      dateMaxX,
      descBand,
      debit: debit === left ? { min: left.x - 20, max: mid } : { min: mid, max: balMin },
      credit: credit === left ? { min: left.x - 20, max: mid } : { min: mid, max: balMin },
      balance: balance && balance.x > right.x ? { min: balMin, max: Infinity } : undefined,
    };
  }

  if (amount) {
    const balMin = balance && balance.x > amount.x ? (amount.x + balance.x) / 2 : Infinity;
    return {
      dateMaxX,
      descBand,
      amount: { min: amount.x - 25, max: balMin },
      balance: balance && balance.x > amount.x ? { min: balMin, max: Infinity } : undefined,
    };
  }

  return null;
}

function parseMovements(
  lines: readonly PdfLine[],
  period: StatementPeriod | null,
  openingBalanceMinor: number | null,
): ParsedStatementRow[] {
  const rows: ParsedStatementRow[] = [];
  const fallbackYear = period ? Number(period.end.slice(0, 4)) : undefined;

  let columns: SplitColumns | null = null;
  let previousBalance = openingBalanceMinor;

  interface MovementAnchor {
    lineIndex: number;
    line: PdfLine;
    bookingDate: string;
    dateStr: string;
    descMinX: number;
    descMaxX: number;
    amountMinor: number;
    rawBalanceMinor: number | null;
  }

  const anchors: MovementAnchor[] = [];
  for (const [index, line] of lines.entries()) {
    const detected = detectTableHeader(line);
    if (detected) {
      columns = detected;
      continue;
    }

    const norm = normalizeStatementText(line.text);
    if (summaryOrHeaderRe.test(norm)) continue;
    if (generatedDateRe.test(norm) || periodRangeRe.test(norm)) continue;

    const dateMatch = line.text.match(dateTokenRe);
    if (!dateMatch) continue;
    const bookingDate =
      parseStatementPeriodDate(dateMatch[1], period) ??
      parseStatementDate(dateMatch[1], fallbackYear);
    if (!bookingDate) continue;

    let amountMinor: number | null = null;
    let rawBalanceMinor: number | null = null;
    let descMinX = columns?.descBand.min ?? 110;
    let descMaxX = columns?.descBand.max ?? 400;
    let amountItem: PdfTextItem | undefined;

    if (columns && (columns.debit || columns.credit)) {
      const resolved = readPdfRowAmounts(line.items, columns, previousBalance);
      amountMinor = resolved.amountMinor;
      rawBalanceMinor = resolved.rawBalanceMinor;
    } else {
      // Identify the amount strictly as the rightmost monetary token on the row (x >= 380)
      // so right-aligned 6-7 digit amounts (e.g. x=503) are never skipped or leaked into description.
      const rightMoneyItems = line.items.filter(
        (item) => item.x >= 380 && onlyAmountRe.test(item.str.trim()) && pdfAmount(item.str) !== null,
      );
      amountItem = rightMoneyItems.at(-1);

      if (amountItem) {
        amountMinor = pdfAmount(amountItem.str);
        const prevMoney = rightMoneyItems.length >= 2 ? rightMoneyItems[rightMoneyItems.length - 2] : undefined;
        if (columns?.balance && prevMoney) {
          rawBalanceMinor = amountMinor;
          amountItem = prevMoney;
          amountMinor = pdfAmount(prevMoney.str);
        }
        const rawAmtStr = amountItem.str.trim();
        const explicitlySigned = /^[+\-−(]|[-−]$/.test(rawAmtStr.replace(/^[$€£\s]+/, ""));
        if (!explicitlySigned && amountMinor !== null && amountMinor > 0) {
          if (previousBalance !== null && rawBalanceMinor !== null) {
            if (previousBalance - amountMinor === rawBalanceMinor) amountMinor = -amountMinor;
          } else {
            const leftDesc = normalizeStatementText(
              joinPdfTextItems(line.items.filter((item) => item !== amountItem && item.x < amountItem!.x - 10)),
            );
            const isInflow =
              /\b(?:rendimiento|interes|abono|recibid|ingreso|consignacion|deposito|cashback|reembolso|devolucion)\b/.test(
                leftDesc,
              );
            if (!isInflow) amountMinor = -amountMinor;
          }
        }
        descMaxX = amountItem.x - 10;
        const dateItem = line.items[0];
        if (!columns) {
          descMinX = dateItem ? Math.max(110, dateItem.x + (dateItem.width ?? 45) + 2) : 110;
        }
      } else {
        const rest = line.text.slice(dateMatch[0].length).trim();
        const moneyTokens = [...rest.matchAll(anyMoneyRe)].filter((m) => pdfAmount(m[1]) !== null);
        if (!moneyTokens.length) continue;

        const firstToken = moneyTokens[0];
        const secondToken = moneyTokens[1];
        const parsedAmount = pdfAmount(firstToken[1]);
        if (parsedAmount === null) continue;
        amountMinor = parsedAmount;
        rawBalanceMinor = secondToken ? pdfAmount(secondToken[1]) : null;

        const explicitlySigned = /^[+\-−(]|[-−]$/.test(firstToken[1].replace(/^[$€£\s]+/, ""));
        if (!explicitlySigned && amountMinor > 0) {
          if (previousBalance !== null && rawBalanceMinor !== null) {
            if (previousBalance - amountMinor === rawBalanceMinor) amountMinor = -amountMinor;
          } else {
            const restDesc = normalizeStatementText(rest.slice(0, firstToken.index));
            const isInflow =
              /\b(?:rendimiento|interes|abono|recibid|ingreso|consignacion|deposito|cashback|reembolso|devolucion)\b/.test(
                restDesc,
              );
            if (!isInflow) amountMinor = -amountMinor;
          }
        }

        const dateItem = line.items[0];
        descMinX = dateItem ? dateItem.x + (dateItem.width ?? 45) + 2 : 85;
        const moneyItem = line.items.find(
          (item) => item.x > descMinX && onlyAmountRe.test(item.str.trim()),
        );
        if (moneyItem) {
          amountItem = moneyItem;
          descMaxX = moneyItem.x - 10;
        }
      }
    }

    if (amountMinor === null || amountMinor === 0) continue;
    if (rawBalanceMinor !== null) previousBalance = rawBalanceMinor;
    else if (previousBalance !== null) previousBalance += amountMinor;

    anchors.push({
      lineIndex: index,
      line,
      bookingDate,
      dateStr: dateMatch[1],
      descMinX,
      descMaxX,
      amountMinor,
      rawBalanceMinor,
    });
  }

  for (const [anchorIdx, anchor] of anchors.entries()) {
    const nextAnchor = anchors[anchorIdx + 1];
    let description = "";
    const descItems = anchor.line.items.filter(
      (item) =>
        item.x >= anchor.descMinX &&
        item.x < anchor.descMaxX &&
        !onlyAmountRe.test(item.str.trim()),
    );
    if (descItems.length) {
      description = joinPdfTextItems(descItems);
    } else if (columns) {
      description = joinPdfTextItems(extractItemsInXBand(anchor.line.items, columns.descBand));
    } else {
      const rest = anchor.line.text.slice(anchor.dateStr.length).trim();
      const firstMoney = rest.match(anyMoneyRe);
      const cutIdx = firstMoney ? rest.indexOf(firstMoney[0]) : rest.length;
      description = rest.slice(0, cutIdx).trim();
    }

    // Append wrapped description lines strictly below the anchor inside the description band.
    const parts = description ? [description] : [];
    for (let i = anchor.lineIndex + 1; i < lines.length; i++) {
      const next = lines[i];
      if (next.page !== anchor.line.page) break;
      if (nextAnchor && i >= nextAnchor.lineIndex) break;
      if (anchor.line.y - next.y > 16) break;
      const normNext = normalizeStatementText(next.text);
      if (summaryOrHeaderRe.test(normNext) || dateTokenRe.test(next.text)) break;
      if ([...next.text.matchAll(anyMoneyRe)].some((m) => pdfAmount(m[1]) !== null)) break;
      const inBand = next.items.every(
        (item) => item.x >= anchor.descMinX - 10 && item.x < anchor.descMaxX + 8,
      );
      if (!inBand) break;
      const text = joinPdfTextItems(next.items);
      if (text) parts.push(text);
    }

    const fullDescription = parts.join(" ").replace(/\s+/g, " ").trim();
    if (!fullDescription) continue;

    const classification = classifyStatementRow(fullDescription, anchor.amountMinor, false);
    rows.push({
      bookingDate: anchor.bookingDate,
      description: fullDescription,
      amountMinor: anchor.amountMinor,
      rawBalanceMinor: anchor.rawBalanceMinor,
      suggestedKind: classification.kind,
      suggestedCategorySlug: classification.categorySlug,
    });
  }

  return rows;
}

export const rappiCuentaPdfAdapter: TreasurySourceAdapter = {
  id: "rappicuenta-pdf",
  label: "RappiCuenta (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf" || !input.pdfItems?.length) return false;
    const text = normalizeStatementText(
      groupPdfItemsByLine(input.pdfItems).map((line) => line.text).join(" "),
    );
    if (/\bextracto de tarjeta de credito\b/.test(text)) return false;
    if (/\bextracto de tu rappicuenta\b/.test(text)) return true;
    return (
      /\brappicuenta\b/.test(text) &&
      /\b(?:cuenta de ahorros|rappipay\s+compania\s+de\s+financiamiento|saldo al final del periodo|saldo en bolsillos)\b/.test(
        text,
      )
    );
  },

  parse(input) {
    const items = input.pdfItems ?? [];
    const lines = groupPdfItemsByLine(items);
    const firstPageItems = items.filter((item) => item.page === 1);
    const firstPageLines = lines.filter((line) => line.page === 1);
    const fullNorm = normalizeStatementText(lines.map((line) => line.text).join(" "));

    const period = extractPeriod(firstPageLines, fullNorm);
    const accountHint = extractAccountLast4(firstPageLines);

    const openingBalanceMinor = readNearbyRightAmount(
      firstPageItems,
      firstPageLines,
      /\bsaldo anterior\b/,
      6,
    );

    // Layout B (Nov 2026+): prefer Saldo total under Saldo al final del periodo
    // (equals Saldo disponible + bolsillos + bovedas + deposito de garantia).
    const closingHeadingIdx = firstPageLines.findIndex((line) =>
      /\bsaldo al final del periodo\b/.test(normalizeStatementText(line.text)),
    );
    const closingScopeLines =
      closingHeadingIdx >= 0 ? firstPageLines.slice(closingHeadingIdx) : firstPageLines;

    const closingBalanceMinor =
      readNearbyRightAmount(firstPageItems, closingScopeLines, /\bsaldo total\b/, 6) ??
      readNearbyRightAmount(firstPageItems, firstPageLines, /\bsaldo final\b/, 6) ??
      readNearbyRightAmount(firstPageItems, firstPageLines, /\bsaldo al final del periodo\b/, 6);

    const rows = parseMovements(lines, period, openingBalanceMinor);
    const explicitNoActivity =
      /\b(?:sin movimientos|no (?:tienes|registra|hubo|se registraron) movimientos)\b/.test(fullNorm);
    const zeroActivity =
      rows.length === 0 &&
      (explicitNoActivity ||
        (openingBalanceMinor !== null &&
          closingBalanceMinor !== null &&
          openingBalanceMinor === closingBalanceMinor));

    const dates = rows.map((row) => row.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      currency: "COP",
      accountHint,
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      openingBalanceMinor,
      closingBalanceMinor,
      rows,
      warnings: [],
      noActivityReported: zeroActivity,
    };
  },
};
