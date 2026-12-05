// Zero-dependency Letterboxd username normalizer and official RSS XML parser.

export type LetterboxdRssItem = {
  tmdb_id: number;
  title: string;
  release_year: string | null;
  rating: number | null;
  liked: boolean;
  watched_at: string | null;
};

const HANDLE_RE = /^[a-z0-9_]{2,40}$/;

export function parseLetterboxdUsername(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const withoutAt = trimmed.replace(/^@+/, "");
  if (HANDLE_RE.test(withoutAt.toLowerCase())) return withoutAt.toLowerCase();
  try {
    const withProto = /^https?:\/\//i.test(withoutAt) ? withoutAt : `https://${withoutAt}`;
    const url = new URL(withProto);
    const host = url.hostname.toLowerCase();
    if (host !== "letterboxd.com" && host !== "www.letterboxd.com") return null;
    const segments = url.pathname.split("/").filter(Boolean);
    const first = segments[0]?.toLowerCase() ?? "";
    const reserved = new Set(["film", "films", "list", "lists", "actor", "director", "members", "journal", "settings", "search"]);
    if (!first || reserved.has(first) || !HANDLE_RE.test(first)) return null;
    return first;
  } catch {
    return null;
  }
}

export function parseLetterboxdUserList(raw: string, max = 20): string[] {
  const tokens = raw.split(/[\s,;]+/).filter(Boolean);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const token of tokens) {
    const handle = parseLetterboxdUsername(token);
    if (!handle || seen.has(handle)) continue;
    seen.add(handle);
    result.push(handle);
    if (result.length >= max) break;
  }
  return result;
}

export const LETTERBOXD_RSS_MAX_BYTES = 1_048_576;
const ALLOWED_LETTERBOXD_HOSTS = new Set(["letterboxd.com", "www.letterboxd.com"]);

export function validateLetterboxdUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("Redirección inesperada fuera de Letterboxd.");
  }
  if (parsed.protocol !== "https:" || !ALLOWED_LETTERBOXD_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Redirección inesperada fuera de Letterboxd.");
  }
  return parsed;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error("El feed RSS de Letterboxd supera el límite de tamaño.");
  }
  if (!response.body) {
    const text = await response.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error("El feed RSS de Letterboxd supera el límite de tamaño.");
    }
    return text;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let text = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        throw new Error("El feed RSS de Letterboxd supera el límite de tamaño.");
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

// Fetch Letterboxd RSS safely using manual redirects with strict host validation on every hop and a response byte cap.
export async function fetchLetterboxdRss(
  username: string,
  options: {
    fetcher?: typeof fetch;
    maxBytes?: number;
    maxRedirects?: number;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {},
): Promise<string> {
  const fetcher = options.fetcher ?? fetch;
  const maxBytes = options.maxBytes ?? LETTERBOXD_RSS_MAX_BYTES;
  const maxRedirects = options.maxRedirects ?? 3;
  const timeoutMs = options.timeoutMs ?? 6500;
  let currentUrl = validateLetterboxdUrl(letterboxdRssUrl(username));

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
    const response = await fetcher(currentUrl.href, {
      headers: {
        Accept: "application/rss+xml, application/xml, text/xml;q=0.9",
        "User-Agent": "CERBERONI/1.0 (+homelab)",
      },
      redirect: "manual",
      signal,
      cache: "no-store",
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      void response.body?.cancel().catch(() => undefined);
      if (!location || hop === maxRedirects) {
        throw new Error("Redirección inesperada fuera de Letterboxd.");
      }
      currentUrl = validateLetterboxdUrl(new URL(location, currentUrl).href);
      continue;
    }

    if (response.status === 404) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`No existe el usuario @${username} en Letterboxd.`);
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new Error(`Letterboxd respondió HTTP ${response.status}.`);
    }
    return readBoundedText(response, maxBytes);
  }

  throw new Error("Redirección inesperada fuera de Letterboxd.");
}

export function letterboxdRssUrl(username: string): string {
  const clean = parseLetterboxdUsername(username);
  if (!clean) throw new Error("Usuario de Letterboxd inválido.");
  return `https://letterboxd.com/${encodeURIComponent(clean)}/rss/`;
}

function decodeXml(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;|&#x27;/gi, "'")
    .replace(/&#(\d+);/g, (_m, code) => {
      const n = Number(code);
      return Number.isInteger(n) && n >= 32 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .trim();
}

function readTag(block: string, tag: string): string | null {
  const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`<${escaped}(?:\\s[^>]*)?>([\\s\\S]*?)</${escaped}>`, "i").exec(block);
  if (!match) return null;
  const cleaned = decodeXml(match[1]);
  return cleaned || null;
}

export function parseLetterboxdRss(xml: string, maxItems = 50): LetterboxdRssItem[] {
  const items: LetterboxdRssItem[] = [];
  const byId = new Map<number, LetterboxdRssItem>();
  const itemRe = /<item\b[^>]*>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;

  while ((match = itemRe.exec(xml)) !== null) {
    const block = match[1];
    const tmdbRaw = readTag(block, "tmdb:movieId");
    const tmdbId = tmdbRaw && /^[1-9]\d*$/.test(tmdbRaw) ? Number(tmdbRaw) : null;
    if (!tmdbId || !Number.isSafeInteger(tmdbId)) continue;

    const filmTitle = readTag(block, "letterboxd:filmTitle");
    if (!filmTitle) continue;
    const title = filmTitle.slice(0, 240);

    const yearRaw = readTag(block, "letterboxd:filmYear");
    const release_year = yearRaw && /^\d{4}$/.test(yearRaw) ? yearRaw : null;

    const ratingRaw = readTag(block, "letterboxd:memberRating");
    const parsedRating = ratingRaw ? Number(ratingRaw) : Number.NaN;
    const rating = Number.isFinite(parsedRating) && parsedRating >= 0.5 && parsedRating <= 5
      ? Math.round(parsedRating * 2) / 2
      : null;

    const likedRaw = readTag(block, "letterboxd:memberLike")?.toLowerCase();
    const liked = likedRaw === "yes" || likedRaw === "true";

    const watchedDate = readTag(block, "letterboxd:watchedDate");
    const pubDate = readTag(block, "pubDate");
    let watched_at: string | null = null;
    if (watchedDate && /^\d{4}-\d{2}-\d{2}$/.test(watchedDate)) {
      watched_at = `${watchedDate}T12:00:00Z`;
    } else if (pubDate) {
      const ts = Date.parse(pubDate);
      if (Number.isFinite(ts)) watched_at = new Date(ts).toISOString();
    }

    const existing = byId.get(tmdbId);
    if (!existing) {
      const row: LetterboxdRssItem = { tmdb_id: tmdbId, title, release_year, rating, liked, watched_at };
      byId.set(tmdbId, row);
      items.push(row);
      if (items.length >= maxItems) break;
    } else {
      if (existing.rating === null && rating !== null) existing.rating = rating;
      if (!existing.liked && liked) existing.liked = true;
    }
  }

  return items;
}
