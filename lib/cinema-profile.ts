import type { DiscoveryTier } from "./discovery/core";
import type { DiscoveryEngine, DiscoveryStatus } from "./muse-recommendations";
import type { OracleUsage } from "./oracle";

export type CinemaMediaType = "movie" | "tv";
export type CinemaKindFilter = "all" | CinemaMediaType;
export type CinemaDiscoveryMode = "mix" | "fresh" | "deep" | "library";
export type CinemaFeedback = "more" | "hide" | "seen";

export const CINEMA_DISCOVERY_MODES: Record<CinemaDiscoveryMode, string> = {
  mix: "Para ti",
  fresh: "Nuevos rumbos",
  deep: "Joyas ocultas",
  library: "De tu biblioteca",
};

export const CINEMA_KIND_LABELS: Record<CinemaKindFilter, string> = {
  all: "Todo",
  movie: "Películas",
  tv: "Series",
};

export type CinemaDiscoveryRequest = {
  mode: CinemaDiscoveryMode;
  kind: CinemaKindFilter;
  count: number;
  genre?: string;
  reference?: string;
  position?: number;
  nuance?: string;
  yearFrom?: number;
  yearTo?: number;
  language?: string;
  minRating?: number;
  maxRuntime?: number;
};

export type CinemaSeedRow = {
  media_type: CinemaMediaType;
  tmdb_id: number;
  title: string;
  tier?: DiscoveryTier;
  creator?: string | null;
  release_year?: string | null;
  genres?: string[];
  keywords?: string[];
};

export type CinemaHideRow = {
  media_type: CinemaMediaType;
  tmdb_id: number;
  creator?: string | null;
  genres?: string[];
  keywords?: string[];
};

export type CinemaCirclePick = {
  tmdb_id: number;
  title: string;
  release_year?: string | null;
  username: string;
  rating?: number | null;
  liked?: boolean;
  friend_count?: number;
  creator?: string | null;
  genres?: string[];
  keywords?: string[];
  poster_path?: string | null;
  vote_average?: number | null;
  vote_count?: number | null;
};

export type CinemaTasteProfile = {
  seeds: CinemaSeedRow[];
  hides: CinemaHideRow[];
  circle_picks?: CinemaCirclePick[];
  watched_count: number;
};

export type CinemaLibraryUnwatchedRow = {
  jellyfin_item_id: string;
  media_type: CinemaMediaType;
  tmdb_id: number;
  title: string;
  year: string | null;
  genres: string[];
  date_added: string | null;
  poster_path: string | null;
  creator: string | null;
  keywords: string[];
  vote_average: number | null;
  vote_count: number | null;
};

export type CinemaRecommendation = {
  key: string;
  media_type: CinemaMediaType;
  tmdb_id: number;
  title: string;
  year: string | null;
  overview: string | null;
  poster_path: string | null;
  rating: number | null;
  genres: string[];
  reason: string;
  origin?: DiscoveryEngine;
  in_library?: boolean;
};

export type CinemaPooledCandidate = CinemaRecommendation & {
  creator?: string | null;
  known?: boolean;
};

export type CinemaDiscoveryResult = {
  status: "ok" | "no_matches" | "unknown_reference";
  items: CinemaRecommendation[];
  engine?: DiscoveryEngine;
  hasPool?: boolean;
  seeded?: boolean;
  approximate?: boolean;
  relaxed?: string[];
};

export type CinemaDiscoveryMetrics = {
  elapsedMs: number;
  titles: number;
  usage?: OracleUsage;
};

export type CinemaStatusPayload = DiscoveryStatus;

export type LetterboxdRow = {
  title: string;
  year: string | null;
  rating: number | null;
  watchedAt: string | null;
};

const POSTER_RE = /^\/[a-z\d_-]+\.(jpe?g|png|webp)$/i;
const YEAR_RE = /^\d{4}$/;

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown, limit = 180): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length && clean.length <= limit && !/[\p{Cc}]/u.test(clean) ? clean : null;
}

export function cinemaKey(mediaType: CinemaMediaType, tmdbId: number): string {
  return `${mediaType}:${tmdbId}`;
}

function readInt(value: unknown, min: number, max: number): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) return null;
  return value;
}

function readNum(value: unknown, min: number, max: number): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return null;
  return Math.round(value * 10) / 10;
}

