import {
  attachPdfCell,
  PDF_DATE,
  PDF_MONEY,
  PDF_SHORT_DATE,
  groupPdfItemsByLine,
  pdfAmount,
  pdfItemSeparator,
  readPdfBalance,
  readPdfPeriod,
} from "./pdf-reader.ts";
import {
  type ParsedStatement,
  type ParsedStatementRow,
  type PdfLine,
  type PdfTextItem,
  type StatementColumnMapping,
  type StatementInput,
  type StatementPeriod,
} from "./types.ts";
import { classifyStatementRow, cleanStatementCell, normalizeStatementText, parseStatementPeriodDate, resolveStatementAmounts } from "./parse-utils.ts";

export const GENERIC_PDF_ADAPTER_ID = "generic-pdf";

const alignmentTolerance = 14;
const maxColumns = 64;
const maxTableCells = 1_000_000;
const dateToken = new RegExp("(?<![\\w/.-])(?:" + PDF_DATE + "|\\d{1,2}[-/]\\d{1,2}[-/]\\d{2}|" +
  PDF_SHORT_DATE + ")(?![\\w/.-])", "gi");
const amountToken = new RegExp("(?<!\\S)" + PDF_MONEY + "(?!\\S)", "gi");
const explicitMoney = /[$€£+\-−()]|[.,]\d{1,2}(?:\s+[a-z]{3})?$|\b(?:cop|usd|eur)\b/i;

const headings = {
  date: /^(?:fecha|date|booking date|transaction date|value date)(?:\s+(?:contable|de operacion|de transaccion))?$/,
  description: /^(?:descripcion|description|concepto|detalle|detail|merchant|comercio|memo)$/,
  reference: /^(?:referencia|reference|ref\.?)$/,
  amount: /^(?:valor|monto|amount|importe|net amount)$/,
  debit: /^(?:debito|debit|cargo|cargos|egreso|egresos|retiros|withdrawals)$/,
  credit: /^(?:credito|credit|abono|abonos|ingreso|ingresos|depositos|deposits)$/,
  balance: /^(?:(?:running )?balance|saldo(?: disponible)?)$/,
};
type Heading = keyof typeof headings;

const summaryLine = /^(?:saldo (?:anterior|inicial|final|actual|al corte)|(?:opening|starting|closing|ending) balance|total(?:es)?\b|pagina\b|page\b)/;

type CellKind = "date" | "money" | "text";
interface Cell {
  kind: CellKind;
  text: string;
  x: number;
  right: number;
}

interface ItemSpan {
  item: PdfTextItem;
  start: number;
  end: number;
}

interface TextSpan {
  kind: Exclude<CellKind, "text">;
  start: number;
  end: number;
}

interface Header {
  label: string;
  heading: Heading;
  x: number;
  page: number;
  nextX: number;
}

interface Column {
  kind: CellKind;
  x: number;
  right: number;
  cells: Map<number, string>;
}

function readHeaders(lines: PdfLine[]): Header[] {
  return lines.flatMap((line) => {
    const headers = line.items.flatMap((item, index) => {
      const label = normalizeStatementText(item.str).replace(/:$/, "");
      const heading = (Object.keys(headings) as Heading[]).find((key) => headings[key].test(label));
      return heading ? [{ label: item.str, heading, x: item.x, page: line.page, nextX: line.items[index + 1]?.x ?? Infinity }] : [];
    });
    return headers.some((header) => header.heading === "date") && headers.length >= 2 ? headers : [];
  });
}

function itemPosition(span: ItemSpan, offset: number): number {
  const width = span.item.width ?? (span.end - span.start) * 5;
  return span.item.x + width * (offset - span.start) / (span.end - span.start);
}

