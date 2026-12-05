// Pure PII redactor for local Treasury statement audit reports.
// Strips custom sensitive terms, emails, card numbers, and >= 6 digit IDs/references.

const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const UNMASKED_CARD_RE = /\b(?:\d{4}[\s-]){3}\d{4}\b|\b\d{13,19}\b/g;
const MASKED_CARD_RE =
  /(?:\b\d{4,6}[\s-]?)?(?:\*{2,}|[xX]{2,})(?:[\s-]*(?:\*{2,}|[xX]{2,}))*[\s-]?\d{4}\b/g;
const REF_CODE_RE =
  /\b(ref(?:erencia)?|doc(?:umento)?|aprob(?:acion)?|autoriz(?:acion)?|cuenta|tarjeta)(\s*[:#.-]?\s*)(?=[A-Z0-9-]*\d)([A-Z0-9][A-Z0-9-]{9,})\b/gi;
const LONG_DIGITS_RE = /(?<!\d)\d{6,}(?!\d)/g;

export function parseRedactTerms(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const key = stripDiacritics(trimmed).toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    terms.push(trimmed);
  }
  return terms.sort((a, b) => b.length - a.length);
}

export function stripDiacritics(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function redactCustomTerms(text: string, terms: readonly string[]): string {
  if (!text || terms.length === 0) return text;

  // Build a diacritic-stripped string while mapping each index back to the original string.
  let norm = "";
  const origStart: number[] = [];
  const origEnd: number[] = [];

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const charLen = cp > 0xffff ? 2 : 1;
    const rawChar = text.slice(i, i + charLen);
    const stripped = stripDiacritics(rawChar);
    for (let j = 0; j < stripped.length; j++) {
      norm += stripped[j];
      origStart.push(i);
      origEnd.push(i + charLen);
    }
    i += charLen;
  }

  if (!norm) return text;

  const normTerms = terms
    .map((t) => stripDiacritics(t).trim())
    .filter((t) => t.length > 0)
    .sort((a, b) => b.length - a.length);

  if (normTerms.length === 0) return text;

  const pattern = new RegExp(normTerms.map(escapeRegExp).join("|"), "gi");
  const spans: Array<{ start: number; end: number }> = [];
  for (const match of norm.matchAll(pattern)) {
    if (match.index === undefined || match[0].length === 0) continue;
    const start = origStart[match.index];
    const end = origEnd[match.index + match[0].length - 1];
    const prev = spans.at(-1);
    if (prev && start <= prev.end) {
      prev.end = Math.max(prev.end, end);
    } else {
      spans.push({ start, end });
    }
  }

  if (spans.length === 0) return text;

  let out = "";
  let cursor = 0;
  for (const span of spans) {
    out += text.slice(cursor, span.start) + "[REDACTED]";
    cursor = span.end;
  }
  out += text.slice(cursor);
  return out;
}

export function redactAuditText(
  input: string,
  customTerms: readonly string[] = [],
): string {
  if (!input) return "";
  let out = input.replace(EMAIL_RE, "[EMAIL]");
  out = out.replace(MASKED_CARD_RE, "[CARD]");
  out = out.replace(UNMASKED_CARD_RE, "[CARD]");
  out = out.replace(REF_CODE_RE, "$1$2[REF]");
  out = out.replace(LONG_DIGITS_RE, "[NUM]");
  out = redactCustomTerms(out, customTerms);
  return out;
}

export function normalizeDescriptionForAudit(
  description: string,
  customTerms: readonly string[] = [],
): string {
  const collapsed = stripDiacritics(description)
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
  return redactAuditText(collapsed, customTerms);
}
