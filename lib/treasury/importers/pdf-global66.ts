import {
  classifyStatementRow,
  detectStatementCurrency,
  normalizeStatementText,
  parseStatementDate,
  resolveStatementAmounts,
  resolveStatementPeriod,
  tryParseStatementAmountMinor,
} from "./parse-utils.ts";
import {
  attachPdfCell,
  extractItemsInXBand,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfItemSeparator,
  readPdfBalance,
  readPdfColumnBalance,
  readPdfColumnValue,
  readPdfPeriod,
} from "./pdf-reader.ts";
import type { ParsedStatementRow, PdfLine, PdfTextItem, TreasurySourceAdapter } from "./types.ts";
import type { TreasuryCurrency } from "../ledger";

const exportTitle = /\bmovimientos de cuenta en (cop|usd|eur)\b/;
const currencyTitle = /\b(?:movimientos de cuenta|extracto mensual de movimientos|cuenta|disponible total)\s+en (cop|usd|eur)\b/;
const openingLabel = /^inicio de(?:l)? periodo\b/;
const closingLabel = /^final de(?:l)? periodo\b/;
const openingSummary = /\bsaldo (?:inicial|anterior|al inicio de(?:l)? periodo)\b/;
const closingSummary = /\bsaldo (?:final|actual|al final de(?:l)? periodo)\b/;
const emptyPlaceholderRe = /^[$€£\s\-–—−]*$/;
const timeTokenRe = /^(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/;
const dateFragmentRe = /\b(\d{4}[-/]\d{1,2}[-/]\d{1,2}|\d{1,2}[-/]\d{1,2}[-/]\d{2,4}|\d{1,2}[-/\s]+(?:ene|jan|feb|mar|abr|apr|may|jun|jul|ago|aug|sep|sept|oct|nov|dic|dec)[a-z]*\.?[-/\s]+\d{4})\b/i;

function statementText(lines: readonly PdfLine[]) {
  return normalizeStatementText(lines.map((line) => line.text).join(" "));
}

interface HeaderToken {
  text: string;
  x: number;
  width: number;
}

function coalesceHeaderTokens(items: readonly PdfTextItem[]): HeaderToken[] {
  const tokens: HeaderToken[] = [];
  for (const item of items) {
    const prev = tokens.at(-1);
    const prevItem = prev ? { str: prev.text, x: prev.x, y: item.y, width: prev.width, page: item.page } : null;
    if (prev && prevItem && pdfItemSeparator(prevItem, item) === "") {
      prev.text += item.str;
      prev.width = Math.max(prev.width, item.x + (item.width ?? 0) - prev.x);
    } else {
      tokens.push({ text: item.str, x: item.x, width: item.width ?? 0 });
    }
  }
  return tokens;
}

interface Global66Columns {
  dateMaxX: number;
  descBand: { min: number; max: number };
  movBand?: { min: number; max: number };
  debit?: { min: number; max: number; headerX: number };
  credit?: { min: number; max: number; headerX: number };
  amount?: { min: number; max: number; headerX: number };
  balance?: { min: number; max: number; headerX: number };
}

function amountBands(line: PdfLine): Global66Columns | null {
  const tokens = coalesceHeaderTokens(line.items);
  const heading = (pattern: RegExp) =>
    tokens.find((token) => pattern.test(normalizeStatementText(token.text)));
  const fecha = heading(/^fecha\b/);
  const desc = heading(/^(?:descripcion|detalle|concepto)\b/);
  const mov = heading(/^movimientos?\b/);
  const card = heading(/^tarjetas?\b/);
  const debit = heading(/^(?:debitos?|cargos?|egresos?)\b/);
  const credit = heading(/^(?:abonos?|creditos?|ingresos?)\b/);
  const amount = heading(/^(?:valor|monto|importe)\b/);
  const balance = heading(/^saldos?\b/);

  if (!fecha || !desc || fecha.x >= desc.x) return null;

  const afterDescItem = [mov, card, debit, credit, amount, balance]
    .filter((item): item is HeaderToken => Boolean(item && item.x > desc.x))
    .sort((a, b) => a.x - b.x)[0];
  if (!afterDescItem) return null;

  const dateMaxX = desc.x - 4;
  const descBand = { min: Math.min(desc.x - 10, (fecha.x + desc.x) / 2), max: afterDescItem.x - 4 };

  if (debit && credit && balance && debit.x < credit.x && credit.x < balance.x) {
    const debitStart = card?.x ?? mov?.x ?? descBand.max;
    // Right-aligned numeric columns (e.g. Cargo x=408 under header x=421, Abono x=472 under x=484, Saldo x=536 under x=550)
    // extend left of their headers, so anchor column separators near the right edge of each header.
    const debitMin = Math.min((debitStart + debit.x) / 2, debit.x - 30);
    const creditStart = Math.min((debit.x + credit.x) / 2, debit.x + (debit.width || 24) + 4);
    const balanceStart = Math.min((credit.x + balance.x) / 2, credit.x + (balance.width || 24) + 4);
    return {
      dateMaxX,
      descBand,
      movBand: mov ? { min: mov.x - 10, max: debitMin } : undefined,
      debit: { min: debitMin, max: creditStart, headerX: debit.x },
      credit: { min: creditStart, max: balanceStart, headerX: credit.x },
      balance: { min: balanceStart, max: Infinity, headerX: balance.x },
    };
  }

  if (debit && credit && debit.x < credit.x) {
    const debitStart = card?.x ?? mov?.x ?? descBand.max;
    const debitMin = Math.min((debitStart + debit.x) / 2, debit.x - 30);
    const creditStart = Math.min((debit.x + credit.x) / 2, debit.x + (debit.width || 24) + 4);
    return {
      dateMaxX,
      descBand,
      movBand: mov ? { min: mov.x - 10, max: debitMin } : undefined,
      debit: { min: debitMin, max: creditStart, headerX: debit.x },
      credit: { min: creditStart, max: Infinity, headerX: credit.x },
    };
  }

  if (amount) {
    const balStart = balance && balance.x > amount.x ? (amount.x + balance.x) / 2 : Infinity;
    const amtMin = Math.min((descBand.max + amount.x) / 2, amount.x - 30);
    return {
      dateMaxX,
      descBand,
      movBand: mov ? { min: mov.x - 10, max: amtMin } : undefined,
      amount: { min: amtMin, max: balStart, headerX: amount.x },
      balance: balance && balance.x > amount.x ? { min: balStart, max: Infinity, headerX: balance.x } : undefined,
    };
  }

  return null;
}

function parseDateFromBand(items: readonly PdfTextItem[], maxX: number): { date: string; item: PdfTextItem } | null {
  const bandItems = items.filter((item) => item.x < maxX);
  for (const item of bandItems) {
    const direct = parseStatementDate(item.str);
    if (direct) return { date: direct, item };
    const frag = item.str.match(dateFragmentRe);
    if (frag) {
      const parsed = parseStatementDate(frag[1]);
      if (parsed) return { date: parsed, item };
    }
  }
  if (bandItems.length > 1) {
    const joined = joinPdfTextItems(bandItems);
    const direct = parseStatementDate(joined);
    if (direct) return { date: direct, item: bandItems[0] };
    const frag = joined.match(dateFragmentRe);
    if (frag) {
      const parsed = parseStatementDate(frag[1]);
      if (parsed) return { date: parsed, item: bandItems[0] };
    }
  }
  return null;
}

interface MoneyToken {
  text: string;
  x: number;
  right: number | null;
}

function extractMoneyTokens(items: readonly PdfTextItem[], minX: number): MoneyToken[] {
  const candidates = items.filter((item) => item.x >= minX && !emptyPlaceholderRe.test(item.str));
  const merged: MoneyToken[] = [];
  for (const item of candidates) {
    const prev = merged.at(-1);
    const itemRight = item.width && item.width > 0 ? item.x + item.width : null;
    const gap = prev && prev.right !== null ? item.x - prev.right : Infinity;
    if (prev && gap >= -2 && gap <= 6 && /^[$€£+\-−]$/.test(prev.text.trim())) {
      prev.text = `${prev.text}${item.str}`;
      prev.right = itemRight ?? prev.right;
    } else {
      merged.push({ text: item.str.trim(), x: item.x, right: itemRight });
    }
  }
  return merged.filter((token) => tryParseStatementAmountMinor(token.text) !== null);
}

function readGlobalRowAmounts(
  items: readonly PdfTextItem[],
  columns: Global66Columns,
  previousBalance: number | null,
) {
  const numericMinX = columns.debit?.min ?? columns.amount?.min ?? Infinity;
  const tokens = extractMoneyTokens(items, numericMinX);

  let amount: string | undefined;
  let debit: string | undefined;
  let credit: string | undefined;
  let balance: string | undefined;

  for (const token of tokens) {
    if (columns.amount) {
      if (columns.balance && (token.x >= columns.balance.min || (token.right !== null && token.right >= columns.balance.headerX))) {
        balance = token.text;
      } else {
        amount = token.text;
      }
      continue;
    }
    if (columns.balance && (token.x >= columns.balance.min || (token.right !== null && token.right >= columns.balance.headerX))) {
      balance = token.text;
    } else if (columns.credit && (token.x >= columns.credit.min || (token.right !== null && token.right >= columns.credit.headerX))) {
      credit = token.text;
    } else if (columns.debit && token.x >= columns.debit.min) {
      debit = token.text;
    }
  }

  return resolveStatementAmounts({ amount, debit, credit, balance }, previousBalance);
}

function readLabeledDate(lines: readonly PdfLine[], label: RegExp): string | null {
  const col = readPdfColumnValue(lines, label, (raw) => {
    const direct = parseStatementDate(raw);
    if (direct) return direct;
    const frag = raw.match(dateFragmentRe);
    return frag ? parseStatementDate(frag[1]) : null;
  });
  if (col) return col;
  for (const line of lines) {
    const norm = normalizeStatementText(line.text);
    const m = norm.match(label);
    if (!m || m.index === undefined) continue;
    const tail = norm.slice(m.index + m[0].length);
    const frag = tail.match(dateFragmentRe);
    if (frag) {
      const parsed = parseStatementDate(frag[1]);
      if (parsed) return parsed;
    }
  }
  return null;
}

function readWideColumnBalance(lines: readonly PdfLine[], label: RegExp): number | null {
  for (const [lineIndex, line] of lines.entries()) {
    const tokens = coalesceHeaderTokens(line.items);
    for (const token of tokens) {
      const norm = normalizeStatementText(token.text);
      if (!label.test(norm)) continue;
      const minX = token.x - 40;
      const maxX = token.x + (token.width || 80) + 60;
      for (let nextIdx = lineIndex + 1; nextIdx < lines.length; nextIdx++) {
        const next = lines[nextIdx];
        if (next.page !== line.page || line.y - next.y > 32) break;
        if (line.y - next.y < 2) continue;
        const hits = extractItemsInXBand(next.items, { min: minX, max: maxX })
          .filter((item) => !emptyPlaceholderRe.test(item.str))
          .map((item) => ({ item, value: tryParseStatementAmountMinor(item.str) }))
          .filter((entry): entry is { item: PdfTextItem; value: number } => entry.value !== null)
          .sort((a, b) => Math.abs(a.item.x - token.x) - Math.abs(b.item.x - token.x));
        if (hits.length > 0) return hits[0].value;
      }
    }
  }
  return null;
}

function classification(description: string, amountMinor: number) {
  const normalized = normalizeStatementText(description);
  if (/\b(?:costo (?:de )?tipo de cambio|comision (?:de )?envio)\b/.test(normalized)) {
    return { kind: "fee_or_tax" as const, categorySlug: "finance_charges" };
  }
  if (/\bconversion de divisas\b/.test(normalized)) {
    return amountMinor > 0
      ? { kind: "income" as const, categorySlug: "other_income" }
      : { kind: "expense" as const, categorySlug: "other" };
  }
  return classifyStatementRow(description, amountMinor);
}

function readMovements(lines: readonly PdfLine[], openingBalanceMinor: number | null) {
  const rows: ParsedStatementRow[] = [];
  interface RowAnchor {
    index: number;
    line: PdfLine;
    columns: Global66Columns;
    tableStart: number;
    bookingDate: string;
    dateItem: PdfTextItem;
  }

  const anchors: RowAnchor[] = [];
  let columns: Global66Columns | null = null;
  let tableStart = 0;

  for (const [index, line] of lines.entries()) {
    const newColumns = amountBands(line);
    if (newColumns) {
      columns = newColumns;
      tableStart = index + 1;
      continue;
    }
    if (!columns) continue;
    const normLine = normalizeStatementText(line.text);
    if (/^(?:totales?|total\s+movimientos)\b/.test(normLine)) break;

    const dateHit = parseDateFromBand(line.items, columns.dateMaxX);
    if (!dateHit) {
      if (/\btotales?\b/.test(normLine)) break;
      continue;
    }
    anchors.push({
      index,
      line,
      columns,
      tableStart,
      bookingDate: dateHit.date,
      dateItem: dateHit.item,
    });
    tableStart = index + 1;
  }

  let previousBalance = openingBalanceMinor;
  let balanceMismatch = false;
  let maxRunningDiff = 0n;

  for (const [anchorIdx, anchor] of anchors.entries()) {
    const previousAnchor = anchors[anchorIdx - 1]?.line;
    const nextAnchor = anchors[anchorIdx + 1]?.line;
    const { amountMinor, rawBalanceMinor, balanceMatches } = readGlobalRowAmounts(
      anchor.line.items,
      anchor.columns,
      previousBalance,
    );

    const numericMinX = anchor.columns.debit?.min ?? anchor.columns.amount?.min ?? Infinity;
    const baselineDescItems = extractItemsInXBand(anchor.line.items, anchor.columns.descBand).filter(
      (item) => item !== anchor.dateItem && !timeTokenRe.test(item.str.trim()) && parseStatementDate(item.str) === null,
    );
    const baselineText = joinPdfTextItems(baselineDescItems);
    let description = attachPdfCell(lines, anchor.line, anchor.columns.descBand, {
      alignment: "center",
      maxOffset: 16,
      previousAnchor,
      nextAnchor,
      baselineText,
      startIndex: anchor.tableStart,
      continueBelow: (candidate) =>
        !/\btotales?\b/.test(normalizeStatementText(candidate.text)) &&
        !candidate.items.some((item) => item.x < anchor.columns.descBand.min - 4 || item.x >= numericMinX),
    });
    if (!description && anchor.columns.movBand) {
      description = joinPdfTextItems(extractItemsInXBand(anchor.line.items, anchor.columns.movBand));
    }

    if (previousBalance !== null && rawBalanceMinor !== null && amountMinor !== null) {
      const diff = BigInt(rawBalanceMinor) - (BigInt(previousBalance) + BigInt(amountMinor));
      const absDiff = diff < 0n ? -diff : diff;
      if (absDiff > maxRunningDiff) maxRunningDiff = absDiff;
    }

    if (rawBalanceMinor !== null) previousBalance = rawBalanceMinor;
    else if (amountMinor !== 0) previousBalance = null;
    if (!description || amountMinor === null || amountMinor === 0) continue;

    balanceMismatch ||= balanceMatches === false;
    const suggested = classification(description, amountMinor);
    rows.push({
      bookingDate: anchor.bookingDate,
      description,
      amountMinor,
      rawBalanceMinor,
      suggestedKind: suggested.kind,
      suggestedCategorySlug: suggested.categorySlug,
    });
  }
  return { rows, balanceMismatch, maxRunningDiff };
}

export const global66PdfAdapter: TreasurySourceAdapter = {
  id: "global66-pdf",
  label: "Global66 (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const text = statementText(groupPdfItemsByLine(input.pdfItems ?? [], 2.5));
    const hasBalances = /\binicio de(?:l)? periodo\b/.test(text) && /\bfinal de(?:l)? periodo\b/.test(text);
    const hasGlobalBrand = /\b(?:global\s*66|global\s+colombia\s+81)\b/.test(text);
    const hasGlobalColombia = /\bglobal\s+colombia\s+81\b/.test(text);
    const hasMonthlyTitle =
      /\bextracto mensual de movimientos\b/.test(text) ||
      (/\bextracto mensual\b/.test(text) && /\bmovimientos\b/.test(text));
    const hasTableHeaders =
      /\bfecha\b/.test(text) &&
      /\b(?:descripcion|detalle|concepto)\b/.test(text) &&
      /\b(?:cargos?|debitos?)\b/.test(text) &&
      /\b(?:abonos?|creditos?)\b/.test(text) &&
      /\bsaldos?\b/.test(text);
    // Monthly statements (both active and empty) carry EXTRACTO MENSUAL DE MOVIMIENTOS with either period balance labels or Global66 identity.
    if (hasMonthlyTitle && (hasBalances || hasGlobalBrand)) return true;
    if (hasGlobalColombia) return true;
    if (hasGlobalBrand && hasBalances && hasTableHeaders) return true;
    if (!hasBalances) return false;
    return exportTitle.test(text) && /\bperiodo consultado\s*:/.test(text) &&
      /\bdisponible total\s*:/.test(text) && /\bdetalle transacciones\s*:/.test(text);
  },

  parse(input) {
    const lines = groupPdfItemsByLine(input.pdfItems ?? [], 2.5);
    const text = statementText(lines);
    const explicitCurrency = text.match(currencyTitle)?.[1].toUpperCase() as TreasuryCurrency | undefined;
    const colombianDisclosure =
      /\b(?:numero de deposito|superintendencia financiera de colombia|global\s+colombia\s+81|global\s*66(?: colombia)? s\.?\s*a\.?\s+compania de financiamiento)\b/;
    const currency = explicitCurrency ?? detectStatementCurrency(text) ?? (colombianDisclosure.test(text) ? "COP" : undefined);
    const start = readLabeledDate(lines, /\bdesde\b/) ??
      readLabeledDate(lines, openingLabel);
    const end = readLabeledDate(lines, /\bhasta\b/) ??
      readLabeledDate(lines, closingLabel);
    const period = (start && end ? resolveStatementPeriod(start, end) : null) ?? readPdfPeriod(text);
    const openingBalanceMinor =
      readPdfColumnBalance(lines, openingSummary) ??
      readPdfBalance(lines, openingSummary) ??
      readPdfColumnBalance(lines, openingLabel) ??
      readPdfBalance(lines, openingLabel) ??
      readWideColumnBalance(lines, openingSummary) ??
      readWideColumnBalance(lines, openingLabel);
    const closingBalanceMinor =
      readPdfColumnBalance(lines, closingSummary) ??
      readPdfBalance(lines, closingSummary) ??
      readPdfColumnBalance(lines, closingLabel) ??
      readPdfBalance(lines, closingLabel) ??
      readWideColumnBalance(lines, closingSummary) ??
      readWideColumnBalance(lines, closingLabel);

    const { rows, balanceMismatch, maxRunningDiff } = readMovements(lines, openingBalanceMinor);
    const warnings: string[] = [];
    let reconciledRounding = false;

    // Global66 COP monthly statements print integer-rounded row amounts (e.g. $36,227) while
    // Totales / Final de periodo keeps exact centavos ($36,226.52). Reconcile within <= $1.00 per rounded row.
    if (currency === "COP" && openingBalanceMinor !== null && closingBalanceMinor !== null && rows.length > 0) {
      const sumDelta = rows.reduce((sum, row) => sum + BigInt(row.amountMinor), 0n);
      const discrepancy = BigInt(closingBalanceMinor) - (BigInt(openingBalanceMinor) + sumDelta);
      const discrepancyMinor = Number(discrepancy);
      const roundedRows = rows.filter((row) => row.amountMinor % 100 === 0);
      const maxTolerance = roundedRows.length * 100;
      const isCentavoRounding =
        discrepancyMinor !== 0 &&
        roundedRows.length > 0 &&
        Math.abs(discrepancyMinor) <= maxTolerance &&
        (discrepancyMinor % 100 !== 0 || Math.abs(discrepancyMinor) <= roundedRows.length * 50);

      if (isCentavoRounding) {
        const roundingDate = period?.end ?? rows.at(-1)!.bookingDate;
        rows.push({
          bookingDate: roundingDate,
          description: "Ajuste redondeo centavos Global66",
          amountMinor: discrepancyMinor,
          rawBalanceMinor: closingBalanceMinor,
          suggestedKind: discrepancyMinor > 0 ? "income" : "fee_or_tax",
          suggestedCategorySlug: discrepancyMinor > 0 ? "other_income" : "finance_charges",
        });
        reconciledRounding = true;
      }
    }

    if (balanceMismatch && !(reconciledRounding && maxRunningDiff <= 100n)) {
      warnings.push("Running balance does not match the reported movements.");
    }

    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      currency,
      periodStart: period?.start ?? null,
      periodEnd: period?.end ?? null,
      openingBalanceMinor,
      closingBalanceMinor,
      rows,
      warnings,
      noActivityReported: /\b(?:sin movimientos|no (?:se registraron|registra|tiene|hay) movimientos)\b/.test(text),
    };
  },
};
