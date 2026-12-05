import {
  normalizeStatementText,
  parseStatementDate,
  PDF_DATE,
  PDF_MONEY,
  PDF_SHORT_DATE,
  resolveStatementPeriod,
  resolveStatementAmounts,
  tryParseStatementAmountMinor,
} from "./parse-utils.ts";
import type { PdfLine, PdfTextItem, StatementPeriod } from "./types.ts";

export { PDF_DATE, PDF_MONEY, PDF_SHORT_DATE, tryParseStatementAmountMinor as pdfAmount } from "./parse-utils.ts";

const leadingAmount = new RegExp("^(" + PDF_MONEY + ")(?=\\s|$)", "i");
const endingAmount = new RegExp("(?:^|\\s)(" + PDF_MONEY + ")$", "i");
const onlyAmount = new RegExp(`^(?:${PDF_MONEY})$`, "i");

export function readPdfBalance(lines: readonly PdfLine[], label: RegExp): number | null {
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const norm = normalizeStatementText(line.text);
    const heading = norm.match(label);
    if (!heading || heading.index === undefined) continue;
    const tail = norm.slice(heading.index + heading[0].length).replace(/^\s*:\s*/, "").trim();
    const amount = tail.match(leadingAmount)?.[1] ?? tail.match(endingAmount)?.[1];
    if (amount !== undefined) {
      const minor = tryParseStatementAmountMinor(amount);
      if (minor !== null) return minor;
    }
    const next = lines[index + 1];
    if (next?.page === line.page && line.y - next.y <= 28 && onlyAmount.test(next.text)) {
      const minor = tryParseStatementAmountMinor(next.text);
      if (minor !== null) return minor;
    }
  }
  return null;
}

export function readPdfColumnValue<T>(
  lines: readonly PdfLine[],
  label: RegExp,
  parseValue: (raw: string) => T | null,
): T | null {
  for (const [lineIndex, line] of lines.entries()) {
    for (const [itemIndex, item] of line.items.entries()) {
      const text = normalizeStatementText(item.str).replace(/\s+/g, " ");
      const heading = text.match(label);
      if (!heading || heading.index === undefined) continue;

      const tail = text.slice(heading.index + heading[0].length).replace(/^\s*:\s*/, "").trim();
      const following = line.items[itemIndex + 1];
      const inline = parseValue(tail || following?.str || "");
      if (inline !== null) return inline;
      if (tail) continue;

      const labelX = item.x + (item.width ?? 0) * (heading.index / text.length);
      const value = findValueBelowInBand(lines, lineIndex, { min: labelX - 18, max: labelX + 18 }, 28, (items) => {
        const nearestFirst = [...items].sort((a, b) => Math.abs(a.x - labelX) - Math.abs(b.x - labelX));
        for (const candidate of nearestFirst) {
          const parsed = parseValue(candidate.str);
          if (parsed !== null) return parsed;
        }
        return null;
      });
      if (value !== null) return value;
    }
  }
  return null;
}

export function readPdfColumnBalance(lines: readonly PdfLine[], label: RegExp): number | null {
  return readPdfColumnValue(lines, label, (value) => onlyAmount.test(value.trim()) ? tryParseStatementAmountMinor(value) : null);
}

export function findValueBelowInBand<T>(
  lines: readonly PdfLine[],
  anchorIndex: number,
  band: PdfXBand,
  maxGap: number,
  parseValue: (items: readonly PdfTextItem[]) => T | null,
): T | null {
  const anchor = lines[anchorIndex];
  for (let index = anchorIndex + 1; index < lines.length; index++) {
    const line = lines[index];
    const gap = anchor.y - line.y;
    if (line.page !== anchor.page || gap > maxGap) break;
    if (gap < 2) continue;

    const value = parseValue(extractItemsInXBand(line.items, band));
    if (value !== null) return value;
  }
  return null;
}

export function readPdfDatesBelow(lines: readonly PdfLine[], heading: RegExp, minX: number, maxGap: number): string[] {
  for (const [index, line] of lines.entries()) {
    if (!heading.test(normalizeStatementText(line.text))) continue;

    const dates = findValueBelowInBand(lines, index, { min: minX, max: Infinity }, maxGap, (items) => {
      const text = joinPdfTextItems(items);
      const values = [...text.matchAll(/(?<![\d/])\d{1,2}\/\d{1,2}\/\d{4}(?![\d/])/g)]
        .map(([raw]) => parseStatementDate(raw)).filter((date): date is string => date !== null);
      return values.length ? values : null;
    });
    if (dates) return dates;
  }
  return [];
}

export function readPdfPeriod(text: string, year?: number): StatementPeriod | null {
  const date = `(${PDF_DATE}|${PDF_SHORT_DATE})`;
  const norm = normalizeStatementText(text);
  const labeled = norm.match(new RegExp(
    `(?:desde|inicio de periodo)\\s*:?\\s*${date}\\s+(?:hasta|final de periodo|fin de periodo)\\s*:?\\s*${date}`,
  ));
  const range = norm.match(new RegExp(`${date}\\s*(?:/|–|—|(?<=\\s)-(?!\\d)|\\bal\\b|\\ba\\b)\\s*${date}`));
  const pair = labeled ?? range;
  return pair ? resolveStatementPeriod(pair[1], pair[2], year) : null;
}