function extractRow(line: PdfLine, period: StatementPeriod | null, headers: Header[]): Cell[] | null {
  const itemSpans: ItemSpan[] = [];
  let text = "";
  const items = line.items.filter((item) => cleanStatementCell(item.str));
  for (const [index, item] of items.entries()) {
    if (index) text += pdfItemSeparator(items[index - 1], item);
    const start = text.length;
    text += item.str;
    itemSpans.push({ item, start, end: text.length });
  }
  if (summaryLine.test(normalizeStatementText(text)) || readPdfPeriod(text)) return null;

  const tokens: TextSpan[] = [];
  for (const match of text.matchAll(dateToken)) {
    if (parseStatementPeriodDate(match[0], period)) {
      tokens.push({ kind: "date", start: match.index, end: match.index + match[0].length });
    }
  }
  if (!tokens.length) return null;

  function findMoney(start: number, end: number) {
    for (const match of text.slice(start, end).matchAll(amountToken)) {
      const raw = match[0].trim();
      if (pdfAmount(raw) === null) continue;
      const left = start + match.index + match[0].indexOf(raw);
      const right = left + raw.length;
      const itemSpan = itemSpans.find((span) => span.start <= left && right <= span.end && span.item.str.trim() === raw);
      const underMoneyHeader = itemSpan && headers.some((header) =>
        header.heading !== "date" && header.heading !== "description" && header.heading !== "reference" &&
        Math.abs(header.x - itemSpan.item.x) <= alignmentTolerance);
      if (explicitMoney.test(raw) || underMoneyHeader) tokens.push({ kind: "money", start: left, end: right });
    }
  }

  let afterDate = 0;
  for (const date of [...tokens]) {
    findMoney(afterDate, date.start);
    afterDate = date.end;
  }
  findMoney(afterDate, text.length);
  if (!tokens.some((token) => token.kind === "money")) return null;
  tokens.sort((a, b) => a.start - b.start);

  const cells: Cell[] = [];
  function appendText(start: number, end: number) {
    // A gap between printed items denotes a new text column.
    let previous: Cell | undefined;
    let columnStart = 0;
    for (const span of itemSpans) {
      const left = Math.max(start, span.start);
      const right = Math.min(end, span.end);
      if (left >= right) continue;
      const value = text.slice(left, right).trim();
      if (!value) continue;
      const x = itemPosition(span, left);
      const rightX = itemPosition(span, right);
      if (previous && x - previous.right <= alignmentTolerance) {
        previous.text = text.slice(columnStart, right).replace(/\s+/g, " ").trim();
        previous.right = rightX;
      } else {
        columnStart = left;
        previous = { kind: "text", text: value, x, right: rightX };
        cells.push(previous);
      }
    }
  }

  let cursor = 0;
  for (const token of tokens) {
    appendText(cursor, token.start);
    const first = itemSpans.find((span) => span.start <= token.start && token.start < span.end)!;
    const last = itemSpans.find((span) => span.start < token.end && token.end <= span.end)!;
    cells.push({
      kind: token.kind,
      text: text.slice(token.start, token.end),
      x: itemPosition(first, token.start),
      right: itemPosition(last, token.end),
    });
    cursor = token.end;
  }
  appendText(cursor, text.length);
  return cells;
}

function clusterColumns(rows: Cell[][], singleTextRun: boolean): Column[] | null {
  const columns: Column[] = [];
  for (const [rowIndex, row] of rows.entries()) {
    for (const [cellIndex, cell] of row.entries()) {
      // Some PDFs emit an entire row as one text item. Its token order supplies the columns.
      const x = singleTextRun ? cellIndex * 100 : cell.x;
      const right = singleTextRun ? x : cell.right;
      let aligned: Column | undefined;
      let nearest = alignmentTolerance;
      for (const column of columns) {
        if (column.kind !== cell.kind || column.cells.has(rowIndex)) continue;
        const distance = cell.kind === "money"
          ? Math.min(Math.abs(column.x - x), Math.abs(column.right - right))
          : Math.abs(column.x - x);
        if (distance <= nearest) {
          nearest = distance;
          aligned = column;
        }
      }
      if (aligned) {
        aligned.cells.set(rowIndex, cell.text);
      } else {
        // Keep a sparse list until the projected grid fits in browser memory.
        if (columns.length === maxColumns || rows.length * (columns.length + 1) > maxTableCells) return null;
        columns.push({ kind: cell.kind, x, right, cells: new Map([[rowIndex, cell.text]]) });
      }
    }
  }
  return columns.sort((a, b) => a.x - b.x);
}

