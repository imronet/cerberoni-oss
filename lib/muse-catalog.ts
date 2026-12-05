import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { classifyReleaseKind, isExcludedMix, isVariousArtists, type ReleaseKind } from "./gate/sanitize";
import { fetchItunesJson } from "./apple-music-catalog";
import { catalogKey } from "./apple-music-ranking";
import { appleArtwork, appleCatalogLink, applePreviewUrl, musicCatalogItem } from "./music";
import { discoveryText, MUSICBRAINZ_ID, record } from "./muse-recommendations";

const LISTENBRAINZ = "https://api.listenbrainz.org/1";
const ITUNES = "https://itunes.apple.com";

async function catalogJson(url: URL, timeout: number, revalidate: number, headers?: HeadersInit): Promise<unknown> {
  const response = await fetch(url, {
    headers, redirect: "error", signal: AbortSignal.timeout(timeout), next: { revalidate },
  });
  if (!response.ok) throw new Error(`Catalog HTTP ${response.status}`);
  return response.json();
}

export { catalogKey } from "./apple-music-ranking";

export type CatalogRecording = {
  id: string;
  title: string;
  artist: string;
  artists: { id: string; name: string }[];
  album: string | null;
  artwork: string | null;
  duration: number | null;
  recordingTags: string[];
  tags: string[];
};
export type CatalogSeed = { id: string; name: string };
export type CatalogSuggestion = { id: string; seed?: CatalogSeed; popularity: number; tagged?: boolean; activity?: boolean };

function catalogId(value: unknown): value is string {
  return typeof value === "string" && MUSICBRAINZ_ID.test(value);
}

export async function recordingMetadata(ids: string[], include = "artist release tag"): Promise<Map<string, CatalogRecording>> {
  const recordings = new Map<string, CatalogRecording>();
  if (!ids.length) return recordings;
  const url = new URL(`${LISTENBRAINZ}/metadata/recording/`);
  url.search = new URLSearchParams({ recording_mbids: [...new Set(ids)].sort().join(","), inc: include }).toString();
  const results = record(await catalogJson(url, 4500, 86400));
  for (const id of ids) {
    const row = record(results?.[id]);
    const recording = record(row?.recording);
    const credit = record(row?.artist);
    const release = record(row?.release);
    const title = discoveryText(recording?.name);
    const artist = discoveryText(credit?.name);
    if (!title || !artist) continue;
    const artists = (Array.isArray(credit?.artists) ? credit.artists : []).flatMap((value: unknown): CatalogSeed[] => {
      const item = record(value);
      const name = discoveryText(item?.name);
      return item && catalogId(item.artist_mbid) && name ? [{ id: item.artist_mbid, name }] : [];
    });
    const artwork = catalogId(release?.caa_release_mbid) && typeof release?.caa_id === "number" &&
      Number.isSafeInteger(release.caa_id) && release.caa_id > 0
      ? `https://coverartarchive.org/release/${release.caa_release_mbid}/${release.caa_id}-250.jpg` : null;
    const tag = record(row?.tag);
    const readTags = (kind: string) =>
      (Array.isArray(tag?.[kind]) ? tag[kind] : []).slice(0, 5).flatMap((value: unknown) => {
        const name = discoveryText(record(value)?.tag, 45);
        return name ? [name] : [];
      });
    const recordingTags = [...new Set<string>([...readTags("recording"), ...readTags("release_group")])];
    recordings.set(id, {
      id, title, artist, artists, album: discoveryText(release?.name), artwork,
      duration: typeof recording?.length === "number" && recording.length > 0 ? recording.length : null,
      recordingTags, tags: [...new Set<string>([...recordingTags, ...readTags("artist")])].slice(0, 8),
    });
  }
  return recordings;
}

