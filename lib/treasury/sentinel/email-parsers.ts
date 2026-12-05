import type { TreasuryAccountSummary, TreasuryCurrency } from "../ledger.ts";
import {
  normalizeStatementText, parseStatementDate, PDF_MONEY, tryParseStatementAmountMinor,
} from "../importers/parse-utils.ts";
import { limitAlertText, plainAlertText } from "../../../workers/treasury-email-sentinel/src/alert-text.ts";
import { pruneAlertFooters } from "../../../workers/treasury-email-sentinel/src/anti-otp.ts";

export interface SentinelEmail {
  sender: string;
  subject: string;
  body: string;
  messageId?: string;
  date?: string;
}

export type AlertDirection = "debit" | "credit" | "unknown";

interface AlertProfile {
  institution: string;
  identity: RegExp;
  bodyIdentity?: RegExp;
  debit: RegExp;
  credit: RegExp;
  currency?: TreasuryCurrency;
}

const defaultDebit = /\b(?:compra(?:s|ste)?|consumo|pagaste|pago(?:s)?(?:\s+(?:pse|qr|factura|por|en|de|a|exitoso|realizado|aprobado))?|retiro|retiraste|avance|enviaste|envio|transferencia\s+(?:enviada|realizada|saliente|exitosa)|transferiste|usaste\s+tu\s+tarjeta|hiciste\s+(?:una\s+compra|un\s+pago|una\s+transferencia)|debited|purchase(?:d)?|paid|you'?ve\s+paid|spent|charged|bought|withdrawal|withdrew|transferred|sent\s+(?:money|a\s+payment|a\s+transfer)|payment\s+(?:sent|to|at|made|approved))\b/;
const defaultCredit = /\b(?:recibiste|recibido|recepcion(?:\s+de)?\s+transferencia|transferencia\s+(?:recibida|entrante)|pago\s+recibido|consignacion(?:\s+recibida)?|abono|devolucion|reembolso|te\s+lleg(?:o|aron)|te\s+envi(?:o|aron)|te\s+transfiri(?:o|eron)|te\s+pagaron|te\s+mandaron|te\s+consignaron|recarga\s+exitosa|payment\s+received|transfer\s+received|you'?ve\s+received|received|sent\s+you|paid\s+you|credit(?:ed)?|deposit(?:ed)?|refund(?:ed)?|cashback)\b/;

export const SENTINEL_INSTITUTION_PROFILES: readonly AlertProfile[] = [
  { institution: "Bancolombia", identity: /\bbancolombia(?:\.com)?\b/, debit: defaultDebit, credit: defaultCredit, currency: "COP" },
  { institution: "Banco de Bogotá", identity: /\b(?:banco de bogota|bancodebogota(?:\.com)?)\b/, debit: defaultDebit, credit: defaultCredit, currency: "COP" },
  {
    institution: "GuamaCard",
    identity: /\bguama(?:[\s._-]*(?:card|s\.?\s*a\.?\s*s\.?))?\b/,
    bodyIdentity: /\bguama(?:[\s._-]*(?:card|s\.?\s*a\.?\s*s\.?))\b/,
    debit: defaultDebit,
    credit: defaultCredit,
    currency: "COP",
  },
  {
    institution: "RappiCard", identity: /\brappi[\s.-]?card\b/,
    debit: /\b(?:compra(?:s|ste)?|pagaste|consumo|avance|usaste\s+tu\s+tarjeta|paid|you'?ve\s+paid|purchase(?:d)?|spent|charged)\b/,
    credit: /\b(?:pago(?:s)?\s+(?:recibido|aplicado|exitoso|realizado\s+a\s+tu\s+(?:rappi[\s.-]?card|tarjeta)|a\s+tu\s+(?:rappi[\s.-]?card|tarjeta)|de\s+tu\s+(?:rappi[\s.-]?card|tarjeta))|abono|reembolso|devolucion|devolvimos|refund(?:ed)?|cashback)\b/,
    currency: "COP",
  },
  {
    institution: "RappiPay",
    identity: /\brappi[\s.-]?(?:pay|cuenta)\b|^rappi$/,
    bodyIdentity: /\brappi[\s.-]?(?:pay|cuenta)\b/,
    debit: defaultDebit,
    credit: defaultCredit,
    currency: "COP",
  },
  {
    institution: "Global66", identity: /\bglobal\s*66\b/,
    debit: /\b(?:compra(?:s|ste)?|pagaste|pago(?:s)?|enviaste|envio|convertiste|retiro|transferiste)\b/,
    credit: /\b(?:recibiste|recibido|abono|recargaste|recarga|devolucion|reembolso)\b/,
  },
  {
    institution: "Nu",
    identity: /\b(?:nu\s+colombia|cuenta\s+nu|tarjeta\s+nu|nubank|nu\.com\.co)\b|^nu$/,
    bodyIdentity: /\b(?:nu\s+colombia|cuenta\s+nu|tarjeta\s+nu|nubank|nu\.com\.co|nu\s*[:|-]|hola[^\n]{0,40}\bnu\b)\b/,
    debit: defaultDebit,
    credit: defaultCredit,
    currency: "COP",
  },
  {
    institution: "Lulo Bank",
    identity: /\b(?:lulo(?:\s*bank)?|lulobank)\b/,
    debit: defaultDebit,
    credit: defaultCredit,
    currency: "COP",
  },
  { institution: "Ualá", identity: /\buala(?:\.com\.co)?\b/, debit: defaultDebit, credit: defaultCredit, currency: "COP" },
  { institution: "dale!", identity: /\bdale!(?:\s|$)|\bsoy\s+dale\b|\bdale\s+colombia\b|^dale$/, debit: defaultDebit, credit: defaultCredit, currency: "COP" },
  { institution: "Nequi", identity: /\bnequi(?:\.com)?\b/, debit: defaultDebit, credit: defaultCredit, currency: "COP" },
];

export function sentinelInstitutionProfile(hint: string, isBody = false): AlertProfile | null {
  const normalized = normalizeStatementText(hint);
  if (!normalized) return null;
  return SENTINEL_INSTITUTION_PROFILES.find((profile) =>
    (isBody && profile.bodyIdentity ? profile.bodyIdentity : profile.identity).test(normalized),
  ) ?? null;
}

export function sentinelInstitution(hint: string): string | null {
  return sentinelInstitutionProfile(hint)?.institution ?? null;
}

const moneyPattern = new RegExp(String.raw`(?<![\w.,])${PDF_MONEY}(?!\w|[.,]\d)`, "gi");
const markedMoney = /[$€]|\b(?:USD|COP|EUR)\b/i;

// Secondary/ancillary amounts (balances, credit limits, Nu 4x1000 GMF, BdB cash-advance commission)
// are isolated before primary amount selection so they never overwrite or cause ambiguity.
const secondaryAmountLine = new RegExp(
  String.raw`(?:^|\n)[^\S\n]*(?:saldo(?:\s+(?:disponible|actual|anterior|final|total|nuevo))?|nuevo\s+saldo|balance(?:\s+available)?|cupo(?:\s+(?:disponible|actual|total))?|impuesto(?:\s+(?:del?\s+)?)?4\s*x\s*1[.,]?000|4\s*x\s*1[.,]?000|gmf|gravamen(?:\s+[\w\s]{0,20})?|comisi[oó]n(?:\s+(?:por|del?)\s+[\w\s]{0,25})?|costo(?:\s+(?:de\s+la\s+transacci[oó]n|del?\s+avance|de\s+env[ií]o|por\s+retiro))?|tarifa|iva|fee)[^\S\n]*:?[^\S\n]*(?:\n(?=[^\S\n]*(?:[$€]|\b(?:COP|USD|EUR)\b|\d)))?[^\n]*`,
  "gi",
);
const inlineSecondaryClause = new RegExp(
  [
    String.raw`\(\s*(?:\+\s*)?${PDF_MONEY}\s*(?:de\s+|por\s+)?(?:impuesto\s+(?:del?\s+)?)?(?:4\s*x\s*1[.,]?000|gmf|comisi[oó]n|costo|tarifa|iva|fee)\b[^)]*\)`,
    String.raw`(?:,?\s*(?:m[aá]s|\+|con|incluye|se\s+cobr[oó]|cobro\s+de)\s+(?:un[ao]?\s+)?(?:impuesto\s+(?:del?\s+)?)?(?:4\s*x\s*1[.,]?000|gmf|comisi[oó]n(?:\s+(?:de|por)\s+[\w\s]{0,20})?|costo(?:\s+(?:de|del?)\s+[\w\s]{0,20})?|tarifa|iva|fee)\s*(?:de|por|:)?\s*${PDF_MONEY})`,
    String.raw`(?:${PDF_MONEY}\s+(?:de|por)\s+(?:impuesto\s+(?:del?\s+)?)?(?:4\s*x\s*1[.,]?000|gmf|comisi[oó]n|costo|tarifa|iva|fee)\b)`,
    String.raw`\b(?:impuesto\s+(?:del?\s+)?4\s*x\s*1[.,]?000|4\s*x\s*1[.,]?000|gmf|comisi[oó]n(?:\s+(?:del?\s+|por\s+)[\w\s]{0,20})?|costo\s+del?\s+(?:avance|retiro|env[ií]o|transacci[oó]n))\s*(?:de|por|:)?\s*${PDF_MONEY}`,
  ].join("|"),
  "gi",
);

// Unambiguous currency-less amount pattern for domestic SMS/push (e.g. BdB "compra por 18,900", Nu "Recibiste 8.000,00").
const contextualSmsAmountPattern = /\b(?:compra(?:ste)?|consumo|pagaste|pago(?:\s+(?:pse|qr|exitoso|realizado))?|retiro|retiraste|avance|transferencia(?:\s+(?:enviada|recibida))?|transferiste|enviaste|recibiste|te\s+lleg(?:[oó]|aron)|abono)(?![\p{L}\p{N}_])(?:[^.\n;]{0,45}?\b(?:por(?:\s+un\s+valor\s+de)?|valor(?:\s+de)?|monto(?:\s+de)?|de)\s*:?\s*|\s+)(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d{4,}(?:[.,]\d{1,2}))(?![\w]|[.,]\d)/giu;

const securitySensitive = /https?:\/\/[^\s]+|www\.[^\s]+|[\w.+-]+@[\w.-]+\.[a-z]{2,}|\b\d{9,}\b/gi;

const forwardedMarker = /^(?:-+ *)?(?:begin forwarded message|forwarded message|inicio del mensaje reenviado|mensaje reenviado)(?: *-+|:)? *$/im;
const forwardedHeader = /(?:^|\s)(from|de|subject|asunto|date|fecha|to|para|cc|reply-to)\s*:\s*/gi;
const forwardPrefix = /^(?:(?:fwd?|rv)\s*:\s*)+/i;

// Dates: ISO, DD/MM/YYYY, DD/MM/YY, Spanish/English long dates (rejecting truncated tokens like 30/11/2re-b).
const MONTH_NAMES = "enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|octubre|noviembre|diciembre|january|february|march|april|may|june|july|august|september|october|november|december|ene|feb|mar|abr|jun|jul|ago|sep|sept|oct|nov|dic|jan|apr|aug|dec";
const strictDatePattern = new RegExp(
  String.raw`(?<![\d/.-])(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)?|\d{1,2}[-/]\d{1,2}[-/](?:\d{4}|\d{2})|\d{1,2}(?:\s+de)?[\s-]+(?:${MONTH_NAMES})\.?,?(?:\s+de)?[\s-]+\d{4}|(?:${MONTH_NAMES})\.?\s+\d{1,2},?\s+\d{4})(?![\d/a-zA-Z])`,
  "gi",
);
const invertedBancolombiaTime = /\bel\s+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?\s*m\.?)?\s+a\s+las\b/i;
const standardTimePattern = /(?:^|[\s,])(?:(?:a\s+las?|hora\s*:?|at)\s*)?(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*([ap])\.?\s*m\.?)?(?![:\d])/gi;

const brebTransfer = new RegExp(
  String.raw`\btransferiste\s+(?<amount>${PDF_MONEY})\s+a\s+la\s+llave\s+(?<key>.+?)(?:\s+desde\s+(?:tu\s+)?cuenta(?:\s+(?:de\s+)?(?:ahorros|corriente))?\s*(?:(?:no\.?|nro\.?|#)\s*)?[*•·xX]*\s*(?<last4>\d{4}))?\s+a\s+(?<recipient>[^\n.;]+?)(?=\s+(?:el\s+(?:(?<date>\d{1,2}[-/]\d{1,2}[-/](?:\d{4}|\d{2}))|\d)|a\s+las\b|con\s+bre-?b\b)|[.;](?:\s|$)|$)`,
  "i",
);

const KNOWN_LABELS = new Set([
  "valor", "valor de la compra", "valor transaccion", "valor de la transaccion", "monto", "monto enviado",
  "monto recibido", "importe", "total", "comercio", "establecimiento", "merchant", "descripcion",
  "nombre del comercio", "lugar", "beneficiario", "destinatario", "nombre del beneficiario",
  "nombre del destinatario", "para", "enviado a", "pagado a", "transferido a", "titular destino",
  "remitente", "nombre del remitente", "ordenante", "de", "enviado por", "recibido de", "pagador",
  "origen", "cuenta origen", "producto origen", "desde", "destino", "cuenta destino", "producto destino",
  "hacia", "tarjeta", "cuenta", "producto", "medio de pago", "metodo de pago", "forma de pago",
  "payment method", "numero de tarjeta", "no. de cuenta", "fecha", "fecha y hora", "fecha de la transaccion", "hora",
]);

// Unambiguous structural labels safe to match on single-line HTML table rows without colons (e.g. "Comercio Uber Trip").
const COLONLESS_INLINE_LABELS: readonly string[] = [
  "valor de la transaccion", "valor de la compra", "valor transaccion", "nombre del beneficiario",
  "nombre del destinatario", "nombre del remitente", "nombre del comercio", "fecha de la transaccion",
  "fecha y hora", "metodo de pago", "medio de pago", "forma de pago", "payment method",
  "monto enviado", "monto recibido", "cuenta origen", "cuenta destino", "producto origen",
  "producto destino", "titular destino", "establecimiento", "beneficiario", "destinatario",
  "comercio", "merchant", "remitente", "ordenante", "importe", "monto", "valor", "total", "fecha", "hora",
];

const PRIMARY_AMOUNT_LABELS = new Set([
  "valor", "valor de la compra", "valor transaccion", "valor de la transaccion",
  "monto", "monto enviado", "monto recibido", "importe", "total",
]);
const ORIGIN_LABELS = new Set(["origen", "cuenta origen", "producto origen", "desde"]);
const DESTINATION_LABELS = new Set(["destino", "cuenta destino", "producto destino", "hacia"]);
const MERCHANT_LABELS = new Set([
  "comercio", "establecimiento", "merchant", "descripcion", "nombre del comercio", "lugar",
]);
const OUTFLOW_COUNTERPARTY_LABELS = new Set([
  "beneficiario", "destinatario", "nombre del beneficiario", "nombre del destinatario",
  "para", "enviado a", "pagado a", "transferido a", "titular destino",
]);
const INFLOW_COUNTERPARTY_LABELS = new Set([
  "remitente", "nombre del remitente", "ordenante", "enviado por", "recibido de", "pagador",
]);

export interface DirectionalLast4Hints {
  account_hint_last4: string | null;
  counterparty_hint_last4: string | null;
  origin_last4: string | null;
  destination_last4: string | null;
}

export interface ParsedAlert {
  institution_hint: string | null;
  account_hint_last4: string | null;
  counterparty_hint_last4?: string | null;
  direction: AlertDirection;
  amount_minor: number | null;
  currency: TreasuryCurrency | null;
  occurred_at: string | null;
  booking_date: string | null;
  merchant_or_desc: string | null;
  raw_summary_sanitized: string;
  parse_status: "parsed" | "needs_review";
}

export interface InternalTransferSuggestion {
  isInternalTransfer: true;
  entryKind: "transfer" | "card_payment";
  accountId: string;
  counterAccountId: string;
}

export const bogotaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/Bogota", year: "numeric", month: "2-digit", day: "2-digit",
});