function assignHeaders(columns: Column[], headers: Header[]): Array<Header | undefined> {
  return columns.map((column) => headers
    .filter((header) =>
      (column.kind === "date" && header.heading === "date") ||
      (column.kind === "text" && (header.heading === "description" || header.heading === "reference")) ||
      (column.kind === "money" && header.heading !== "date" && header.heading !== "description" && header.heading !== "reference"),
    )
    .filter((header) => Math.abs(column.x - header.x) <= alignmentTolerance * 2)
    .sort((a, b) => Math.abs(column.x - a.x) - Math.abs(column.x - b.x))[0]);
}

export function applyPdfColumnMapping(statement: ParsedStatement, mapping: StatementColumnMapping): ParsedStatement {
  const table = statement.pdfTable;
  if (!table) return statement;
  const { dateCol, descriptionCol, amountCol, debitCol, creditCol, balanceCol, invertSign } = mapping;
  const assigned = [dateCol, descriptionCol, amountCol, debitCol, creditCol, balanceCol].filter((col) => col !== undefined);
  const rows: ParsedStatementRow[] = [];
  const warnings: string[] = [];
  let previousBalance = statement.openingBalanceMinor;
  if (new Set(assigned).size === assigned.length) {
    for (const cells of table.cells) {
      const bookingDate = parseStatementPeriodDate(cells[dateCol] ?? "", table.period);
      const description = cleanStatementCell(cells[descriptionCol] ?? "");
      if (!bookingDate || !description) continue;
      const { amountMinor, rawBalanceMinor, balanceMatches } = resolveStatementAmounts({
        amount: cells[amountCol ?? -1],
        debit: cells[debitCol ?? -1],
        credit: cells[creditCol ?? -1],
        balance: cells[balanceCol ?? -1],
      }, previousBalance, invertSign);
      previousBalance = rawBalanceMinor;
      if (balanceMatches === false && !warnings.length) warnings.push("Running balance does not match the mapped amounts.");
      if (amountMinor === null || amountMinor === 0) continue;
      const { kind, categorySlug } = classifyStatementRow(description, amountMinor);
      rows.push({
        bookingDate,
        description,
        amountMinor,
        rawBalanceMinor,
        suggestedKind: kind,
        suggestedCategorySlug: categorySlug,
      });
    }
  }
  const dates = rows.map((row) => row.bookingDate).sort();
  return {
    ...statement,
    periodStart: table.period?.start ?? dates[0] ?? null,
    periodEnd: table.period?.end ?? dates.at(-1) ?? null,
    rows,
    warnings,
  };
}

