import type { TreasuryCurrency } from "../ledger";
import type { ImportEntryKind, StatementPeriod } from "./types.ts";

const ISO_DATE = String.raw`\d{4}[-/]\d{1,2}[-/]\d{1,2}`;
const ISO_TIME = String.raw`(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?`;
const NAMED_MONTH = String.raw`[a-z]+\.[,]?|[a-z]+,?`;
export const PDF_DATE = String.raw`(?:${ISO_DATE}${ISO_TIME}|\d{1,2}[-/]\d{1,2}[-/](?:\d{4}|\d{2})|\d{1,2}(?:\s+de)?[\s-]+(?:${NAMED_MONTH})(?:\s+de)?[\s-]+\d{4})`;
const fullIsoDate = new RegExp(String.raw`^(\d{4})[-/](\d{1,2})[-/](\d{1,2})${ISO_TIME}$`, "i");
export const PDF_SHORT_DATE = String.raw`\d{1,2}[-/]\d{1,2}`;

const CURRENCY_PREFIX = String.raw`(?:(?:US|USD|COP)\s*\x24|[$€£]|COP|USD|EUR)`;
const UNSIGNED_AMOUNT = String.raw`(?:(?:\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2})?|[.,]\d{1,2})`;
const MARKED_AMOUNT = String.raw`(?:(?:[+\-−]\s*(?:${CURRENCY_PREFIX})?|${CURRENCY_PREFIX}\s*[+\-−]?)?\s*${UNSIGNED_AMOUNT})`;
export const PDF_MONEY = String.raw`(?:\(\s*${MARKED_AMOUNT}\s*\)|${MARKED_AMOUNT}[-−]?)(?:\s*(?:COP|USD|EUR))?`;