export async function findCatalogArtist(name: string, trackTitle?: string): Promise<CatalogSeed | null> {
  const exact = (text: string) => text.replace(/[\\"]/g, "\\$&");
  const url = new URL(trackTitle ? "https://musicbrainz.org/ws/2/recording" : "https://musicbrainz.org/ws/2/artist");
  const query = `artist:"${exact(name)}"` + (trackTitle ? ` AND recording:"${exact(trackTitle)}"` : "");
  url.search = new URLSearchParams({ query, fmt: "json", limit: "12" }).toString();
  const result = record(await catalogJson(url, 3500, 86400, { "User-Agent": "CERBERONI/1.0 (https://github.com/imronet/homelab-requests)" }));
  const rows = trackTitle && Array.isArray(result?.recordings) ? result.recordings.flatMap((value: unknown) => {
    const row = record(value);
    return typeof row?.title === "string" && catalogKey(row.title) === catalogKey(trackTitle) && Array.isArray(row["artist-credit"])
      ? row["artist-credit"].map((credit: unknown) => record(credit)?.artist) : [];
  }) : Array.isArray(result?.artists) ? result.artists : [];
  const matches = rows.flatMap((value: unknown): CatalogSeed[] => {
    const item = record(value);
    const label = discoveryText(item?.name);
    return item && catalogId(item.id) && label && catalogKey(label) === catalogKey(name)
      ? [{ id: item.id, name: label }] : [];
  });
  return new Set(matches.map(({ id }) => id)).size === 1 ? matches[0] : null;
}

export async function artistRadio(seed: CatalogSeed, deep: boolean): Promise<CatalogSuggestion[]> {
  const url = new URL(`${LISTENBRAINZ}/lb-radio/artist/${seed.id}`);
  url.search = new URLSearchParams({
    mode: deep ? "hard" : "medium", max_similar_artists: "7", max_recordings_per_artist: "6",
    pop_begin: "0", pop_end: deep ? "78" : "100",
  }).toString();
  const response = record(await catalogJson(url, 5000, 3600));
  // Take turns across artists so a single prolific artist cannot fill the shortlist.
  const groups = Object.values(response ?? {}).filter(Array.isArray).slice(0, 8);
  return Array.from({ length: 6 }, (_, index) => groups.flatMap((group): CatalogSuggestion[] => {
    const item = record(group[index]);
    if (!item || !catalogId(item.recording_mbid)) return [];
    return [{ id: item.recording_mbid, seed, popularity: typeof item.total_listen_count === "number" ? item.total_listen_count : 0 }];
  })).flat();
}

export async function tagRadio(tags: readonly string[], deep: boolean, activity = false): Promise<CatalogSuggestion[]> {
  const url = new URL(`${LISTENBRAINZ}/lb-radio/tags`);
  const params = new URLSearchParams({ count: "24", pop_begin: "0", pop_end: deep ? "78" : "100" });
  for (const tag of tags) params.append("tag", tag);
  if (tags.length > 1) params.set("operator", "or");
  url.search = params.toString();
  const response = await catalogJson(url, 5000, 3600);
  return (Array.isArray(response) ? response : []).slice(0, 24).flatMap((value: unknown): CatalogSuggestion[] => {
    const item = record(value);
    if (!item || !catalogId(item.recording_mbid)) return [];
    if (activity && item.source !== "recording" && item.source !== "release-group") return [];
    return [{ id: item.recording_mbid, popularity: 0, ...(activity ? { activity: true } : { tagged: true }) }];
  });
}

export async function favoriteArtist(url: string) {
  const item = musicCatalogItem(url);
  if (!item) return null;
  const endpoint = new URL(`${ITUNES}/lookup`);
  endpoint.search = new URLSearchParams({ id: item.id, country: item.country, entity: item.song ? "song" : "album" }).toString();
  const response = record(await catalogJson(endpoint, 2800, 86400));
  const entry = (Array.isArray(response?.results) ? response.results : []).map(record).find((row) =>
    item.song ? row?.kind === "song" && String(row.trackId) === item.id
      : row?.collectionType === "Album" && String(row.collectionId) === item.id);
  return discoveryText(entry?.artistName, 100);
}

const albumKey = (name: string) => catalogKey(name.replace(/\s+(?:-\s+(?:single|ep)|[(\[]\s*(?:deluxe|expanded|special|anniversary|remaster(?:ed)?|bonus)[^\])]*[\])])$/i, ""));
const alternateEdition = (name: string) => /\b(live|remix|instrumental|karaoke|acoustic|demo|tribute|cover|sped up|slowed)\b/i.test(name);
const FEATURING_SUFFIX = /\s+(?:[(\[]\s*)?(?:feat(?:uring)?\.?|ft\.?)\s+([^\])]+)[\])]?$/i;
const EDITION_SUFFIX = /\s*(?:[(\[]\s*(?:\d{4}\s+)?(?:remaster(?:ed)?(?:\s+\d{4})?|single(?:\s+version)?|album(?:\s+version)?|radio\s+edit|original\s+mix|deluxe(?:\s+edition)?|bonus\s+track|explicit|clean|stereo|mono|anniversary(?:\s+edition)?|expanded(?:\s+edition)?|special\s+edition)[^\])]*[\])]|\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?(?:\s+\d{4})?|single(?:\s+version)?|album(?:\s+version)?|radio\s+edit|explicit|clean))$/i;

