import { classifyBancolombiaMovement } from "./bancolombia-xls.ts";
import {
  PDF_DATE,
  PDF_MONEY,
  PDF_SHORT_DATE,
  extractItemsInXBand,
  groupPdfItemsByLine,
  joinPdfTextItems,
  pdfAmount,
  readPdfBalance,
  readPdfColumnValue,
  readPdfPeriod,
} from "./pdf-reader.ts";
import { type ParsedStatementRow, type PdfLine, type TreasurySourceAdapter } from "./types.ts";
import {
  cleanStatementCell,
  normalizeStatementText,
  parseStatementDate,
  parseStatementPeriodDate,
} from "./parse-utils.ts";

const movement = new RegExp(`^(${PDF_DATE}|${PDF_SHORT_DATE})\\s+(.+?)\\s+(${PDF_MONEY})\\s+(${PDF_MONEY})$`, "i");
const balanceSummary = new RegExp(`^(${PDF_MONEY})\\s+${PDF_MONEY}\\s+${PDF_MONEY}\\s+(${PDF_MONEY})$`, "i");
const onlineDateToken = new RegExp(`^(${PDF_DATE})\\b`, "i");
const anyMoneyRe = new RegExp(`(?<!\\S)(${PDF_MONEY})(?!\\S)`, "gi");
const onlineFooterRe = /^(?:pagina\s+\d+|sucursal virtual personas\b|movimientos\s*:?\s*cuentas?\b|fecha\s+descripcion\b|bancolombia\b)/;

