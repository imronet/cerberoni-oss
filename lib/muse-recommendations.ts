import { appleArtwork, appleCatalogLink, applePreviewUrl, musicCatalogItem, type AppleMusicCatalogCard } from "./music.ts";
import type { OracleUsage } from "./oracle";

export const DISCOVERY_MODES = { mix: "Para ti", artists: "Artistas nuevos", deep: "Menos conocidas" } as const;
export type DiscoveryEngine = "quick" | "curated";
export type FeedbackContext = "workout";
export type DiscoveryMetrics = { elapsedMs: number; recordings: number; artists: number; verified: number; newArtists?: number; usage?: OracleUsage };
export type DiscoveryStatus = { now: string; quick: string | null; curated: string | null };
export type DiscoveryMode = keyof typeof DISCOVERY_MODES;
export type DiscoveryRequest = {
  mode: DiscoveryMode;
  count: number;
  genre?: string;
  activity?: "workout";
  artist?: string;
  nuance?: string;
  position?: number;
};
export type Recommendation = {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  artwork: string | null;
  reason: string;
  appleUrl: string | null;
  previewUrl?: string;
  catalogKind?: AppleMusicCatalogCard["kind"];
  origin?: DiscoveryEngine;
};
export type DiscoveryResult = {
  status: "ok" | "no_profile" | "no_matches" | "unknown_artist";
  items: Recommendation[];
  approximate?: boolean;
  engine?: DiscoveryEngine;
  feedbackContext?: FeedbackContext;
  newArtists?: number;
  hasPool?: boolean;
};
export type DiscoveryFeedback = "more" | "hide";

export const MUSICBRAINZ_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function discoveryText(value: unknown, limit = 180): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length && clean.length <= limit && !/[\p{Cc}]/u.test(clean) ? clean : null;
}

export function readDiscoveryRequest(value: unknown): DiscoveryRequest | null {
  const fields = record(value);
  if (!fields) return null;
  const { mode, count = 5, position, activity } = fields;
  if (typeof mode !== "string" || !Object.hasOwn(DISCOVERY_MODES, mode) ||
      typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 5 ||
      (activity != null && activity !== "workout") ||
      (position != null && (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > 5))) return null;
  const genre = discoveryText(fields.genre, 45);
  const artist = discoveryText(fields.artist, 100);
  const nuance = discoveryText(fields.nuance, 100);
  if ((fields.genre != null && (!genre || !/^[\p{L}\p{N} &'+.-]+$/u.test(genre))) ||
      (fields.artist != null && !artist) || (fields.nuance != null && !nuance) || (artist && position != null)) return null;
  return {
    mode: mode as DiscoveryMode, count, ...(genre ? { genre } : {}), ...(artist ? { artist } : {}),
    ...(activity === "workout" ? { activity } : {}),
    ...(nuance ? { nuance } : {}), ...(typeof position === "number" ? { position } : {}),
  };
}

export function searchAppleMusic(item: Pick<Recommendation, "title" | "artist">) {
  return `https://music.apple.com/co/search?${new URLSearchParams({ term: `${item.artist} ${item.title}` })}`;
}

export function readDiscoveryResult(value: unknown, { allowCatalog = false } = {}): DiscoveryResult | null {
  const row = record(value);
  if (!row || !Array.isArray(row.items) || row.items.length > 5 ||
      (row.status !== "ok" && row.status !== "no_profile" && row.status !== "no_matches" && row.status !== "unknown_artist")) return null;
  const items = row.items.flatMap((value: unknown): Recommendation[] => {
    const item = record(value);
    if (!item || typeof item.id !== "string") return [];
    const catalogKind = item.catalogKind === "track" || item.catalogKind === "album" ||
      item.catalogKind === "ep" || item.catalogKind === "single" ? item.catalogKind : null;
    if (catalogKind && !allowCatalog) return [];
    const catalog = typeof item.appleUrl === "string" ? musicCatalogItem(item.appleUrl) : null;
    const entity = catalogKind === "track" ? "song" : "album";
    const appleUrl = catalogKind
      ? catalog && item.id === `${catalog.country}:${entity}:${catalog.id}`
        ? appleCatalogLink(item.appleUrl, catalogKind === "track" ? "track" : "album", catalog.id, catalog.country) : null
      : catalog?.song && catalog.country === "co" ? appleCatalogLink(item.appleUrl, "track", catalog.id, "co") : null;
    if (catalogKind ? !appleUrl : !MUSICBRAINZ_ID.test(item.id)) return [];
    const title = discoveryText(item.title);
    const artist = discoveryText(item.artist);
    const reason = discoveryText(item.reason, 230) ?? (catalogKind ? "" : null);
    if (!title || !artist || reason === null) return [];
    const previewUrl = appleUrl && catalog?.song ? applePreviewUrl(item.previewUrl) : null;
    const artwork = typeof item.artwork === "string" && /^https:\/\/coverartarchive\.org\/release\/[0-9a-f-]{36}\/\d+-250\.jpg$/.test(item.artwork)
      ? item.artwork : appleArtwork(item.artwork);
    return [{ id: item.id, title, artist, album: discoveryText(item.album), reason, artwork, appleUrl,
      ...(previewUrl ? { previewUrl } : {}),
      ...(catalogKind ? { catalogKind } : {}),
      ...(item.origin === "quick" || item.origin === "curated" ? { origin: item.origin } : {}),
    }];
  });
  return { status: row.status, items, ...(row.approximate === true ? { approximate: true } : {}),
    ...(row.engine === "quick" || row.engine === "curated" ? { engine: row.engine } : {}),
    ...(row.feedbackContext === "workout" ? { feedbackContext: row.feedbackContext } : {}),
    ...(typeof row.newArtists === "number" && Number.isInteger(row.newArtists) && row.newArtists >= 0 &&
      row.newArtists <= items.length ? { newArtists: row.newArtists } : {}),
    ...(row.hasPool === true ? { hasPool: true } : {}),
  };
}