const MONTH_MAP: Record<string, number> = {
  ene: 1, jan: 1, enero: 1, january: 1,
  feb: 2, febrero: 2, february: 2,
  mar: 3, marzo: 3, march: 3,
  abr: 4, apr: 4, abril: 4, april: 4,
  may: 5, mayo: 5,
  jun: 6, junio: 6, june: 6,
  jul: 7, julio: 7, july: 7,
  ago: 8, aug: 8, agosto: 8, august: 8,
  sep: 9, sept: 9, septiembre: 9, september: 9,
  oct: 10, octubre: 10, october: 10,
  nov: 11, noviembre: 11, november: 11,
  dic: 12, dec: 12, diciembre: 12, december: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function isValidIsoDate(year: number, month: number, day: number): boolean {
  if (year < 1990 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

export function parseStatementDate(raw: string, fallbackYear?: number): string | null {
  const clean = raw.replace(/\u00a0/g, " ").trim().replace(/\s+/g, " ");
  if (!clean) return null;

  // YYYY-MM-DD or YYYY/MM/DD
  let m = clean.match(fullIsoDate);
  if (m) {
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    return isValidIsoDate(y, mo, d) ? `${y}-${pad2(mo)}-${pad2(d)}` : null;
  }

  // DD/MM/YYYY or DD-MM-YYYY
  m = clean.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{2,4})$/);
  if (m) {
    const d = Number(m[1]);
    const mo = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    return isValidIsoDate(y, mo, d) ? `${y}-${pad2(mo)}-${pad2(d)}` : null;
  }

  m = clean.match(/^(\d{1,2})[-/](\d{1,2})$/);
  if (m && fallbackYear) return parseStatementDate(`${clean}/${fallbackYear}`);

  // DD MMM YYYY or DD de MMM de YYYY or DD MMM
  const norm = clean
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\bde\b/g, " ")
    .replace(/[.,-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  m = norm.match(/^(\d{1,2})\s+([a-z]+)(?:\s+(\d{4}))?$/);
  if (m) {
    const d = Number(m[1]);
    const mo = MONTH_MAP[m[2]];
    const y = m[3] ? Number(m[3]) : fallbackYear;
    if (mo && y && isValidIsoDate(y, mo, d)) {
      return `${y}-${pad2(mo)}-${pad2(d)}`;
    }
  }

  // MMM DD YYYY (e.g. "Nov 15 2026")
  m = norm.match(/^([a-z]+)\s+(\d{1,2})(?:\s+(\d{4}))?$/);
  if (m) {
    const mo = MONTH_MAP[m[1]];
    const d = Number(m[2]);
    const y = m[3] ? Number(m[3]) : fallbackYear;
    if (mo && y && isValidIsoDate(y, mo, d)) {
      return `${y}-${pad2(mo)}-${pad2(d)}`;
    }
  }

  return null;
}

// Parse Colombian ($112.036,77, -$1.250.000) and US ($3,865,012.35, -12.50) amounts into exact BIGINT cents.
export function parseStatementAmountMinor(raw: string): number {
  let body = raw.replace(/\u00a0/g, " ").trim().replace(/−/g, "-");
  if (!body) throw new Error("Empty amount.");

  let sign = 1;
  if (body.startsWith("(") && body.endsWith(")")) {
    sign = -1;
    body = body.slice(1, -1).trim();
  }

  body = body.replace(/US\s*\$|\b(?:COP|USD|EUR)(?![a-z])|(?<=\d)(?:COP|USD|EUR)\b|[$€£\s]/gi, "");
  if (body.startsWith("-")) {
    sign *= -1;
    body = body.slice(1);
  } else if (body.startsWith("+")) {
    body = body.slice(1);
  } else if (body.endsWith("-")) {
    sign *= -1;
    body = body.slice(0, -1);
  }

  if (!body || !/^[0-9.,]+$/.test(body)) {
    throw new Error(`Invalid amount format: ${raw}`);
  }

  const lastDot = body.lastIndexOf(".");
  const lastComma = body.lastIndexOf(",");
  let decimalSep: "." | "," | null = null;

  if (lastDot !== -1 && lastComma !== -1) {
    decimalSep = lastDot > lastComma ? "." : ",";
  } else if (lastDot !== -1) {
    const fracLen = body.length - lastDot - 1;
    const dotCount = (body.match(/\./g) ?? []).length;
    if (dotCount === 1 && (fracLen === 1 || fracLen === 2)) {
      decimalSep = ".";
    }
  } else if (lastComma !== -1) {
    const fracLen = body.length - lastComma - 1;
    const commaCount = (body.match(/,/g) ?? []).length;
    if (commaCount === 1 && (fracLen === 1 || fracLen === 2)) {
      decimalSep = ",";
    }
  }

  let wholeStr = body;
  let fracStr = "00";
  if (decimalSep) {
    const splitIdx = body.lastIndexOf(decimalSep);
    const wholePart = body.slice(0, splitIdx);
    const groupedWhole = decimalSep === "." ? /^\d{1,3}(,\d{3})+$/ : /^\d{1,3}(\.\d{3})+$/;
    const rawFrac = body.slice(splitIdx + 1);
    if ((!/^\d*$/.test(wholePart) && !groupedWhole.test(wholePart)) || !/^\d{1,2}$/.test(rawFrac)) {
      throw new Error("Invalid decimal amount.");
    }
    wholeStr = wholePart.replace(/[.,]/g, "");
    fracStr = rawFrac.padEnd(2, "0");
  } else {
    if (/[.,]/.test(body) && !/^\d{1,3}([.,]\d{3})+$/.test(body)) {
      throw new Error(`Invalid thousands grouping in amount: ${raw}`);
    }
    wholeStr = body.replace(/[.,]/g, "");
  }

  const whole = wholeStr.replace(/^0+/, "");
  if (whole.length > 14) throw new Error("Amount exceeds safe integer range.");
  const minor = Number(BigInt(sign) * (BigInt(whole || "0") * 100n + BigInt(fracStr)));
  if (!Number.isSafeInteger(minor)) {
    throw new Error(`Amount exceeds safe integer range: ${raw}`);
  }
  return minor;
}

export function isStatementInterestCredit(normalizedDescription: string, amountMinor: number): boolean {
  return amountMinor > 0 && /\b(?:intereses?|rendimientos?|interest)\b/.test(normalizedDescription);
}

export function classifyStatementRow(
  description: string,
  signedAmountMinor: number,
  isLiability = false,
): { kind: ImportEntryKind; categorySlug: string } {
  const norm = description
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();

  if (/\b(4x1000|gmf|gravamen\s+movimiento|impuesto\s+4x1000)\b/.test(norm)) {
    return { kind: "fee_or_tax", categorySlug: "gmf" };
  }
  if (!isLiability && isStatementInterestCredit(norm, signedAmountMinor)) {
    return { kind: "income", categorySlug: "other_income" };
  }
  if (/\b(cuota\s+de\s+manejo|intereses?\s+corrientes?|comision\s+bancaria)\b/.test(norm)) {
    return { kind: "fee_or_tax", categorySlug: "finance_charges" };
  }
  if (isLiability && signedAmountMinor > 0) {
    return { kind: "card_payment", categorySlug: "card_payment" };
  }
  if (signedAmountMinor > 0) {
    if (/\b(nomina|salario|sueldo|payroll)\b/.test(norm)) {
      return { kind: "income", categorySlug: "salary" };
    }
    return { kind: "income", categorySlug: "other_income" };
  }
  if (/\b(d1|ara|exito|carulla|jumbo|olimpica|rappi|uber\s*eats|restaurante|cafe|supermercado)\b/.test(norm)) {
    return { kind: "expense", categorySlug: "food" };
  }
  if (/\b(uber|didi|cabify|transmilenio|metro|terpel|primax|peaje|gasolina)\b/.test(norm)) {
    return { kind: "expense", categorySlug: "transport" };
  }
  if (/\b(epm|enel|vanti|etb|claro|movistar|tigo|acueducto|energia|internet)\b/.test(norm)) {
    return { kind: "expense", categorySlug: "utilities" };
  }
  if (/\b(spotify|netflix|apple\.com|google\s+one|icloud|youtube|chatgpt|claude|openai|prime\s+video)\b/.test(norm)) {
    return { kind: "expense", categorySlug: "subscriptions" };
  }
  return { kind: "expense", categorySlug: "other" };
}

export function cleanStatementCell(text: string): string {
  const value = text.trim();
  return /^(?:null|undefined)$/i.test(value) ? "" : value;
}

export function normalizeStatementText(text: string): string {
  return text.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().trim();
}

export function resolveStatementPeriod(start: string, end: string, year?: number): StatementPeriod | null {
  const fullStart = parseStatementDate(start);
  const fullEnd = parseStatementDate(end);
  const endYear = fullEnd ? Number(fullEnd.slice(0, 4)) : year;
  const startYear = fullStart ? Number(fullStart.slice(0, 4)) : endYear;
  let first = fullStart ?? parseStatementDate(start, startYear);
  let last = fullEnd ?? parseStatementDate(end, endYear ?? startYear);
  if (first && last && first > last) {
    if (!fullStart && startYear) first = parseStatementDate(start, startYear - 1);
    else if (!fullEnd && startYear) last = parseStatementDate(end, startYear + 1);
  }
  return first && last && first <= last ? { start: first, end: last } : null;
}

export function parseStatementPeriodDate(raw: string, period: StatementPeriod | null): string | null {
  const full = parseStatementDate(raw);
  if (!period) return full;
  if (full) return full >= period.start && full <= period.end ? full : null;

  for (let year = Number(period.start.slice(0, 4)); year <= Number(period.end.slice(0, 4)); year++) {
    const date = parseStatementDate(raw, year);
    if (date && date >= period.start && date <= period.end) return date;
  }
  return null;
}

export function tryParseStatementAmountMinor(raw: string | undefined): number | null {
  if (!raw?.trim()) return null;
  try {
    return parseStatementAmountMinor(raw);
  } catch {
    return null;
  }
}

interface StatementAmountFields {
  amount?: string;
  debit?: string;
  credit?: string;
  balance?: string;
}

export function resolveStatementAmounts(
  fields: StatementAmountFields,
  previousBalance: number | null = null,
  invertSign = false,
) {
  const hasAmount = (raw: string | undefined) => Boolean(raw?.trim() && !/^[-–—−]$/.test(raw.trim()));
  let amountMinor = tryParseStatementAmountMinor(fields.amount);
  if (!hasAmount(fields.amount)) {
    const debit = tryParseStatementAmountMinor(fields.debit);
    const credit = tryParseStatementAmountMinor(fields.credit);
    const valid = (!hasAmount(fields.debit) || debit !== null) && (!hasAmount(fields.credit) || credit !== null);
    if (valid && (debit !== null || credit !== null)) {
      amountMinor = Number(BigInt(Math.abs(credit ?? 0)) - BigInt(Math.abs(debit ?? 0)));
    }
  }
  if (invertSign && amountMinor !== null) amountMinor = -amountMinor;
  const rawBalanceMinor = tryParseStatementAmountMinor(fields.balance);
  const balanceMatches = previousBalance === null || rawBalanceMinor === null || amountMinor === null
    ? null
    : BigInt(previousBalance) + BigInt(amountMinor) === BigInt(rawBalanceMinor);
  return { amountMinor, rawBalanceMinor, balanceMatches };
}

export function detectStatementCurrency(text: string): TreasuryCurrency | undefined {
  // A dollar symbol alone is shared by several currencies and identifies none.
  const declared = new Set(
    [...normalizeStatementText(text).matchAll(/\b(?:moneda|currency|divisa)(?:\s+(?:de la cuenta|del extracto|of account))?\s*[:=-]?\s*(cop|usd|eur)\b/g)]
      .map((match) => match[1].toUpperCase() as TreasuryCurrency),
  );
  if (declared.size) return declared.size === 1 ? [...declared][0] : undefined;
  const marked = new Set<TreasuryCurrency>();
  for (const match of text.matchAll(/(€|US\s*\$|\b(?:COP|USD|EUR))\s*[$+−-]?\s*(?=[\d.,])|\d\s+(COP|USD|EUR)\b/gi)) {
    const marker = (match[1] ?? match[2]).toUpperCase();
    marked.add(marker === "€" ? "EUR" : marker.startsWith("US") ? "USD" : marker as TreasuryCurrency);
  }
  return marked.size === 1 ? [...marked][0] : undefined;
}

export function hasStatementCurrencyMismatch(
  statement: { currency?: TreasuryCurrency },
  destinationCurrency: TreasuryCurrency,
): boolean {
  return statement.currency !== undefined && statement.currency !== destinationCurrency;
}