export function parseAlertMoneyToken(raw: string, defaultCurrency?: TreasuryCurrency): { amount: number; currency: TreasuryCurrency | null } | null {
  const cleaned = raw.trim().replace(/[.,;:!?]+$/, "").trim();
  if (!cleaned) return null;
  const amount = tryParseStatementAmountMinor(cleaned);
  if (!amount) return null;
  return {
    amount: Math.abs(amount),
    currency: moneyCurrency(cleaned, defaultCurrency),
  };
}

function moneyCurrency(token: string, defaultCurrency: TreasuryCurrency | undefined): TreasuryCurrency | null {
  if (/\bEUR\b|€/i.test(token)) return "EUR";
  if (/\bUSD\b|\bUS\s*\$/i.test(token)) return "USD";
  if (/\bCOP\b/i.test(token)) return "COP";
  return defaultCurrency ?? null;
}

function stripSecondaryAmounts(text: string): string {
  return text
    .replace(secondaryAmountLine, "\n")
    .replace(inlineSecondaryClause, " ");
}

function extractLabeledFields(text: string): Map<string, string> {
  const fields = new Map<string, string>();
  const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const colon = line.match(/^([^:\n]{2,36}):\s*(.*)$/);
    if (colon) {
      const key = normalizeStatementText(colon[1]);
      const value = colon[2].trim();
      if (KNOWN_LABELS.has(key)) {
        if (value) {
          if (!fields.has(key)) fields.set(key, value);
        } else if (i + 1 < lines.length) {
          const next = lines[i + 1];
          const nextKey = normalizeStatementText(next.replace(/:$/, ""));
          if (!KNOWN_LABELS.has(nextKey) && !fields.has(key)) {
            fields.set(key, next);
            i++;
          }
        }
      }
      continue;
    }
    // Two-line HTML table row without colon (e.g. "Valor\n$30.500")
    const bareKey = normalizeStatementText(line);
    if (KNOWN_LABELS.has(bareKey) && i + 1 < lines.length && !fields.has(bareKey)) {
      const next = lines[i + 1];
      const nextKey = normalizeStatementText(next.replace(/:$/, ""));
      if (!KNOWN_LABELS.has(nextKey)) {
        fields.set(bareKey, next);
        i++;
      }
      continue;
    }
    // Single-line HTML table row without colon (e.g. "Monto $13.911", "Comercio Uber Trip", "Método de pago *2002")
    for (const label of COLONLESS_INLINE_LABELS) {
      if (bareKey.startsWith(label + " ") && !fields.has(label)) {
        const value = sliceAfterNormalizedPrefix(line, label.length).trim();
        if (value) fields.set(label, value);
        break;
      }
    }
  }
  return fields;
}