function extractAccountHint(lines: readonly PdfLine[]): string | null {
  const normalizeHeader = (raw: string) =>
    raw.replace(/\u00a0/g, " ").replace(/[\u2010-\u2015\u2212]/g, "-");
  const parseLast4 = (raw: string): string | null => {
    const digits = raw.replace(/\D/g, "");
    return digits.length >= 4 ? digits.slice(-4) : null;
  };
  const parseAccountNumberLast4 = (raw: string): string | null => {
    const clean = normalizeHeader(raw).trim();
    const grouped = clean.match(/\b[\d*xX]{3}\s*-\s*[\d*xX]{6}\s*-\s*\d{2}\b/);
    if (grouped) return parseLast4(grouped[0]);
    const masked = clean.match(/(?:[*xX][\s-]*){2,12}(\d{4})\b/);
    if (masked) return masked[1];
    const contiguous = clean.match(/\b(\d{8,16})\b/);
    if (contiguous) return contiguous[1].slice(-4);
    return null;
  };
  const headerLines = lines.slice(0, 35);

  // 1. Exact Bancolombia 3-6-2 hyphenated account format (e.g. "Ahorros 154 - 000035 - 34")
  for (const line of headerLines) {
    const clean = normalizeHeader(line.text);
    const grouped = clean.match(/\b[\d*xX]{3}\s*-\s*[\d*xX]{6}\s*-\s*\d{2}\b/);
    if (grouped) {
      const last4 = parseLast4(grouped[0]);
      if (last4) return last4;
    }
  }

  // 2. Explicit Nro./Número de cuenta (inline or column value)
  for (const line of headerLines) {
    const clean = normalizeHeader(line.text);
    const classicMatch = clean.match(/\b(?:nro\.?|numero)\s*(?:de\s+)?cuenta\s*[:#-]?\s*([\d*xX]+(?:[\s-]+[\d*xX]+)*)/i);
    if (classicMatch?.[1]) {
      const last4 = parseAccountNumberLast4(classicMatch[1]) ?? parseLast4(classicMatch[1]);
      if (last4) return last4;
    }
  }
  const colHint = readPdfColumnValue(
    headerLines,
    /\b(?:nro\.?|numero)\s*(?:de\s+)?cuenta\b/,
    (raw) => parseAccountNumberLast4(raw) ?? parseLast4(raw),
  );
  if (colHint) return colHint;

  // 3. Ahorros / Corriente inline or on the immediately following line (never swallow dates/years)
  for (const [idx, line] of headerLines.entries()) {
    const clean = normalizeHeader(line.text);
    const labelMatch = clean.match(/\b(?:ahorros|corriente)\b\s*[:#-]?\s*(.*)$/i);
    if (!labelMatch) continue;
    const inline = parseAccountNumberLast4(labelMatch[1]);
    if (inline) return inline;
    const next = headerLines[idx + 1];
    if (next && next.page === line.page && line.y - next.y <= 24) {
      const below = parseAccountNumberLast4(next.text);
      if (below) return below;
    }
  }

  return null;
}

function isOnlineActivityExport(text: string): boolean {
  return /\bsucursal virtual personas\b/.test(text) && /\bmovimientos\s*:?\s*cuentas?\b/.test(text);
}

function parseOnlineExport(lines: readonly PdfLine[], adapterId: string, adapterLabel: string) {
  const accountHint = extractAccountHint(lines);
  let descMinX = 115;
  let descMaxX = 330;
  let valMinX = 410;

  interface OnlineAnchor {
    index: number;
    line: PdfLine;
    bookingDate: string;
    amountMinor: number;
    descMinX: number;
    descMaxX: number;
  }

  const anchors: OnlineAnchor[] = [];
  for (const [index, line] of lines.entries()) {
    const norm = normalizeStatementText(line.text);
    if (/^fecha\b/.test(norm) && /\bdescripcion\b/.test(norm) && /\bvalor\b/.test(norm)) {
      const descItem = line.items.find((item) => /^descripcion\b/.test(normalizeStatementText(item.str)));
      const refItem = line.items.find((item) =>
        /^(?:referencia|sucursal|oficina|dcto|documento)\b/.test(normalizeStatementText(item.str)),
      );
      const valItem = line.items.find((item) => /^valor\b/.test(normalizeStatementText(item.str)));
      if (descItem && valItem) {
        descMinX = descItem.x - 14;
        descMaxX = (refItem && refItem.x > descItem.x && refItem.x < valItem.x ? refItem.x : valItem.x) - 6;
        valMinX = valItem.x - 20;
      }
      continue;
    }

    if (onlineFooterRe.test(norm)) continue;
    const dateMatch = line.text.match(onlineDateToken);
    if (!dateMatch) continue;
    const bookingDate = parseStatementDate(dateMatch[1]);
    if (!bookingDate) continue;

    // Extract amount from Valor column (handles split "-" and "$ 29.100,00" items).
    const valText = joinPdfTextItems(line.items.filter((item) => item.x >= valMinX));
    let amountMinor = pdfAmount(valText);
    if (amountMinor === null) {
      const rest = line.text.slice(dateMatch[0].length);
      const matches = [...rest.matchAll(anyMoneyRe)];
      const lastMoney = matches.at(-1)?.[1];
      if (lastMoney) amountMinor = pdfAmount(lastMoney);
    }
    if (amountMinor === null || amountMinor === 0) continue;

    anchors.push({ index, line, bookingDate, amountMinor, descMinX, descMaxX });
  }

  const rows: ParsedStatementRow[] = [];
  for (const [anchorIdx, anchor] of anchors.entries()) {
    const nextAnchor = anchors[anchorIdx + 1];
    const inlineItems = extractItemsInXBand(anchor.line.items, {
      min: anchor.descMinX,
      max: anchor.descMaxX,
    }).filter((item) => cleanStatementCell(item.str));
    const parts: string[] = [];
    const inlineText = joinPdfTextItems(inlineItems);
    if (inlineText) parts.push(inlineText);

    // Collect wrapped description continuation lines strictly below anchor inside description band.
    for (let i = anchor.index + 1; i < lines.length; i++) {
      const next = lines[i];
      if (next.page !== anchor.line.page) break;
      if (nextAnchor && i >= nextAnchor.index) break;
      if (anchor.line.y - next.y > 22) break;
      const normNext = normalizeStatementText(next.text);
      if (onlineFooterRe.test(normNext) || onlineDateToken.test(next.text)) break;
      if ([...next.text.matchAll(anyMoneyRe)].some((m) => pdfAmount(m[1]) !== null)) break;
      const validBand = next.items.every(
        (item) => item.x >= anchor.descMinX && item.x < anchor.descMaxX,
      );
      if (!validBand) break;
      const cleanLine = cleanStatementCell(joinPdfTextItems(next.items));
      if (!cleanLine) break;
      parts.push(cleanLine);
    }

    const description = parts.join(" ").replace(/\s+/g, " ").trim();
    if (!description) continue;
    const { kind, slug } = classifyBancolombiaMovement(description, anchor.amountMinor);
    rows.push({
      bookingDate: anchor.bookingDate,
      description,
      amountMinor: anchor.amountMinor,
      rawBalanceMinor: null,
      suggestedKind: kind,
      suggestedCategorySlug: slug,
    });
  }

  const dates = rows.map((row) => row.bookingDate).sort();
  return {
    adapterId,
    adapterLabel,
    sourceFormat: "pdf" as const,
    currency: "COP" as const,
    accountHint,
    periodStart: dates[0] ?? null,
    periodEnd: dates.at(-1) ?? null,
    openingBalanceMinor: null,
    closingBalanceMinor: null,
    rows,
    warnings: [],
  };
}

export const bancolombiaPdfAdapter: TreasurySourceAdapter = {
  id: "bancolombia-pdf",
  label: "Bancolombia (PDF)",
  formats: ["pdf"],

  detect(input) {
    if (input.format !== "pdf") return false;
    const lines = groupPdfItemsByLine(input.pdfItems ?? []);
    const text = normalizeStatementText(lines.map((line) => line.text).join(" "));
    if (isOnlineActivityExport(text)) return true;

    // Guard against Nequi statements that include "Estado de cuenta" + "Bancolombia S.A." in their legal footer.
    if (/\bpara el periodo de\s*:\s*\d{4}[/-]\d{1,2}[/-]\d{1,2}\b/.test(text)) return false;
    const firstPageHeader = normalizeStatementText(
      lines.filter((line) => line.page === 1).slice(0, 10).map((line) => line.text).join(" "),
    );
    if (/\bnequi\b/.test(firstPageHeader) && !/\bbancolombia\b/.test(firstPageHeader)) return false;

    return /\bbancolombia\b/.test(text) && /\bestado de cuenta\b/.test(text);
  },

  parse(input) {
    const lines = groupPdfItemsByLine(input.pdfItems ?? []);
    const fullNorm = normalizeStatementText(lines.map((line) => line.text).join(" "));
    if (isOnlineActivityExport(fullNorm)) {
      return parseOnlineExport(lines, this.id, this.label);
    }

    const accountHint = extractAccountHint(lines);
    const period = readPdfPeriod(lines.map((line) => line.text).join(" "));
    let opening = readPdfBalance(lines, /^saldo (?:anterior|inicial)\b(?!.*total abonos)/);
    let closing = readPdfBalance(lines, /^saldo (?:actual|final)\b/);
    const rows: ParsedStatementRow[] = [];
    let descriptionEnd: number | undefined;

    for (const [index, line] of lines.entries()) {
      const norm = normalizeStatementText(line.text);
      if (/^fin estado de cuenta\b/.test(norm)) break;
      if (/saldo anterior.*total abonos.*total cargos.*saldo actual/.test(norm)) {
        const next = lines[index + 1];
        const amounts = next?.page === line.page ? next.text.match(balanceSummary) : null;
        if (amounts) {
          opening ??= pdfAmount(amounts[1]);
          closing ??= pdfAmount(amounts[2]);
        }
        continue;
      }
      if (/^fecha\s+descripcion.*valor.*saldo/.test(norm)) {
        descriptionEnd = line.items.find((item) =>
          /^(?:sucursal|dcto|valor)\b/.test(normalizeStatementText(item.str)),
        )?.x ?? descriptionEnd;
        continue;
      }
      const match = line.text.match(movement);
      if (!match) continue;
      const bookingDate = parseStatementPeriodDate(match[1], period);
      const amountMinor = pdfAmount(match[3]);
      const rawBalanceMinor = pdfAmount(match[4]);
      if (!bookingDate || amountMinor === null || amountMinor === 0 || rawBalanceMinor === null) continue;
      let description = match[2];
      if (descriptionEnd !== undefined) {
        // The header is centered, while description fragments begin immediately after the date.
        const stopX = descriptionEnd - 3;
        const left = joinPdfTextItems(line.items.filter((item) => item.x < stopX));
        const cell = left.startsWith(match[1] + " ") ? left.slice(match[1].length).trim() : "";
        if (cell && description.startsWith(cell)) description = cell;
      }
      const { kind, slug } = classifyBancolombiaMovement(description, amountMinor);
      rows.push({ bookingDate, description, amountMinor, rawBalanceMinor, suggestedKind: kind, suggestedCategorySlug: slug });
    }

    const dates = rows.map((row) => row.bookingDate).sort();
    return {
      adapterId: this.id,
      adapterLabel: this.label,
      sourceFormat: "pdf",
      accountHint,
      periodStart: period?.start ?? dates[0] ?? null,
      periodEnd: period?.end ?? dates.at(-1) ?? null,
      openingBalanceMinor: opening,
      closingBalanceMinor: closing,
      rows,
      warnings: [],
    };
  },
};