export function parseGenericPdf(input: StatementInput, specialized?: ParsedStatement): ParsedStatement | null {
  const lines = groupPdfItemsByLine(input.pdfItems ?? []);
  const period = readPdfPeriod(lines.map((line) => line.text).join(" "));
  const headers = readHeaders(lines);
  const headersByPage = new Map<number, Header[]>();
  for (const header of headers) {
    const pageHeaders = headersByPage.get(header.page) ?? [];
    pageHeaders.push(header);
    headersByPage.set(header.page, pageHeaders);
  }
  const candidates = lines.flatMap((line, index) => {
    const cells = extractRow(line, period, headersByPage.get(line.page) ?? headers);
    return cells ? [{ cells, index, line }] : [];
  });
  if (!candidates.length) return null;

  const singleTextRun = candidates.every(({ line }) => line.items.length === 1);
  const columns = clusterColumns(candidates.map((row) => row.cells), singleTextRun);
  if (!columns) return null;
  const labels = assignHeaders(columns, singleTextRun ? [] : headers);
  const labeled = (heading: Heading) => labels.findIndex((header) => header?.heading === heading);
  const dateCol = labeled("date") < 0 ? columns.findIndex((column) => column.kind === "date") : labeled("date");
  const textColumns = columns.flatMap((column, index) =>
    column.kind === "text" && labels[index]?.heading !== "reference" && [...column.cells.values()].some((cell) => /\p{L}/u.test(cell)) ? [index] : [],
  );
  const descriptionCol = labeled("description") < 0
    ? textColumns.find((index) => index > dateCol) ?? textColumns[0] ?? -1
    : labeled("description");
  const debitCol = labeled("debit");
  const creditCol = labeled("credit");
  const balanceCol = labeled("balance");
  const amountCol = labeled("amount") < 0
    ? columns.findIndex((column, index) => column.kind === "money" && index !== balanceCol)
    : labeled("amount");

  const suggestedMapping: StatementColumnMapping = {
    dateCol,
    descriptionCol,
    ...(labeled("amount") < 0 && (debitCol >= 0 || creditCol >= 0)
      ? { debitCol: debitCol < 0 ? undefined : debitCol, creditCol: creditCol < 0 ? undefined : creditCol }
      : { amountCol: amountCol < 0 ? undefined : amountCol }),
    balanceCol: balanceCol < 0 ? undefined : balanceCol,
  };
  if (!singleTextRun && descriptionCol >= 0) {
    const description = columns[descriptionCol];
    const nextColumnX = columns[descriptionCol + 1]?.x ?? Infinity;
    for (const [index, candidate] of candidates.entries()) {
      const baselineText = description.cells.get(index);
      if (!baselineText) continue;
      const followingHeader = (headersByPage.get(candidate.line.page) ?? [])
        .filter((header) => header.heading === "description" && Math.abs(header.x - description.x) <= alignmentTolerance)
        .reduce((leftmost, header) => Math.min(leftmost, header.nextX), Infinity);
      const band = { min: description.x - alignmentTolerance, max: Math.min(nextColumnX, followingHeader) };
      const text = attachPdfCell(lines, candidate.line, band, {
        alignment: "top",
        maxOffset: 22,
        startIndex: candidate.index,
        nextAnchor: candidates[index + 1]?.line,
        baselineText,
        continueBelow(line) {
          return line.items.every((item) => item.x > band.min && item.x + (item.width ?? 0) < band.max) &&
            Boolean(cleanStatementCell(line.text)) && !summaryLine.test(normalizeStatementText(line.text)) &&
            line.text.search(dateToken) < 0 && pdfAmount(line.text) === null &&
            ![...line.text.matchAll(amountToken)].some(([raw]) => explicitMoney.test(raw) && pdfAmount(raw) !== null);
        },
      });
      description.cells.set(index, text);
    }
  }
  const statement: ParsedStatement = {
    adapterId: GENERIC_PDF_ADAPTER_ID,
    adapterLabel: "Generic PDF fallback",
    sourceFormat: "pdf",
    periodStart: null,
    periodEnd: null,
    openingBalanceMinor: specialized?.openingBalanceMinor ??
      readPdfBalance(lines, /^(?:saldo (?:anterior|inicial)|(?:opening|starting) balance)\b/),
    closingBalanceMinor: specialized?.closingBalanceMinor ??
      readPdfBalance(lines, /^(?:saldo (?:final|actual|al corte)|(?:closing|ending) balance)\b/),
    rows: [],
    warnings: [],
    pdfTable: {
      headers: labels.map((header) => header?.label ?? ""),
      cells: candidates.map((_, index) => columns.map((column) => column.cells.get(index) ?? "")),
      suggestedMapping,
      period,
    },
  };
  return applyPdfColumnMapping(statement, suggestedMapping);
}