function sliceAfterNormalizedPrefix(raw: string, normalizedLen: number): string {
  let seen = 0;
  let idx = 0;
  for (const ch of raw) {
    if (seen >= normalizedLen) break;
    const norm = normalizeStatementText(ch);
    seen += norm.length > 0 ? norm.length : /\s/.test(ch) ? 1 : 0;
    idx += ch.length;
  }
  return raw.slice(idx);
}

function readAmount(text: string, profile?: AlertProfile | null, accountCurrency?: TreasuryCurrency) {
  const transactionalText = stripSecondaryAmounts(text);
  const effectiveCurrency = accountCurrency ?? profile?.currency;
  const tokens = [...transactionalText.matchAll(moneyPattern)].flatMap((match) => {
    const token = match[0].trim();
    if (!markedMoney.test(token)) return [];
    const parsed = parseAlertMoneyToken(token, effectiveCurrency);
    if (!parsed) return [];
    return [{ ...parsed, index: match.index }];
  });

  const [first, second] = tokens;
  if (first && second && tokens.length === 2 && profile?.institution === "Global66" &&
      first.currency && second.currency && first.currency !== second.currency &&
      /\bconvertiste\s*$/i.test(transactionalText.slice(0, first.index).trim()) &&
      /\ba\s*$/i.test(transactionalText.slice(first.index, second.index).trim())) return first;

  if (first) {
    // Repeated copies of the same amount are common in subjects and bodies.
    return tokens.every((token) => token.amount === first.amount && token.currency === first.currency) ? first : null;
  }

  // Fallback for currency-less amounts in unambiguous domestic SMS context (e.g. BdB "compra por 18,900 fue aprobada").
  if (effectiveCurrency) {
    const smsMatches = [...transactionalText.matchAll(contextualSmsAmountPattern)].flatMap((match) => {
      const rawNum = match[1];
      const parsed = parseAlertMoneyToken(rawNum, effectiveCurrency);
      return parsed ? [parsed] : [];
    });
    const [smsFirst] = smsMatches;
    if (smsFirst && smsMatches.every((item) => item.amount === smsFirst.amount)) {
      return smsFirst;
    }
  }

  return null;
}