export function readCinemaDiscoveryRequest(value: unknown): CinemaDiscoveryRequest | null {
  if (!isObj(value)) return null;
  const mode = value.mode ?? "mix";
  const kind = value.kind ?? "all";
  const count = value.count ?? 5;
  if (typeof mode !== "string" || !Object.hasOwn(CINEMA_DISCOVERY_MODES, mode)) return null;
  if (typeof kind !== "string" || !Object.hasOwn(CINEMA_KIND_LABELS, kind)) return null;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1 || count > 5) return null;
  const genre = text(value.genre, 45);
  const reference = text(value.reference, 100);
  const nuance = text(value.nuance, 120);
  const rawPos = readInt(value.position, 1, 5);
  if (rawPos === null) return null;
  const rawYearFrom = readInt(value.yearFrom ?? value.year_from, 1900, 2100);
  const rawYearTo = readInt(value.yearTo ?? value.year_to, 1900, 2100);
  const rawMinRating = readNum(value.minRating ?? value.min_rating, 1, 9.5);
  const rawMaxRuntime = readInt(value.maxRuntime ?? value.max_runtime, 30, 300);
  if (rawYearFrom === null || rawYearTo === null || rawMinRating === null || rawMaxRuntime === null) return null;

  let yearFrom = rawYearFrom;
  let yearTo = rawYearTo;
  if (yearFrom !== undefined && yearTo !== undefined && yearFrom > yearTo) {
    [yearFrom, yearTo] = [yearTo, yearFrom];
  }

  const rawLang = typeof value.language === "string" ? value.language.trim().toLowerCase() : undefined;
  const language = rawLang && /^[a-z]{2}$/.test(rawLang) ? rawLang : undefined;

  return {
    mode: mode as CinemaDiscoveryMode,
    kind: kind as CinemaKindFilter,
    count,
    ...(genre ? { genre } : {}),
    ...(reference && !rawPos ? { reference } : {}),
    ...(rawPos ? { position: rawPos } : {}),
    ...(nuance ? { nuance } : {}),
    ...(yearFrom !== undefined ? { yearFrom } : {}),
    ...(yearTo !== undefined ? { yearTo } : {}),
    ...(language ? { language } : {}),
    ...(rawMinRating !== undefined ? { minRating: rawMinRating } : {}),
    ...(rawMaxRuntime !== undefined ? { maxRuntime: rawMaxRuntime } : {}),
  };
}

export function hasCinemaHardFilters(query: CinemaDiscoveryRequest): boolean {
  return Boolean(
    query.yearFrom !== undefined || query.yearTo !== undefined || query.language ||
    query.minRating !== undefined || query.maxRuntime !== undefined || query.genre,
  );
}

export function matchesCinemaHardFilters(
  item: {
    media_type: CinemaMediaType;
    year: string | null;
    rating: number | null;
    original_language?: string | null;
  },
  query: CinemaDiscoveryRequest,
): boolean {
  if (query.kind !== "all" && item.media_type !== query.kind) return false;
  if (query.yearFrom !== undefined || query.yearTo !== undefined) {
    if (!item.year) return false;
    const numericYear = Number(item.year);
    if (!Number.isInteger(numericYear)) return false;
    if (query.yearFrom !== undefined && numericYear < query.yearFrom) return false;
    if (query.yearTo !== undefined && numericYear > query.yearTo) return false;
  }
  if (query.language && item.original_language && item.original_language.toLowerCase() !== query.language) {
    return false;
  }
  if (query.minRating !== undefined && (item.rating === null || item.rating < query.minRating)) {
    return false;
  }
  return true;
}

