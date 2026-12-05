// Pure deterministic poka-yoke utilities & Anti-IPI sanitization for The Gate v3.
// Zero runtime relative imports so it runs natively under `node --experimental-strip-types --test`.

export type ReleaseKind = "ep" | "album" | "single" | "track" | "any";
export type ClassifiedReleaseKind = "ep" | "album" | "single";

const HTML_TAGS = /<[^>]*>/g;
// Strip ASCII control chars, invisible Unicode tag block (U+E0000..U+E007F), zero-width & bidi overrides.
const UNSAFE_CHARS = /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|[\u{E0000}-\u{E007F}]/gu;
const EP_TITLE_RE = /(?:\s-\s*EP$|\bEP\b)/i;
const SINGLE_TITLE_RE = /\s-\s*Single$/i;
const MIX_TITLE_RE = /\((?:DJ Mix|Mixed)\)|\[Mixed\]/i;
const VARIOUS_ARTISTS_RE = /^various\s+artists$/i;
const MAX_TOOL_ITEMS = 12;
const DEFAULT_MAX_TOOL_BYTES = 2000;

// Strict RFC 3986 percent-encoding (%20 for spaces, never '+').
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

export function buildRfc3986Query(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([key, val]) => `${encodeRfc3986(key)}=${encodeRfc3986(val)}`)
    .join("&");
}

export function stripUnsafeText(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value
    .replace(HTML_TAGS, " ")
    .replace(UNSAFE_CHARS, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

export function classifyReleaseKind(collectionName: string, trackCount: number | null): ClassifiedReleaseKind {
  const name = collectionName.trim();
  if (EP_TITLE_RE.test(name)) return "ep";
  if (SINGLE_TITLE_RE.test(name)) return "single";
  if (typeof trackCount === "number" && Number.isFinite(trackCount)) {
    if (trackCount >= 4 && trackCount <= 6) return "ep";
    if (trackCount >= 1 && trackCount <= 3) return "single";
    if (trackCount >= 7) return "album";
  }
  return "album";
}

export function isExcludedMix(name: string): boolean {
  return MIX_TITLE_RE.test(name);
}

export function isVariousArtists(artistName: string): boolean {
  return VARIOUS_ARTISTS_RE.test(artistName.trim());
}

const ITEM_WHITELISTS: Record<string, readonly string[]> = {
  music_catalog_search: ["id", "kind", "title", "artist", "artist_id", "year", "release_date", "track_count", "album"],
  apple_music_search: ["id", "kind", "title", "artist", "artist_id", "year", "album"],
  muse_personal_discover: ["id", "title", "artist", "album", "match_signal"],
  cinema_person_credits: ["tmdb_id", "media_type", "title", "year", "rating", "role", "genres", "overview"],
  cinema_catalog_discover: ["tmdb_id", "media_type", "title", "year", "rating", "genres", "overview", "creator", "creator_id"],
  cinema_personal_discover: ["tmdb_id", "media_type", "title", "year", "rating", "genres", "match_signal"],
  homelab_availability_check: ["tmdb_id", "status"],
};

const TOP_WHITELIST = new Set([
  "status", "artist", "artist_id", "person", "person_id", "role",
  "release_kind", "total_matched", "hint", "query", "url", "formats",
  "note", "relaxed", "approximate", "match_signal", "items",
]);

function sanitizeScalar(key: string, value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const limit = key === "overview" ? 160 : key === "hint" || key === "note" ? 180 : 100;
    return stripUnsafeText(value, limit) ?? undefined;
  }
  if (Array.isArray(value)) {
    return value
      .slice(0, 5)
      .map((entry) => typeof entry === "string" ? stripUnsafeText(entry, 36) : typeof entry === "number" && Number.isFinite(entry) ? entry : null)
      .filter((entry) => entry !== null);
  }
  return undefined;
}

function sanitizeItem(toolName: string, rawItem: unknown): Record<string, unknown> | null {
  if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return null;
  const allowed = ITEM_WHITELISTS[toolName];
  if (!allowed) return null;
  const source = rawItem as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of allowed) {
    if (!(key in source)) continue;
    const value = source[key];
    const clean = sanitizeScalar(key, toolName === "apple_music_search" && typeof value === "string"
      ? value.replace(/(?:https?:\/\/|www\.)\S+/giu, "") : value);
    if (clean !== undefined) out[key] = clean;
  }
  return Object.keys(out).length ? out : null;
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

// Anti-IPI sanitizer: strict field whitelist, strip HTML/invisible Unicode tags, cap overview <= 160 chars,
// cap items <= 12, and enforce hard byte cap (<= 2,000 bytes) per functionResponse.
export function sanitizeToolOutput(
  toolName: string,
  raw: Record<string, unknown>,
  maxBytes = DEFAULT_MAX_TOOL_BYTES,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!TOP_WHITELIST.has(key) || key === "items" || (toolName === "apple_music_search" && (key === "url" || key === "query"))) continue;
    const clean = sanitizeScalar(key, value);
    if (clean !== undefined) out[key] = clean;
  }

  if (Array.isArray(raw.items)) {
    const cleanItems: Record<string, unknown>[] = [];
    for (const entry of raw.items.slice(0, MAX_TOOL_ITEMS)) {
      const sanitized = sanitizeItem(toolName, entry);
      if (sanitized) cleanItems.push(sanitized);
    }
    out.items = cleanItems;
  }

  // Enforce strict byte cap: first strip overviews if present, then pop trailing items until within budget.
  if (Array.isArray(out.items) && utf8Bytes(out) > maxBytes) {
    for (const item of out.items as Record<string, unknown>[]) {
      if ("overview" in item) delete item.overview;
    }
  }
  if (Array.isArray(out.items)) {
    while (out.items.length > 0 && utf8Bytes(out) > maxBytes) {
      out.items.pop();
    }
  }
  return out;
}