function readLabeledAmount(fields: Map<string, string>, profile?: AlertProfile | null, accountCurrency?: TreasuryCurrency) {
  const effectiveCurrency = accountCurrency ?? profile?.currency;
  const found: Array<{ amount: number; currency: TreasuryCurrency | null }> = [];
  for (const label of PRIMARY_AMOUNT_LABELS) {
    const val = fields.get(label);
    if (!val) continue;
    const marked = [...val.matchAll(moneyPattern)].flatMap((m) => {
      const token = m[0].trim();
      if (!markedMoney.test(token)) return [];
      const parsed = parseAlertMoneyToken(token, effectiveCurrency);
      return parsed ? [parsed] : [];
    });
    if (marked.length === 1) {
      found.push(marked[0]);
    } else if (marked.length === 0 && effectiveCurrency) {
      const plain = val.match(/^(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2}))$/);
      const parsed = plain ? parseAlertMoneyToken(plain[1], effectiveCurrency) : null;
      if (parsed) found.push(parsed);
    }
  }
  const [first] = found;
  return first && found.every((item) => item.amount === first.amount && item.currency === first.currency) ? first : null;
}

const nonDirectionalLabelPhrase = /\b(?:(?:metodo|medio|forma|tipo|canal|modalidad|fecha|comprobante|resumen|detalle|link|boton)\s+de\s+pago|payment\s+method)\b/g;

