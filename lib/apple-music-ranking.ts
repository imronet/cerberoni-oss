import { classifyReleaseKind, stripUnsafeText } from "./gate/sanitize.ts";
import { appleArtwork, appleCatalogLink, applePreviewUrl, musicCatalogItem, type AppleMusicCatalogCard } from "./music.ts";

export const APPLE_SEARCH_LIMIT = 4;
export type AppleEntity = "song" | "album";
type AppleItem = NonNullable<ReturnType<typeof musicCatalogItem>>;
export type AppleSearchInput =
  | { kind: "url"; url: string; item: AppleItem }
  | { kind: "text"; term: string; entity: AppleEntity | null };

export const catalogKey = (value: string) => value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
  .replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const URL_SHAPED = /^(?:[a-z][a-z\d+.-]*:\/|https?:|(?:data|javascript|mailto):|\/\/|www\.|(?:music|itunes)\.apple\.com\b)|https?:\/\//i;
const WRAPPERS = /^(?:(?:please|por favor|i (?:want|would like)(?: to (?:find|listen to))?|quiero(?: (?:encontrar|escuchar))?|find(?: me)?|search for|look for|play|busca(?:r|me)?|encuentra(?:me)?|pon(?:me)?)[,:]?\s+)+/iu;
const KIND_PREFIX = /^(?:(?:the|a|el|la|un|una)\s+)?(songs?|tracks?|canci[oó]n|tema|[aá]lbum|disco)\s+/iu;
const KIND_SUFFIX = /\s+\((song|track|canci[oó]n|tema|[aá]lbum|disco)\)$/iu;

export function readAppleSearchInput(value: unknown): AppleSearchInput | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  const input = value.trim();
  const item = musicCatalogItem(input);
  if (item && appleCatalogLink(input, item.song ? "track" : "album", item.id, item.country)) {
    return { kind: "url", url: input, item };
  }
  if (URL_SHAPED.test(input)) return null;
  const cleaned = stripUnsafeText(input, 160)?.replace(WRAPPERS, "").replace(/\s+(?:please|por favor)[.!]?$/iu, "").trim();
  if (!cleaned || URL_SHAPED.test(cleaned)) return null;
  const hint = cleaned.match(KIND_PREFIX) ?? cleaned.match(KIND_SUFFIX);
  const term = (hint ? cleaned.replace(hint[0], "") : cleaned).trim();
  const entity = hint ? (/^(album|disco)$/.test(catalogKey(hint[1])) ? "album" : "song") : null;
  return catalogKey(term) ? { kind: "text", term, entity } : null;
}

export function appleRow(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function appleId(value: unknown) {
  if (typeof value === "number" && !Number.isSafeInteger(value)) return null;
  return (typeof value === "string" || typeof value === "number") && /^\d{1,16}$/.test(String(value)) ? String(value) : null;
}

function catalogText(value: unknown) {
  const cleaned = stripUnsafeText(value, 180)?.replace(/(?:https?:\/\/|www\.)\S+/giu, "");
  return stripUnsafeText(cleaned, 140);
}

export function readAppleCatalogRow(value: unknown, entity: AppleEntity, country: string): AppleMusicCatalogCard | null {
  const row = appleRow(value);
  if (!row) return null;
  const song = entity === "song";
  if (song ? row.wrapperType !== "track" || row.kind !== "song" || row.isStreamable === false
    : row.wrapperType !== "collection" || row.collectionType !== "Album") return null;

  const id = appleId(song ? row.trackId : row.collectionId);
  const collectionId = appleId(row.collectionId);
  const artist = catalogText(row.artistName);
  const title = catalogText(song ? row.trackName : row.collectionName);
  const album = catalogText(row.collectionName);
  if (!id || !collectionId || !artist || !title) return null;
  const kind = song ? "track" : classifyReleaseKind(title, typeof row.trackCount === "number" ? row.trackCount : null);
  const appleUrl = appleCatalogLink(song ? row.trackViewUrl : row.collectionViewUrl, song ? "track" : "album", id, country, collectionId);
  if (!appleUrl) return null;
  const previewUrl = song ? applePreviewUrl(row.previewUrl) : null;
  const year = typeof row.releaseDate === "string" ? row.releaseDate.match(/^(\d{4})-\d{2}-\d{2}/)?.[1] ?? null : null;
  return {
    id: `${country}:${entity}:${id}`, appleId: id, appleArtistId: appleId(row.artistId), kind, title, artist, album, year,
    artwork: appleArtwork(row.artworkUrl100), appleUrl, ...(previewUrl ? { previewUrl } : {}),
  };
}

export function lookupAppleCatalogRow(value: unknown, input: Extract<AppleSearchInput, { kind: "url" }>) {
  const row = appleRow(value);
  const { country, song, id } = input.item;
  const card = readAppleCatalogRow(row, song ? "song" : "album", country);
  if (!card || !row || !appleCatalogLink(input.url, song ? "track" : "album", id, country, appleId(row.collectionId) ?? undefined)
    || card.appleId !== id) return null;
  return { ...card, appleUrl: input.url };
}

const COMPILATION = /\b(?:compilation|compilacion|recopilacion)\b/;
const NOISE = [/\bkaraoke\b/, /\btribut(?:e|o)\b/, /\b(?:dj mix|mixed)\b/, COMPILATION];
const EDITIONS = [/\b(?:live|en vivo|en directo)\b/, /\b(?:acoustic|acustic[oa])\b/, /\bremix(?:es|ed)?\b/,
  /\b(?:edit|edits|edicion|edited)\b/, /\bremaster(?:ed|izado|izada)?\b/];
const EDITION_SUFFIX = /\s*(?:[(\[]([^\])]+)[\])]|\s+-\s+(.+))$/u;
const BARE_EDITION_SUFFIX = /\s+((?:live|en vivo|en directo|acoustic|acustic[oa]|remix|edit|(?:\d{4} )?remaster(?:ed|izado|izada)?)(?: version)?)$/u;

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function matchesArtistCredit(query: string, title: string, artist: string) {
  const credit = query.endsWith(` ${title}`) ? query.slice(0, -(title.length + 1))
    : query.startsWith(`${title} `) ? query.slice(title.length + 1).replace(/^(?:by|de) /, "") : "";
  return credit !== "" && ` ${artist} `.includes(` ${credit} `);
}