export function summarizeCinemaFallbackReply(query: CinemaDiscoveryRequest, result: CinemaDiscoveryResult): string {
  if (result.status === "unknown_reference") {
    return "No pude identificar ese título de referencia. Prueba con su nombre completo o pídeme otro género.";
  }
  if (!result.items.length) {
    return "No encontré títulos nuevos que cumplan exactamente con todos esos filtros. Si quieres, ampliamos el rango de años o el género.";
  }
  const noun = query.kind === "movie"
    ? (result.items.length === 1 ? "película" : "películas")
    : query.kind === "tv"
      ? (result.items.length === 1 ? "serie" : "series")
      : (result.items.length === 1 ? "título" : "títulos");
  const details: string[] = [];
  if (query.genre) details.push(`de ${query.genre.toLowerCase()}`);
  if (query.yearFrom && query.yearTo && query.yearFrom === query.yearTo) details.push(`de ${query.yearFrom}`);
  else if (query.yearFrom && query.yearTo) details.push(`entre ${query.yearFrom} y ${query.yearTo}`);
  else if (query.yearFrom) details.push(`desde ${query.yearFrom}`);
  else if (query.yearTo) details.push(`hasta ${query.yearTo}`);
  const filterPhrase = details.length ? ` ${details.join(" ")}` : "";
  if (result.relaxed?.includes("year")) {
    return `No hubo suficientes estrenos exactos con ese filtro de año, así que amplié un poco el rango y rescaté ${result.items.length} ${noun}${query.genre ? ` de ${query.genre.toLowerCase()}` : ""} para ti.`;
  }
  if (result.approximate) {
    return `Encontré ${result.items.length} ${noun}${filterPhrase} que se acercan a lo que pediste según tu perfil.`;
  }
  return `Encontré ${result.items.length} ${noun}${filterPhrase} que encajan con lo que buscas.`;
}

export function readCinemaRecommendation(value: unknown): CinemaRecommendation | null {
  if (!isObj(value)) return null;
  const media_type = value.media_type;
  const tmdb_id = value.tmdb_id;
  const title = text(value.title, 200);
  const reason = text(value.reason, 230);
  if ((media_type !== "movie" && media_type !== "tv") ||
      typeof tmdb_id !== "number" || !Number.isSafeInteger(tmdb_id) || tmdb_id <= 0 ||
      !title || !reason) return null;
  const year = typeof value.year === "string" && YEAR_RE.test(value.year) ? value.year : null;
  const poster_path = typeof value.poster_path === "string" && POSTER_RE.test(value.poster_path) ? value.poster_path : null;
  const overview = text(value.overview, 400);
  const rating = typeof value.rating === "number" && Number.isFinite(value.rating) && value.rating >= 0 && value.rating <= 10
    ? Math.round(value.rating * 10) / 10 : null;
  const genres = Array.isArray(value.genres)
    ? value.genres.flatMap((g) => { const clean = text(g, 40); return clean ? [clean] : []; }).slice(0, 4)
    : [];
  return {
    key: cinemaKey(media_type, tmdb_id),
    media_type,
    tmdb_id,
    title,
    year,
    overview,
    poster_path,
    rating,
    genres,
    reason,
    ...(value.origin === "quick" || value.origin === "curated" ? { origin: value.origin } : {}),
    ...(value.in_library === true ? { in_library: true } : {}),
  };
}

export function readCinemaDiscoveryResult(value: unknown): CinemaDiscoveryResult | null {
  if (!isObj(value) || !Array.isArray(value.items) || value.items.length > 5) return null;
  if (value.status !== "ok" && value.status !== "no_matches" && value.status !== "unknown_reference") return null;
  const items = value.items.flatMap((entry) => {
    const parsed = readCinemaRecommendation(entry);
    return parsed ? [parsed] : [];
  });
  const relaxed = Array.isArray(value.relaxed)
    ? value.relaxed.flatMap((entry) => typeof entry === "string" && entry.trim() ? [entry.trim().slice(0, 20)] : []).slice(0, 4)
    : [];
  return {
    status: items.length ? "ok" : value.status === "unknown_reference" ? "unknown_reference" : "no_matches",
    items,
    ...(value.engine === "quick" || value.engine === "curated" ? { engine: value.engine } : {}),
    ...(value.hasPool === true ? { hasPool: true } : {}),
    ...(typeof value.seeded === "boolean" ? { seeded: value.seeded } : {}),
    ...(value.approximate === true ? { approximate: true } : {}),
    ...(relaxed.length ? { relaxed } : {}),
  };
}

export function readCinemaPooledCandidates(raw: unknown): CinemaPooledCandidate[] {
  if (!Array.isArray(raw)) return [];
  const items: CinemaPooledCandidate[] = [];
  for (const entry of raw.slice(0, 15)) {
    const base = readCinemaRecommendation(entry);
    if (!base || !isObj(entry)) continue;
    items.push({
      ...base,
      creator: text(entry.creator, 140),
      ...(typeof entry.known === "boolean" ? { known: entry.known } : {}),
    });
  }
  return items;
}