function readDirection(text: string, profile?: AlertProfile | null): AlertDirection {
  const cleaned = text.replace(nonDirectionalLabelPhrase, " ");
  // Prefer explicit credits over generic payment wording such as "pago recibido".
  if ((profile?.credit ?? defaultCredit).test(cleaned) || defaultCredit.test(cleaned)) return "credit";
  if ((profile?.debit ?? defaultDebit).test(cleaned) || defaultDebit.test(cleaned)) return "debit";
  return "unknown";
}

function extractTimeParts(text: string): { hour: string; minute: string; second: string } | null {
  const inverted = text.match(invertedBancolombiaTime);
  if (inverted) {
    const normalized = normalizeTimeMatch(inverted[1], inverted[2], inverted[3], inverted[4]);
    if (normalized) return normalized;
  }

  for (const match of text.matchAll(standardTimePattern)) {
    const normalized = normalizeTimeMatch(match[1], match[2], match[3], match[4]);
    if (normalized) return normalized;
  }
  return null;
}

function normalizeTimeMatch(
  rawHour: string,
  rawMinute: string,
  rawSecond?: string,
  period?: string,
): { hour: string; minute: string; second: string } | null {
  const hour = Number(rawHour);
  const minute = Number(rawMinute);
  const second = Number(rawSecond ?? "0");
  if (minute > 59 || second > 59) return null;
  if (period) {
    if (hour < 1 || hour > 12) return null;
    const h24 = (hour % 12) + (period.toLowerCase() === "p" ? 12 : 0);
    return { hour: String(h24).padStart(2, "0"), minute: rawMinute, second: String(second).padStart(2, "0") };
  }
  if (hour > 23) return null;
  return { hour: String(hour).padStart(2, "0"), minute: rawMinute, second: String(second).padStart(2, "0") };
}

