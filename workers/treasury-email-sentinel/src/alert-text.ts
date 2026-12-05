const entities: Record<string, string> = {
  amp: "&", apos: "'", quot: '"', nbsp: " ", lt: "<", gt: ">", euro: "€",
  cent: "¢", pound: "£", yen: "¥", copy: "\u00a9", reg: "\u00ae", trade: "\u2122",
  deg: "°", ordm: "º", ordf: "ª", times: "×", divide: "÷", plusmn: "±",
  sect: "§", para: "¶", hellip: "…", mdash: "-", ndash: "-", bull: "•", middot: "·",
  lsquo: "'", rsquo: "'", sbquo: "'", ldquo: '"', rdquo: '"', bdquo: '"',
  laquo: "«", raquo: "»", lsaquo: "‹", rsaquo: "›",
  ensp: " ", emsp: " ", thinsp: " ", shy: "", zwnj: "", zwj: "", lrm: "", rlm: "",
  iexcl: "¡", iquest: "¿",
  Aacute: "Á", Eacute: "É", Iacute: "Í", Oacute: "Ó", Uacute: "Ú", Ntilde: "Ñ", Uuml: "Ü",
  Agrave: "À", Egrave: "È", Igrave: "Ì", Ograve: "Ò", Ugrave: "Ù",
  Acirc: "Â", Ecirc: "Ê", Icirc: "Î", Ocirc: "Ô", Ucirc: "Û", Ccedil: "Ç",
  aacute: "á", eacute: "é", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", uuml: "ü",
  agrave: "à", egrave: "è", igrave: "ì", ograve: "ò", ugrave: "ù",
  acirc: "â", ecirc: "ê", icirc: "î", ocirc: "ô", ucirc: "û", ccedil: "ç",
};

const MAX_PREPROCESS_CHARS = 512 * 1024;
const htmlEntityPattern = /&(#x[\da-f]+|#\d+|[a-z]+);/gi;

function decodeHtmlEntitiesOnce(text: string): string {
  return text.replace(htmlEntityPattern, (match, key: string) => {
    if (!key.startsWith("#")) {
      if (Object.hasOwn(entities, key)) return entities[key];
      const lower = key.toLowerCase();
      return Object.hasOwn(entities, lower) ? entities[lower] : match;
    }
    const hex = key[1]?.toLowerCase() === "x";
    const code = Number.parseInt(key.slice(hex ? 2 : 1), hex ? 16 : 10);
    return code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : " ";
  });
}

export function decodeAlertEntities(text: string): string {
  const first = decodeHtmlEntitiesOnce(text);
  // Decode double-encoded entities (e.g. &amp;nbsp;, &amp;iexcl;, &amp;bull;) once more safely.
  return first === text || !first.includes("&") ? first : decodeHtmlEntitiesOnce(first);
}

export function plainAlertText(text: string): string {
  // Strip heavy HTML blocks (style/script/head/comments/img with base64 data URIs) before entity decoding.
  const stripped = text
    .replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<img\b[^>]*>/gi, " ")
    .replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[a-z0-9+/=\s]+/gi, " ");
  const bounded = stripped.length > MAX_PREPROCESS_CHARS ? stripped.slice(0, MAX_PREPROCESS_CHARS) : stripped;

  const decoded = decodeAlertEntities(bounded);

  return decoded
    .replace(/<!--[\s\S]*?-->|<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<\/?(?:br|p|div|tr|li|hr|h[1-6]|table|section|article)\b[^>]*>/gi, "\n")
    .replace(/<\/?(?:td|th)\b[^>]*>/gi, " ")
    .replace(/<([\w.+-]+@[\w.-]+\.[a-z]{2,})>/gi, " $1 ")
    .replace(/<[^<>]*>/g, " ")
    .replace(/[<>\u0000-\u0008\u000b-\u001f\u007f\u00a0]/g, " ")
    .replace(/[\p{Cf}\uFE0E\uFE0F]/gu, "")
    .replace(/[\t ]+/g, " ")
    .replace(/ *\n+ */g, "\n")
    .trim();
}

export function limitAlertText(text: string, limit: number): string {
  return Array.from(text).slice(0, limit).join("");
}