const TIER_LABELS: Record<DiscoveryTier, string> = {
  recent: "tu historial reciente",
  core: "tus pedidos y favoritos",
  classic: "tus mejor valoradas",
};

export function formatCinemaReason(params: {
  mode: CinemaDiscoveryMode;
  seedTitle?: string;
  seedTier?: DiscoveryTier;
  sharedFacet?: string;
  rating?: number | null;
  seeded: boolean;
  circleUser?: string;
  circleRating?: number | null;
  circleCount?: number;
}): string {
  const { mode, seedTitle, seedTier, sharedFacet, rating, seeded, circleUser, circleRating, circleCount } = params;
  if (circleUser) {
    const score = circleRating ? ` (${circleRating}/5)` : "";
    const extra = circleCount && circleCount > 1 ? ` y ${circleCount - 1} más` : "";
    if (sharedFacet) return `En el feed de @${circleUser}${extra}${score} · «${sharedFacet}».`;
    return `En el feed de @${circleUser}${extra}${score} en Letterboxd.`;
  }
  if (seedTitle) {
    const ctx = seedTier ? ` (${TIER_LABELS[seedTier]})` : "";
    if (sharedFacet) return `Afín a ${seedTitle}${ctx} · «${sharedFacet}».`;
    return `Afín a ${seedTitle}${ctx}.`;
  }
  if (mode === "library") {
    if (sharedFacet) return `En tu Jellyfin sin ver · afin a «${sharedFacet}».`;
    return rating ? `En tu Jellyfin sin ver (${rating.toFixed(1)}/10).` : "Disponible en tu Jellyfin sin ver.";
  }
  if (mode === "deep") {
    if (sharedFacet && rating) return `Joya poco comercial de «${sharedFacet}» (${rating.toFixed(1)}/10).`;
    if (sharedFacet) return `Propuesta menos comercial de «${sharedFacet}».`;
    return rating ? `Joya menos comercial bien valorada (${rating.toFixed(1)}/10).` : "Joya menos comercial del catálogo.";
  }
  if (sharedFacet) return `Conecta con tu perfil por «${sharedFacet}».`;
  if (!seeded) return rating ? `Selección inicial destacada (${rating.toFixed(1)}/10).` : "Selección inicial para calibrar tu perfil.";
  return mode === "fresh" ? "Un giro distinto fuera de tus géneros habituales." : "Recomendación alineada a tu biblioteca.";
}