export function cleanTrackTitle(title: string): string {
  let current = title.trim();
  for (let i = 0; i < 3; i++) {
    const next = current.replace(FEATURING_SUFFIX, "").replace(EDITION_SUFFIX, "").trim();
    if (next === current || !next) break;
    current = next;
  }
  return current;
}

const COLLABORATOR_SPLIT = /\s*(?:&|,|\band\b|\bwith\b|\bx\b|\+|\/)\s*/i;

export function splitCollaborators(artist: string): string[] {
  return artist
    .replace(FEATURING_SUFFIX, "")
    .split(COLLABORATOR_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

function primaryArtistKey(artist: string): string {
  const base = splitCollaborators(artist)[0] ?? artist;
  return catalogKey(base);
}

function trackCredit(title: string, artist: string, extraArtists: readonly { name: string }[] = []) {
  const names = [title.match(FEATURING_SUFFIX)?.[1], artist.match(FEATURING_SUFFIX)?.[1]].filter((name): name is string => Boolean(name));
  const strippedTitle = cleanTrackTitle(title);
  const strippedArtist = artist.replace(FEATURING_SUFFIX, "").trim();
  const mainCollaborators = [
    ...splitCollaborators(strippedArtist),
    ...extraArtists.map((entry) => entry.name),
  ].map(catalogKey).filter(Boolean);
  const guestCollaborators = names.flatMap((name) => splitCollaborators(name)).map(catalogKey).filter(Boolean);
  return {
    title: catalogKey(strippedTitle),
    rawTitle: catalogKey(title.replace(FEATURING_SUFFIX, "")),
    artist: catalogKey(strippedArtist),
    primaryArtist: primaryArtistKey(strippedArtist),
    collaborators: new Set([...mainCollaborators, ...guestCollaborators]),
    guests: [...new Set(guestCollaborators)].sort().join("|"),
  };
}

function sameOrSubsetCollaborators(left: ReadonlySet<string>, right: ReadonlySet<string>): { exactSet: boolean; subsetMatch: boolean } {
  if (!left.size || !right.size) return { exactSet: false, subsetMatch: false };
  const [smaller, larger] = left.size <= right.size ? [left, right] : [right, left];
  const allIncluded = [...smaller].every((name) => larger.has(name));
  return {
    exactSet: allIncluded && left.size === right.size,
    subsetMatch: allIncluded,
  };
}

export function matchAppleMusic(value: unknown, track: CatalogRecording) {
  if (!Array.isArray(value)) return null;
  const source = trackCredit(track.title, track.artist, track.artists);
  if (!source.title || !source.artist) return null;
  const sourceIsAlternate = alternateEdition(track.title);
  const matches = new Map<string, {
    trackId: string;
    url: string;
    artwork: string | null;
    sameAlbum: boolean;
    exactTitle: boolean;
    exactArtist: boolean;
    durationDiff: number;
    previewUrl?: string;
  }>();
  for (const item of value) {
    const row = record(item);
    if (!row || row.kind !== "song" || row.isStreamable !== true) continue;
    const title = discoveryText(row.trackName);
    const artist = discoveryText(row.artistName);
    const album = discoveryText(row.collectionName);
    if (!title || !artist) continue;
    const candidate = trackCredit(title, artist);
    if (candidate.title !== source.title) continue;
    const collab = sameOrSubsetCollaborators(source.collaborators, candidate.collaborators);
    const exactArtist = candidate.artist === source.artist || collab.exactSet;
    const primaryMatch = Boolean(source.primaryArtist && candidate.primaryArtist === source.primaryArtist);
    if (!exactArtist && !primaryMatch && !collab.subsetMatch) continue;
    const durationDiff = typeof track.duration === "number" && track.duration > 0 && typeof row.trackTimeMillis === "number"
      ? Math.abs(row.trackTimeMillis - track.duration)
      : 0;
    if (typeof track.duration === "number" && track.duration > 0 && typeof row.trackTimeMillis === "number" && durationDiff > 10000) continue;
    const sameAlbum = Boolean(track.album && album && albumKey(track.album) === albumKey(album));
    if (!sourceIsAlternate && alternateEdition(title)) continue;
    if (!sameAlbum && !sourceIsAlternate && album && alternateEdition(album)) continue;
    if (!collab.exactSet && candidate.guests && source.guests && candidate.guests !== source.guests && (!sameAlbum || durationDiff > 2000)) continue;
    const trackId = String(row.trackId);
    const link = appleCatalogLink(row.trackViewUrl, "track", trackId, "co", String(row.collectionId));
    if (!link) continue;
    const previewUrl = applePreviewUrl(row.previewUrl);
    matches.set(trackId, {
      trackId,
      url: link,
      artwork: appleArtwork(row.artworkUrl100),
      sameAlbum,
      exactTitle: candidate.rawTitle === source.rawTitle,
      exactArtist,
      durationDiff,
      ...(previewUrl ? { previewUrl } : {}),
    });
  }
  const candidates = [...matches.values()];
  if (!candidates.length) return null;
  candidates.sort((a, b) =>
    Number(b.sameAlbum) - Number(a.sameAlbum) ||
    Number(Boolean(b.previewUrl)) - Number(Boolean(a.previewUrl)) ||
    Number(b.exactArtist) - Number(a.exactArtist) ||
    Number(b.exactTitle) - Number(a.exactTitle) ||
    a.durationDiff - b.durationDiff ||
    a.trackId.localeCompare(b.trackId),
  );
  const best = candidates[0];
  return {
    url: best.url,
    artwork: best.artwork,
    sameAlbum: best.sameAlbum,
    ...(best.previewUrl ? { previewUrl: best.previewUrl } : {}),
  };
}

export function appleMusicSearchTerms(track: Pick<CatalogRecording, "title" | "artist">): string[] {
  const cleanedTitle = cleanTrackTitle(track.title) || track.title;
  const cleanedArtist = track.artist.replace(FEATURING_SUFFIX, "").trim() || track.artist;
  const collaborators = splitCollaborators(cleanedArtist);
  // Normalize collaborator joiners ("Tristam & Braken" -> "Tristam Braken") so iTunes tokenization matches cleanly.
  const normalizedArtist = collaborators.length > 1 ? collaborators.join(" ") : cleanedArtist;
  const terms = new Set<string>();
  terms.add(`${normalizedArtist} ${cleanedTitle}`.trim());
  for (const collaborator of collaborators.slice(0, 2)) {
    if (collaborator && collaborator.toLowerCase() !== normalizedArtist.toLowerCase()) {
      terms.add(`${collaborator} ${cleanedTitle}`.trim());
    }
  }
  return [...terms];
}

export async function appleMusicMatch(track: CatalogRecording) {
  const search = async (term: string) => {
    const response = await fetchItunesJson("/search", {
      country: "co", media: "music", entity: "song", limit: "15", term,
    }, { signal: AbortSignal.timeout(3000), revalidate: 86400 });
    return matchAppleMusic(response.results, track);
  };
  for (const term of appleMusicSearchTerms(track)) {
    const match = await search(term);
    if (match) return match;
  }
  return null;
}

function syntheticUuid(seed: string): string {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function pruneItunesCacheResults(rawResults: readonly unknown[], limit = 120): Record<string, unknown>[] {
  const rows = rawResults.map(record).filter((row): row is Record<string, unknown> => Boolean(row));
  const artistRows = rows.filter((row) => row.wrapperType === "artist");
  const mediaRows = rows
    .filter((row) => row.wrapperType !== "artist")
    .sort((a, b) => {
      const tsA = typeof a.releaseDate === "string" ? Date.parse(a.releaseDate) : Number.NEGATIVE_INFINITY;
      const tsB = typeof b.releaseDate === "string" ? Date.parse(b.releaseDate) : Number.NEGATIVE_INFINITY;
      const safeA = Number.isFinite(tsA) ? tsA : Number.NEGATIVE_INFINITY;
      const safeB = Number.isFinite(tsB) ? tsB : Number.NEGATIVE_INFINITY;
      return safeB - safeA;
    });

  return [...artistRows, ...mediaRows].slice(0, limit).map((r) => {
    const safePreview = applePreviewUrl(r.previewUrl);
    return {
      wrapperType: r.wrapperType,
      collectionType: r.collectionType,
      kind: r.kind,
      artistId: r.artistId,
      artistName: r.artistName,
      collectionId: r.collectionId,
      collectionName: r.collectionName,
      collectionViewUrl: r.collectionViewUrl,
      trackId: r.trackId,
      trackName: r.trackName,
      trackViewUrl: r.trackViewUrl,
      trackCount: r.trackCount,
      releaseDate: r.releaseDate,
      artworkUrl100: r.artworkUrl100,
      isStreamable: r.isStreamable,
      ...(safePreview ? { previewUrl: safePreview } : {}),
    };
  });
}

export type MusicCatalogSearchParams = {
  artist: string;
  releaseKind?: ReleaseKind;
  yearFrom?: number;
  yearTo?: number;
  excludeMixes?: boolean;
  limit?: number;
  appleArtistId?: string;
};

export type MusicCatalogItem = {
  id: string;
  appleId: string;
  appleArtistId: string;
  kind: "ep" | "album" | "single" | "track";
  title: string;
  artist: string;
  album: string | null;
  year: string | null;
  releaseDate: string | null;
  trackCount: number | null;
  artwork: string | null;
  appleUrl: string | null;
  previewUrl?: string;
};

export type MusicCatalogSearchResult = {
  artistName: string | null;
  artistId: string | null;
  items: MusicCatalogItem[];
};

async function fetchDiscographyJson(
  path: "/search" | "/lookup",
  params: Record<string, string>,
  options: { timeout: number; revalidate: number; signal?: AbortSignal; fetcher?: typeof fetch },
): Promise<Record<string, unknown> | null> {
  const timeoutSignal = AbortSignal.timeout(options.timeout);
  const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;
  return fetchItunesJson(path, params, { ...options, signal });
}

async function readItunesCache(db: SupabaseClient | undefined, cacheKey: string): Promise<Record<string, unknown> | null> {
  if (!db) return null;
  try {
    const { data, error } = await db.rpc("muse_itunes_cache_get", { p_cache_key: cacheKey });
    if (error || !data) return null;
    return record(data);
  } catch {
    return null;
  }
}

async function writeItunesCache(
  db: SupabaseClient | undefined,
  cacheKey: string,
  kind: "artist" | "albums" | "songs",
  payload: Record<string, unknown>,
  ttlHours: number,
): Promise<void> {
  const serverKey = process.env.ORACLE_USAGE_WRITE_KEY?.trim();
  if (!db || !serverKey || !/^[a-f0-9]{64}$/.test(serverKey)) return;
  try {
    await db.rpc("muse_itunes_cache_set", {
      p_key: serverKey,
      p_cache_key: cacheKey,
      p_kind: kind,
      p_payload: payload,
      p_ttl_hours: ttlHours,
    });
  } catch { /* Graceful no-op before SQL migration is applied. */ }
}

// Deterministic 2-step poka-yoke Apple Music / iTunes discography search (RFC 3986 %20, Supabase cache, EP/Single/Album classifier).
export async function musicCatalogSearch(
  params: MusicCatalogSearchParams,
  options: { db?: SupabaseClient; signal?: AbortSignal; fetcher?: typeof fetch } = {},
): Promise<MusicCatalogSearchResult> {
  const releaseKind: ReleaseKind = params.releaseKind ?? "any";
  const excludeMixes = params.excludeMixes !== false;
  const limit = Math.max(1, Math.min(params.limit ?? 10, 10));
  const wantedKey = catalogKey(params.artist);
  if (!wantedKey && !params.appleArtistId) return { artistName: null, artistId: null, items: [] };

  let artistId = params.appleArtistId && /^\d{1,16}$/.test(params.appleArtistId) ? params.appleArtistId : null;
  let artistName: string | null = params.artist.trim() || null;

  if (!artistId) {
    const artistCacheKey = `artist:co:${wantedKey.slice(0, 96)}`;
    const cachedArtist = await readItunesCache(options.db, artistCacheKey);
    if (typeof cachedArtist?.artistId === "string" && typeof cachedArtist?.artistName === "string") {
      artistId = cachedArtist.artistId;
      artistName = cachedArtist.artistName;
    } else {
      const searchRes = await fetchDiscographyJson("/search", {
        term: params.artist.trim(),
        media: "music",
        entity: "musicArtist",
        attribute: "artistTerm",
        country: "CO",
        limit: "5",
      }, { timeout: 4500, revalidate: 86400, signal: options.signal, fetcher: options.fetcher });
      const rows = (Array.isArray(searchRes?.results) ? searchRes.results : [])
        .map(record)
        .filter((row): row is Record<string, unknown> => Boolean(row));
      const picked = rows.find((row) => typeof row.artistName === "string" && catalogKey(row.artistName) === wantedKey)
        ?? rows.find((row) => typeof row.artistName === "string" && catalogKey(row.artistName).includes(wantedKey));
      artistId = picked && typeof picked.artistId === "number" ? String(picked.artistId) : null;
      artistName = picked && typeof picked.artistName === "string" ? discoveryText(picked.artistName, 100) : null;
      if (artistId && artistName) {
        await writeItunesCache(options.db, artistCacheKey, "artist", { artistId, artistName }, 24);
      }
    }
  }

  if (!artistId) return { artistName: null, artistId: null, items: [] };

  const entity: "album" | "song" = releaseKind === "track" ? "song" : "album";
  const cacheKind: "albums" | "songs" = entity === "album" ? "albums" : "songs";
  const discogCacheKey = `${cacheKind}:co:${artistId}`;
  let lookupRes = await readItunesCache(options.db, discogCacheKey);
  if (!lookupRes) {
    lookupRes = await fetchDiscographyJson("/lookup", {
      id: artistId,
      entity,
      limit: "200",
      country: "CO",
    }, { timeout: 5000, revalidate: 21600, signal: options.signal, fetcher: options.fetcher });
    if (lookupRes && Array.isArray(lookupRes.results)) {
      const pruned = pruneItunesCacheResults(lookupRes.results, 120);
      await writeItunesCache(options.db, discogCacheKey, cacheKind, { results: pruned }, 6);
    }
  }

  const rawRows = (Array.isArray(lookupRes?.results) ? lookupRes.results : []).map(record);
  if (!artistName) {
    const artistHeader = rawRows.find((row) => row?.wrapperType === "artist" && typeof row.artistName === "string");
    if (artistHeader && typeof artistHeader.artistName === "string") {
      artistName = discoveryText(artistHeader.artistName, 100);
    }
  }

  type Scored = MusicCatalogItem & { releaseTs: number };
  const matched: Scored[] = [];
  for (const row of rawRows) {
    if (!row) continue;
    const rowArtistId = typeof row.artistId === "number" ? String(row.artistId) : typeof row.artistId === "string" ? row.artistId : null;
    const rowArtistName = discoveryText(row.artistName, 100);
    if (!rowArtistName || isVariousArtists(rowArtistName)) continue;
    if (rowArtistId && rowArtistId !== artistId) continue;

    const rawDate = typeof row.releaseDate === "string" ? row.releaseDate : "";
    const ts = Date.parse(rawDate);
    if (!Number.isFinite(ts)) continue;
    const yearNum = new Date(ts).getUTCFullYear();
    if (params.yearFrom !== undefined && yearNum < params.yearFrom) continue;
    if (params.yearTo !== undefined && yearNum > params.yearTo) continue;
    const releaseDate = rawDate.slice(0, 10);

    if (entity === "album") {
      if (row.wrapperType !== "collection" || row.collectionType !== "Album") continue;
      const title = discoveryText(row.collectionName, 140);
      const collectionId = typeof row.collectionId === "number" ? String(row.collectionId) : null;
      if (!title || !collectionId) continue;
      if (excludeMixes && isExcludedMix(title)) continue;
      const trackCount = typeof row.trackCount === "number" && Number.isInteger(row.trackCount) ? row.trackCount : null;
      const classified = classifyReleaseKind(title, trackCount);
      if (releaseKind !== "any" && classified !== releaseKind) continue;
      const appleUrl = appleCatalogLink(row.collectionViewUrl, "album", collectionId, "co");
      matched.push({
        id: syntheticUuid(`apple-collection:${collectionId}`),
        appleId: collectionId,
        appleArtistId: artistId,
        kind: classified,
        title,
        artist: rowArtistName,
        album: title,
        year: String(yearNum),
        releaseDate,
        trackCount,
        artwork: appleArtwork(row.artworkUrl100),
        appleUrl,
        releaseTs: ts,
      });
    } else {
      if (row.wrapperType !== "track" || row.kind !== "song" || row.isStreamable === false) continue;
      const title = discoveryText(row.trackName, 140);
      const trackId = typeof row.trackId === "number" ? String(row.trackId) : null;
      const album = discoveryText(row.collectionName, 140);
      if (!title || !trackId) continue;
      if (excludeMixes && (isExcludedMix(title) || (album && isExcludedMix(album)))) continue;
      const appleUrl = appleCatalogLink(row.trackViewUrl, "track", trackId, "co", String(row.collectionId));
      const previewUrl = appleUrl ? applePreviewUrl(row.previewUrl) : null;
      matched.push({
        id: syntheticUuid(`apple-track:${trackId}`),
        appleId: trackId,
        appleArtistId: artistId,
        kind: "track",
        title,
        artist: rowArtistName,
        album,
        year: String(yearNum),
        releaseDate,
        trackCount: null,
        artwork: appleArtwork(row.artworkUrl100),
        appleUrl,
        ...(previewUrl ? { previewUrl } : {}),
        releaseTs: ts,
      });
    }
  }

  matched.sort((a, b) => b.releaseTs - a.releaseTs);
  const seen = new Set<string>();
  const items: MusicCatalogItem[] = [];
  for (const item of matched) {
    const dedup = `${item.kind}:${catalogKey(item.title)}`;
    if (!dedup || seen.has(dedup)) continue;
    seen.add(dedup);
    const { releaseTs: _ts, ...clean } = item;
    items.push(clean);
    if (items.length >= limit) break;
  }

  return { artistName: artistName ?? params.artist.trim(), artistId, items };
}