export function normalizeAlertDateTime(text: string, headerDate?: string, preferredDate?: string): {
  occurred_at: string | null;
  booking_date: string | null;
} {
  const dateSource = preferredDate && text.includes(preferredDate) ? text.slice(text.indexOf(preferredDate)) : text;
  let parsedDate: string | null = null;
  let dateInlineTime: string | null = null;

  for (const match of dateSource.matchAll(strictDatePattern)) {
    const rawToken = match[0];
    const iso = parseStatementDate(rawToken);
    if (iso) {
      parsedDate = iso;
      const embedded = rawToken.match(/[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
      if (embedded) dateInlineTime = `${embedded[1]}:${embedded[2]}:${embedded[3] ?? "00"}`;
      break;
    }
  }

  let timeMs = headerDate && /\b(?:GMT|UTC)|[+-]\d\d:?\d\d|Z$/i.test(headerDate) ? Date.parse(headerDate) : NaN;

  if (parsedDate) {
    const timeParts = dateInlineTime
      ? { hour: dateInlineTime.slice(0, 2), minute: dateInlineTime.slice(3, 5), second: dateInlineTime.slice(6, 8) }
      : extractTimeParts(dateSource) ?? extractTimeParts(text);
    if (timeParts) {
      const local = Date.parse(`${parsedDate}T${timeParts.hour}:${timeParts.minute}:${timeParts.second}-05:00`);
      if (Number.isFinite(local)) timeMs = local;
    }
  }

  const occurred_at = Number.isFinite(timeMs) ? new Date(timeMs).toISOString() : null;
  const booking_date = parsedDate ?? (occurred_at ? bogotaDate.format(new Date(timeMs)) : null);
  return { occurred_at, booking_date };
}

const last4Patterns: readonly RegExp[] = [
  /[*•·xX]+\s*(\d{4})(?!\d)/i,
  /\b(?:terminad[ao]\s+en|finalizad[ao]\s+en|ending\s+in)\s+(\d{4})(?!\d)/i,
  /\b(?:no\.?|nro\.?|num\.?)\s*[*•·xX]*\s*(\d{4})(?!\d)/i,
  /\b(?:tarjeta|t\.?\s*(?:cred|deb)\.?|cuenta)(?:\s+(?:de\s+)?(?:ahorros|corriente|cr[eé]dito|d[eé]bito|virtual|f[ií]sica|origen|destino))?\s+(?:(?:no\.?|nro\.?|#)\s*)?[*•·xX]*\s*(\d{4})(?!\d)/i,
];

function extractLast4FromSnippet(snippet: string): string | null {
  for (const pattern of last4Patterns) {
    const match = snippet.match(pattern);
    if (match?.[1]) return match[1];
  }
  return null;
}

export function extractDirectionalLast4(
  text: string,
  direction: AlertDirection,
  fields?: Map<string, string>,
): DirectionalLast4Hints {
  const labeled = fields ?? extractLabeledFields(text);
  let originLast4: string | null = null;
  let destinationLast4: string | null = null;

  for (const key of ORIGIN_LABELS) {
    const val = labeled.get(key);
    if (val) {
      originLast4 = extractLast4FromSnippet(val) ?? originLast4;
    }
  }
  for (const key of DESTINATION_LABELS) {
    const val = labeled.get(key);
    if (val) {
      destinationLast4 = extractLast4FromSnippet(val) ?? destinationLast4;
    }
  }

  // Prose directional cues when not already resolved by labels.
  if (!originLast4) {
    const originProse = text.match(/\b(?:desde|de)\s+(?:tu\s+|la\s+)?(?:cuenta|tarjeta|t\.?\s*(?:cred|deb)\.?|producto)\b[^.\n;]{0,55}/i);
    if (originProse) originLast4 = extractLast4FromSnippet(originProse[0]);
  }
  if (!destinationLast4) {
    const destProse = text.match(/\b(?:a|en|hacia)\s+(?:tu\s+|la\s+)?(?:cuenta|tarjeta|t\.?\s*(?:cred|deb)\.?|producto)\b[^.\n;]{0,55}/i);
    if (destProse) destinationLast4 = extractLast4FromSnippet(destProse[0]);
  }

  const genericLast4 = extractLast4FromSnippet(text);

  if (direction === "credit") {
    const own = destinationLast4 ?? genericLast4;
    const counter = originLast4 && originLast4 !== own ? originLast4 : null;
    return { account_hint_last4: own, counterparty_hint_last4: counter, origin_last4: originLast4, destination_last4: destinationLast4 };
  }
  if (direction === "debit") {
    const own = originLast4 ?? genericLast4;
    const counter = destinationLast4 && destinationLast4 !== own ? destinationLast4 : null;
    return { account_hint_last4: own, counterparty_hint_last4: counter, origin_last4: originLast4, destination_last4: destinationLast4 };
  }
  return {
    account_hint_last4: originLast4 ?? destinationLast4 ?? genericLast4,
    counterparty_hint_last4: originLast4 && destinationLast4 && originLast4 !== destinationLast4 ? destinationLast4 : null,
    origin_last4: originLast4,
    destination_last4: destinationLast4,
  };
}

function accountMatchesLast4(
  account: Pick<TreasuryAccountSummary, "last4" | "aliases">,
  last4: string,
): boolean {
  if (account.last4 === last4) return true;
  return Boolean(account.aliases?.some((alias) => alias.kind === "last4" && alias.value === last4));
}

export function detectInternalTransferFromHints(
  alert: Pick<ParsedAlert, "account_hint_last4" | "counterparty_hint_last4" | "direction" | "currency" | "raw_summary_sanitized">,
  accounts: readonly Pick<TreasuryAccountSummary, "id" | "account_type" | "currency" | "last4" | "aliases" | "is_archived">[],
): InternalTransferSuggestion | null {
  const directional = extractDirectionalLast4(alert.raw_summary_sanitized ?? "", alert.direction);
  const primaryLast4 = alert.account_hint_last4 ?? directional.account_hint_last4;
  const counterLast4 = alert.counterparty_hint_last4 ?? directional.counterparty_hint_last4;
  if (!primaryLast4 || !counterLast4 || primaryLast4 === counterLast4) return null;

  const active = accounts.filter((acc) => !acc.is_archived && (!alert.currency || acc.currency === alert.currency));
  const primaryMatches = active.filter((acc) => accountMatchesLast4(acc, primaryLast4));
  const counterMatches = active.filter((acc) => accountMatchesLast4(acc, counterLast4));
  if (primaryMatches.length !== 1 || counterMatches.length !== 1) return null;
  const primary = primaryMatches[0];
  const counter = counterMatches[0];
  if (primary.id === counter.id || primary.currency !== counter.currency) return null;

  const isCardPayment =
    (alert.direction === "debit" && primary.account_type !== "liability_credit_card" && primary.account_type !== "liability_loan" &&
      counter.account_type === "liability_credit_card") ||
    (alert.direction === "credit" && primary.account_type === "liability_credit_card" &&
      counter.account_type !== "liability_credit_card" && counter.account_type !== "liability_loan");

  return {
    isInternalTransfer: true,
    entryKind: isCardPayment ? "card_payment" : "transfer",
    accountId: primary.id,
    counterAccountId: counter.id,
  };
}

const trailingStatusPhrase = /(?:[\s,.-]+(?:fue|ha\s+sido|est[aá]|result[oó]|was)\s+(?:aprobad[ao]|exitos[ao]|realizad[ao]|completad[ao]|confirmad[ao]|procesad[ao]|approved|completed|confirmed)|[\s,.-]+(?:aprobad[ao]|exitos[ao]|approved))[\s.!]*$/i;

function cleanMerchant(raw: string): string {
  const stripped = raw
    .replace(securitySensitive, " ")
    .replace(/\s+/g, " ")
    .replace(/^[\s:,-]+|[\s:,-]+$/g, "")
    .replace(trailingStatusPhrase, "")
    .replace(/^[\s:,-]+|[\s:,-]+$/g, "");
  return stripped
    .replace(/\.(?:\s*)$/, (dot) => (/\b(?:s\.a\.s?|ltda|inc|llc)\.?$/i.test(stripped) ? dot : ""))
    .trim();
}

function looksLikeMaskedAccountOnly(value: string): boolean {
  return /^(?:(?:cuenta|tarjeta|producto)\s+)?[*•·xX#\d\s.-]+$/i.test(value.trim());
}

const genericBoilerplateSubject = /^(?:(?:bancolombia|banco\s+de\s+bogota|nu(?:\s+colombia)?|lulo(?:\s+bank)?|nequi|rappicard|rappipay|global66|guama(?:card|\s+s\.?\s*a\.?\s*s\.?)?|uala|dale!?)\s*[:-]?\s*)?(?:alertas?\s+y\s+notificaciones?|alertas?(?:\s+de\s+(?:transaccion|movimiento|seguridad))?|notificacion(?:es)?(?:\s+de\s+(?:movimiento|transaccion|compra|pago|transferencia))?|aviso(?:s)?(?:\s+de\s+(?:movimiento|transaccion))?|comprobante(?:\s+de\s+(?:pago|transferencia|transaccion))?|movimiento(?:s)?|transaccion|compra\s+aprobada|pago\s+exitoso|transferencia\s+(?:recibida|enviada|exitosa)|notificacion\s+de\s+compra|purchase\s+approved|payment\s+(?:approved|received|sent))$/;

function isGenericSubjectLabel(value: string): boolean {
  const norm = normalizeStatementText(value);
  return !norm || genericBoilerplateSubject.test(norm);
}

const inlineMerchantLabel = /\b(?:comercio|establecimiento|merchant|nombre\s+del\s+comercio)\s*:?\s+([^\n.;$€]+?)(?=\s+(?:monto|valor|importe|total|m[eé]todo\s+de\s+pago|medio\s+de\s+pago|forma\s+de\s+pago|fecha|hora|tarjeta|cuenta|con\s+tu|COP|USD|EUR)\b|[.;](?:\s|$)|\n|$)/i;

function extractCounterparty(
  body: string,
  subject: string,
  direction: AlertDirection,
  fields: Map<string, string>,
  brebRecipient?: string,
): string {
  if (brebRecipient) return cleanMerchant(brebRecipient);

  // 1. Structured Label -> Value fields.
  for (const label of MERCHANT_LABELS) {
    const val = fields.get(label);
    if (val && !looksLikeMaskedAccountOnly(val)) return cleanMerchant(val);
  }
  const directionalLabels = direction === "credit" ? INFLOW_COUNTERPARTY_LABELS : OUTFLOW_COUNTERPARTY_LABELS;
  for (const label of directionalLabels) {
    const val = fields.get(label);
    if (val && !looksLikeMaskedAccountOnly(val)) return cleanMerchant(val);
  }

  const prose = stripSecondaryAmounts(body);

  // Inline merchant label inside single-line notifications (e.g. "... Monto $13.911 ... Comercio Uber Trip ... Metodo de pago *2002").
  const inlineMerchant = prose.match(inlineMerchantLabel);
  if (inlineMerchant?.[1] && !looksLikeMaskedAccountOnly(inlineMerchant[1])) {
    return cleanMerchant(inlineMerchant[1]);
  }

  // 2. Bidirectional prose extraction.
  if (direction === "credit") {
    // Supports "Recibiste <amount> de <person>", "Recibiste de <person> <amount>",
    // "Recepcion Transferencia de <person>", "Te llego dinero de <person>".
    const inflowFrom = prose.match(
      /\b(?:recibiste|recibido|recepci[oó]n(?:\s+de)?\s+transferencia|te\s+lleg(?:[oó]|aron)|te\s+envi(?:[oó]|aron)|te\s+pagaron|te\s+consignaron|te\s+mandaron|pago\s+recibido|transferencia(?:\s+recibida)?|consignaci[oó]n|abono)(?![\p{L}\p{N}_])(?:[^\n.;]|\.(?=\d)|(?<=\d)\.(?=\s+de\b))*?\b(?:de|por\s+parte\s+de)\s+(?!tu\s+cuenta\b|la\s+cuenta\b|una?\s+|el\s+|\d|[$€])([^\n;$€]+?)(?=\s+(?:por|valor|el|a\s+las|en\s+tu|en\s+la\s+cuenta|a\s+tu|desde\s+tu|con\s+tu|cuenta|tarjeta|COP|USD|EUR)\b|\s*[$€]|\s+\d{1,3}[.,]\d{3}|[.;](?:\s|$)|\n|$)/iu,
    );
    if (inflowFrom?.[1] && !looksLikeMaskedAccountOnly(inflowFrom[1])) {
      return cleanMerchant(inflowFrom[1]);
    }
    // "<person> te envió <amount>" or "Bancolombia te informa que <person> te transfirió <amount>"
    const subjectSender = prose.match(/(?:^|\n|\b(?:informa|avisa|notifica)\s+que\s+)\s*([A-ZÁÉÍÓÚÑa-záéíóúñ][^\n.,;$€]{1,70}?)\s+te\s+(?:envi[oó]|transfiri[oó]|pag[oó]|mand[oó])(?![\p{L}\p{N}_])/iu);
    if (subjectSender?.[1] && !/^(?:hola|alerta|aviso|notificaci[oó]n|bancolombia|banco)\b/i.test(subjectSender[1].trim())) {
      return cleanMerchant(subjectSender[1]);
    }
  } else {
    // Outflow bank transfer to another account holder: "a la cuenta *1234 de <person>"
    const accountHolder = prose.match(
      /\b(?:transferiste|transferencia|enviaste|pagaste|pago)\b(?:[^\n.;]|\.(?=\d))*?\ba\s+(?:la\s+)?cuenta\b(?:[^\n.;]|\.(?=\d)){0,35}?\bde\s+(?!ahorros\b|corriente\b|cr[eé]dito\b|d[eé]bito\b)([^\n;$€]+?)(?=\s+(?:por|valor|el|a\s+las|desde|con|COP|USD|EUR)\b|\s*[$€]|[.;](?:\s|$)|\n|$)/i,
    );
    if (accountHolder?.[1] && !looksLikeMaskedAccountOnly(accountHolder[1])) {
      return cleanMerchant(accountHolder[1]);
    }

    // Outflow: Spanish and English purchase/payment/transfer prose
    // ("Compraste en X", "You've paid $13.911 in Uber Trip", "Compra por $ 24.490,00 en RAPPI*PRO COLOMBIA fue APROBADA", "Transferencia a X").
    const outflowProse = prose.match(
      /\b(?:compra(?:s|ste)?|purchase(?:d)?|pagaste|pago(?:\s+(?:pse|qr|exitoso|realizado))?|payment|paid|you'?ve\s+paid|spent|charged|bought|consumo|enviaste|sent|transferiste|transferred|transferencia(?:\s+(?:enviada|realizada|exitosa))?|usaste\s+tu\s+tarjeta|fue\s+aprobada)\b(?:[^\n.;]|\.(?=\d)|(?<=\d)\.(?=\s+(?:en|at|in|a|to)\b))*?\s+(?:en|at|in|a|to)\s+(?!la\s+llave\b|llave\b|tu\s+cuenta\b|tu\s+tarjeta\b|la\s+cuenta\b|una\s+cuenta\b|otra\s+cuenta\b|your\s+(?:card|account)\b|COP\b|USD\b|EUR\b)([^\n;$€]+?)(?=(?:\s+|,\s*)(?:por|valor|el|a\s+las|con|del|desde|usando|de\s+tu|en\s+tu|fue\s+aprobad[ao]|ha\s+sido\s+aprobad[ao]|was\s+approved|using|with|from|on|tarjeta|cuenta|COP|USD|EUR)\b|\s*[$€]|[.;](?:\s|$)|\n|$)/i,
    );
    if (outflowProse?.[1] && !looksLikeMaskedAccountOnly(outflowProse[1])) {
      return cleanMerchant(outflowProse[1]);
    }
  }

  const fallback = cleanMerchant(subject);
  return isGenericSubjectLabel(fallback) ? "" : fallback;
}

function unwrapForwardedAlert(email: SentinelEmail) {
  const subject = plainAlertText(email.subject).replace(forwardPrefix, "");
  const body = plainAlertText(email.body);
  const marker = body.match(forwardedMarker);
  if (marker?.index === undefined) return { subject, body, sender: email.sender, date: email.date };

  const lines = body.slice(marker.index + marker[0].length).trimStart().split("\n");
  const headers = new Map<string, string>();
  let bodyStart = 0;
  for (const line of lines) {
    const fields = [...line.matchAll(forwardedHeader)];
    if (!fields.length || fields[0].index !== 0) break;
    for (const [index, field] of fields.entries()) {
      headers.set(field[1].toLowerCase(), line.slice(field.index + field[0].length, fields[index + 1]?.index).trim());
    }
    bodyStart++;
  }
  return {
    subject: (headers.get("subject") || headers.get("asunto") || subject).replace(forwardPrefix, ""),
    body: lines.slice(bodyStart).join("\n"),
    sender: headers.get("from") || headers.get("de") || "",
    date: headers.get("date") || headers.get("fecha"),
  };
}

export function parseSentinelEmail(email: SentinelEmail, defaultCurrency?: TreasuryCurrency): ParsedAlert {
  const { subject, body: rawBody, sender, date } = unwrapForwardedAlert(email);
  const body = pruneAlertFooters(rawBody);
  const profile =
    sentinelInstitutionProfile(sender, false) ??
    sentinelInstitutionProfile(subject, false) ??
    sentinelInstitutionProfile(body, true);

  const text = [subject, body].filter(Boolean).join("\n");
  const fields = extractLabeledFields(body);
  const declaredCurrency = text.match(/\b(?:moneda\s*:\s*|cuenta\s+en\s+|account\s+in\s+)(COP|USD|EUR)\b/i)?.[1]
    .toUpperCase() as TreasuryCurrency | undefined;
  const effectiveDefaultCurrency = declaredCurrency ?? defaultCurrency;

  const breb = body.replace(/\s+/g, " ").match(brebTransfer)?.groups;
  const amount =
    (breb && readAmount(breb.amount, profile, effectiveDefaultCurrency)) ??
    readLabeledAmount(fields, profile, effectiveDefaultCurrency) ??
    readAmount(body, profile, effectiveDefaultCurrency) ??
    (markedMoney.test(stripSecondaryAmounts(body)) ? null : readAmount(subject, profile, effectiveDefaultCurrency));

  const bodyDirection = readDirection(normalizeStatementText(body), profile);
  const direction: AlertDirection = breb
    ? "debit"
    : bodyDirection === "unknown"
      ? readDirection(normalizeStatementText(subject), profile)
      : bodyDirection;

  const directionalLast4 = extractDirectionalLast4(text, direction, fields);
  const last4 = breb?.last4 ?? directionalLast4.account_hint_last4;
  const counterpartyLast4 = breb ? null : directionalLast4.counterparty_hint_last4;

  const description = extractCounterparty(body, subject, direction, fields, breb?.recipient);
  const safeSummary = breb
    ? text.replace(/(\ba\s+la\s+llave)\s+.+?(?=\s+(?:desde\s+(?:tu\s+)?cuenta\b|a\s+[^\s]))/gi, "$1 [oculta]")
    : text;

  return {
    institution_hint: profile?.institution ?? null,
    account_hint_last4: last4,
    ...(counterpartyLast4 ? { counterparty_hint_last4: counterpartyLast4 } : {}),
    direction,
    amount_minor: amount?.amount ?? null,
    currency: amount?.currency ?? null,
    ...normalizeAlertDateTime(body + "\n" + subject, date, breb?.date),
    merchant_or_desc: limitAlertText(description, 240) || null,
    raw_summary_sanitized: limitAlertText(safeSummary.replace(securitySensitive, " "), 1000),
    parse_status: amount?.currency && direction !== "unknown" ? "parsed" : "needs_review",
  };
}