export function rankAppleCatalogResults(input: Extract<AppleSearchInput, { kind: "text" }>, items: readonly AppleMusicCatalogCard[]) {
  const query = catalogKey(input.term);
  const tokens = [...new Set(query.split(" "))].filter(Boolean);
  if (!tokens.length) return [];
  const penalizedNoise = NOISE.filter((pattern) => !pattern.test(query));
  const penalizedEditions = EDITIONS.filter((pattern) => !pattern.test(query));
  const scored = items.flatMap((item) => {
    const entity = item.kind === "track" ? "song" : "album";
    if (input.entity && input.entity !== entity) return [];
    const title = catalogKey(item.title);
    const artist = catalogKey(item.artist);
    const exactPair = [`${artist} ${title}`, `${title} ${artist}`, `${title} by ${artist}`, `${title} de ${artist}`].includes(query);
    const artistTitle = exactPair || matchesArtistCredit(query, title, artist);
    const match = exactPair ? 100 : artistTitle ? 90 : query === title ? 70 : query === artist ? 45 : 0;
    const words = new Set(`${title} ${artist}`.split(" "));
    const coverage = tokens.filter((token) => words.has(token)).length / tokens.length;
    if (!match && coverage < 0.6) return [];
    const album = catalogKey(item.album ?? "");
    const directTrack = entity === "song" && artistTitle;
    const noise = penalizedNoise.some((pattern) => pattern.test(`${title} ${artist}`) ||
      ((!directTrack || pattern !== COMPILATION) && pattern.test(album))) || (artist === "various artists" && query !== artist);
    // A label compilation is weak evidence of noise for a direct track match.
    const compilationOnly = directTrack && penalizedNoise.includes(COMPILATION) && COMPILATION.test(album);
    const alternate = penalizedEditions.some((pattern) => pattern.test(`${title} ${album}`));
    const suffix = EDITION_SUFFIX.exec(item.title);
    const bareSuffix = BARE_EDITION_SUFFIX.exec(title);
    const base = suffix && penalizedEditions.some((pattern) => pattern.test(catalogKey(suffix[1] ?? suffix[2])))
      ? catalogKey(item.title.slice(0, suffix.index))
      : bareSuffix && penalizedEditions.some((pattern) => pattern.test(bareSuffix[1])) ? title.slice(0, bareSuffix.index) : title;
    const score = match + coverage * 30 + (input.entity ? 15 : 0) - (noise ? 35 : compilationOnly ? 5 : 0) - (alternate ? 15 : 0);
    const trackKey = entity === "song" ? `${entity}:${artist}:${title}` : null;
    return [{ item, score, alternate, group: `${entity}:${artist}:${base}`, trackKey }];
  });
  scored.sort((a, b) => b.score - a.score || compareText(a.item.id, b.item.id) ||
    compareText(a.item.appleUrl, b.item.appleUrl) || compareText(a.item.title, b.item.title) ||
    compareText(a.item.artist, b.item.artist) || compareText(a.item.previewUrl ?? "", b.item.previewUrl ?? ""));
  const ids = new Set<string>();
  const tracks = new Set<string>();
  const groups = new Set<string>();
  const originalGroups = new Set(scored.filter((entry) => !entry.alternate).map((entry) => entry.group));
  const result: AppleMusicCatalogCard[] = [];
  for (const { item, alternate, group, trackKey } of scored) {
    if (ids.has(item.id) || (trackKey && tracks.has(trackKey)) ||
      (alternate && (originalGroups.has(group) || groups.has(group)))) continue;
    ids.add(item.id);
    if (trackKey) tracks.add(trackKey);
    groups.add(group);
    result.push(item);
    if (result.length === APPLE_SEARCH_LIMIT) break;
  }
  return result;
}