function normTag(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

// Pure deterministic ranking for unwatched Jellyfin titles ("From your library").
// Lives in cinema-profile.ts (zero runtime relative imports) so Node tests import it directly.
export function rankLibraryUnwatched(
  rows: readonly CinemaLibraryUnwatchedRow[],
  profile: CinemaTasteProfile,
  query: CinemaDiscoveryRequest,
  options: {
    previousKeys?: ReadonlySet<string>;
    excludeKeys?: ReadonlySet<string>;
    nowMs?: number;
  } = {},
): CinemaPooledCandidate[] {
  const allowedTypes: CinemaMediaType[] = query.kind === "all" ? ["movie", "tv"] : [query.kind];
  const explicitGenreKey = query.genre ? normTag(query.genre) : "";
  const positiveCounts = new Map<string, { label: string; weight: number }>();
  for (const seed of profile.seeds ?? []) {
    const seen = new Set<string>();
    for (const raw of [...(seed.genres ?? []), ...(seed.keywords ?? [])]) {
      const k = normTag(raw);
      if (!k || seen.has(k)) continue;
      seen.add(k);
      const prev = positiveCounts.get(k);
      positiveCounts.set(k, { label: prev?.label ?? raw, weight: (prev?.weight ?? 0) + 1 });
    }
  }
  const negativeCreators = new Set((profile.hides ?? []).map((h) => normTag(h.creator ?? "")).filter(Boolean));
  const negativeTags = new Set<string>();
  for (const hide of profile.hides ?? []) {
    for (const raw of [...(hide.genres ?? []), ...(hide.keywords ?? [])]) {
      const k = normTag(raw);
      if (k) negativeTags.add(k);
    }
  }
  const seeded = positiveCounts.size > 0;
  const nowMs = options.nowMs ?? Date.now();
  const previousKeys = options.previousKeys ?? new Set<string>();
  const excludeKeys = options.excludeKeys ?? new Set<string>();

  const scored: { candidate: CinemaPooledCandidate; score: number }[] = [];
  for (const row of rows) {
    if (!allowedTypes.includes(row.media_type)) continue;
    const key = cinemaKey(row.media_type, row.tmdb_id);
    if (excludeKeys.has(key)) continue;
    const rating = typeof row.vote_average === "number" && Number.isFinite(row.vote_average)
      ? Math.round(row.vote_average * 10) / 10 : null;
    if (!matchesCinemaHardFilters({ media_type: row.media_type, year: row.year, rating }, query)) continue;
    if (explicitGenreKey && !row.genres.some((g) => normTag(g).includes(explicitGenreKey))) continue;

    let bonus = 0;
    let penalty = row.creator && negativeCreators.has(normTag(row.creator)) ? 3 : 0;
    let sharedFacet: string | undefined;
    let bestWeight = 0;
    const seenTags = new Set<string>();
    for (const raw of [...row.genres, ...(row.keywords ?? [])]) {
      const k = normTag(raw);
      if (!k || seenTags.has(k)) continue;
      seenTags.add(k);
      const pos = positiveCounts.get(k);
      if (pos) {
        bonus += Math.min(2.5, 0.7 + pos.weight * 0.45);
        if (pos.weight > bestWeight) {
          bestWeight = pos.weight;
          sharedFacet = pos.label;
        }
      }
      if (negativeTags.has(k)) penalty += 0.9;
    }

    const addedMs = row.date_added ? Date.parse(row.date_added) : Number.NaN;
    const ageDays = Number.isFinite(addedMs) ? Math.max(0, (nowMs - addedMs) / 86_400_000) : 180;
    const recencyScore = Math.max(0, 1.8 - ageDays / 100);
    const ratingScore = rating !== null ? (rating - 6.0) * 0.75 : 0;
    const score = bonus * 1.4 - penalty + recencyScore + ratingScore
      + (row.poster_path ? 0.35 : 0) - (previousKeys.has(key) ? 20 : 0);

    scored.push({
      score,
      candidate: {
        key,
        media_type: row.media_type,
        tmdb_id: row.tmdb_id,
        title: row.title,
        year: row.year,
        overview: null,
        poster_path: row.poster_path,
        rating,
        genres: row.genres.slice(0, 4),
        reason: formatCinemaReason({
          mode: "library",
          sharedFacet,
          rating,
          seeded,
        }),
        origin: "quick",
        in_library: true,
        creator: row.creator,
      },
    });
  }

  scored.sort((a, b) => b.score - a.score || a.candidate.title.localeCompare(b.candidate.title));
  return scored.slice(0, 16).map(({ candidate }) => candidate);
}

function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

// Parse Letterboxd watched.csv or ratings.csv exports safely in the browser (0 dependencies).
export function parseLetterboxdCsv(csvText: string, maxRows = 400): LetterboxdRow[] {
  const lines = csvText.replace(/^\uFEFF/, "").split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length < 2) throw new Error("El archivo CSV no contiene películas.");
  const headers = splitCsvLine(lines[0]).map((h) => h.toLowerCase());
  const nameIdx = headers.indexOf("name");
  const yearIdx = headers.indexOf("year");
  const dateIdx = headers.indexOf("date");
  const ratingIdx = headers.indexOf("rating");
  if (nameIdx < 0 || yearIdx < 0) {
    throw new Error("El archivo no parece un CSV exportado de Letterboxd (watched.csv o ratings.csv).");
  }
  const seen = new Set<string>();
  const rows: LetterboxdRow[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line);
    const title = text(cells[nameIdx], 200);
    if (!title) continue;
    const rawYear = cells[yearIdx] ?? "";
    const year = YEAR_RE.test(rawYear) ? rawYear : null;
    const dedupeKey = `${title.toLowerCase()}::${year ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const rawRating = ratingIdx >= 0 ? Number(cells[ratingIdx]) : Number.NaN;
    const rating = Number.isFinite(rawRating) && rawRating >= 0.5 && rawRating <= 5
      ? Math.round(rawRating * 2) / 2 : null;
    const rawDate = dateIdx >= 0 ? (cells[dateIdx] ?? "") : "";
    const watchedAt = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? `${rawDate}T12:00:00Z` : null;
    rows.push({ title, year, rating, watchedAt });
    if (rows.length >= maxRows) break;
  }
  if (!rows.length) throw new Error("No se encontraron títulos válidos en el CSV.");
  return rows;
}