export function toStatementPdfItem(
  entry: { str: string; transform: readonly number[]; width: number },
  page: number,
): PdfTextItem | null {
  const [, xy = 0, yx = 0, , x = 0, y = 0] = entry.transform;
  if (!entry.str.trim() || x < 0 || Math.abs(xy) > 0.1 || Math.abs(yx) > 0.1) return null;
  // Keep the original text and dimensions so line grouping can join font runs by their gaps.
  return { str: entry.str, x, y, width: entry.width, page };
}

export function pdfItemSeparator(previous: PdfTextItem, next: PdfTextItem): string {
  if (next.x <= previous.x + 0.5 || /\s$/.test(previous.str) || /^\s/.test(next.str)) return "";

  const width = previous.width ?? 0;
  if (width <= 0) return " ";
  const gap = next.x - (previous.x + width);
  if (gap < 1.5) return "";

  // Some statements switch fonts for a single accented glyph and leave a small gap.
  const accentedGlyph = /^\p{L}\p{M}+$/u;
  if (gap < 2.5 && /\p{L}$/u.test(previous.str) && /^\p{L}/u.test(next.str) &&
      (accentedGlyph.test(previous.str.normalize("NFD")) || accentedGlyph.test(next.str.normalize("NFD")))) return "";
  return " ";
}

export function joinPdfTextItems(items: readonly PdfTextItem[]): string {
  let text = "";
  for (const [index, item] of items.entries()) {
    text += (index ? pdfItemSeparator(items[index - 1], item) : "") + item.str;
  }
  return text.replace(/\s+/g, " ").trim();
}

export function groupPdfItemsByLine(items: readonly PdfTextItem[], yTolerance = 3): PdfLine[] {
  const byPage = new Map<number, PdfTextItem[]>();
  for (const item of items) {
    if (!item.str.trim()) continue;
    const list = byPage.get(item.page) ?? [];
    list.push(item);
    byPage.set(item.page, list);
  }

  const lines: PdfLine[] = [];
  const pages = [...byPage.keys()].sort((a, b) => a - b);

  for (const page of pages) {
    const pageItems = byPage.get(page)!;
    // PDF origin is bottom-left, so higher y appears earlier on the page.
    pageItems.sort((a, b) => b.y - a.y || a.x - b.x);

    const pageLines: PdfLine[] = [];
    for (const item of pageItems) {
      const last = pageLines.at(-1);
      if (last && last.y - item.y <= yTolerance) {
        last.items.push(item);
      } else {
        pageLines.push({ page, y: item.y, items: [item], text: "" });
      }
    }

    for (const line of pageLines) {
      line.items.sort((a, b) => a.x - b.x);
      line.text = joinPdfTextItems(line.items);
      lines.push(line);
    }
  }

  return lines;
}

export interface PdfXBand {
  min: number;
  max: number;
}

export function extractItemsInXBand(items: readonly PdfTextItem[], band: PdfXBand): PdfTextItem[] {
  return items.filter((item) => item.x >= band.min && item.x < band.max);
}

export function readPdfRowAmounts(
  items: readonly PdfTextItem[],
  columns: { amount?: PdfXBand; debit?: PdfXBand; credit?: PdfXBand; balance?: PdfXBand },
  previousBalance: number | null,
) {
  const cell = (band?: PdfXBand) => band ? joinPdfTextItems(extractItemsInXBand(items, band)) : undefined;
  return resolveStatementAmounts({
    amount: cell(columns.amount),
    debit: cell(columns.debit),
    credit: cell(columns.credit),
    balance: cell(columns.balance),
  }, previousBalance);
}

export function attachPdfCell(
  lines: readonly PdfLine[],
  anchor: PdfLine,
  band: PdfXBand,
  options: {
    alignment: "top" | "center" | "bottom";
    maxOffset: number;
    previousAnchor?: PdfLine;
    nextAnchor?: PdfLine;
    baselineText?: string;
    startIndex?: number;
    continueBelow?: (line: PdfLine, preceding: PdfLine) => boolean;
  },
): string {
  const { alignment, maxOffset, previousAnchor, nextAnchor, baselineText, startIndex = 0, continueBelow } = options;
  const parts = [];
  let preceding = anchor;
  for (let index = startIndex; index < lines.length; index++) {
    const line = lines[index];
    if (line.page > anchor.page) break;
    if (line.page < anchor.page) continue;
    const dy = line.y - anchor.y;
    if (dy < -maxOffset || (alignment === "bottom" && dy < 0)) break;
    if (dy > maxOffset || (alignment === "top" && dy > 0)) continue;
    if (previousAnchor?.page === anchor.page &&
        (alignment === "bottom" ? line.y >= previousAnchor.y : Math.abs(dy) >= Math.abs(line.y - previousAnchor.y))) continue;
    if (nextAnchor?.page === anchor.page &&
        (alignment === "top" ? line.y <= nextAnchor.y : Math.abs(dy) > Math.abs(line.y - nextAnchor.y))) continue;
    if (dy < 0 && continueBelow && !continueBelow(line, preceding)) break;

    const text = dy === 0 && baselineText !== undefined ? baselineText : joinPdfTextItems(extractItemsInXBand(line.items, band));
    if (text) parts.push(text);
    preceding = line;
  }
  return parts.join(" ");
}
