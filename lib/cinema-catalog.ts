import type { CinemaKindFilter, CinemaMediaType } from "./cinema-profile";

const TMDB = "https://api.themoviedb.org/3";
const POSTER_RE = /^\/[a-z\d_-]+\.(jpe?g|png|webp)$/i;

export type TmdbTitle = {
  media_type: CinemaMediaType;
  tmdb_id: number;
  title: string;
  year: string | null;
  overview: string | null;
  poster_path: string | null;
  rating: number | null;
  vote_count: number;
  genres: string[];
  genre_ids: number[];
  keywords: string[];
  creator: string | null;
  creator_id?: number | null;
  original_language: string | null;
  runtime_minutes?: number | null;
  seasons_count?: number | null;
};

const MOVIE_GENRES: Record<number, string> = {
  28: "Acción", 12: "Aventura", 16: "Animación", 35: "Comedia", 80: "Crimen",
  99: "Documental", 18: "Drama", 10751: "Familia", 14: "Fantasía", 36: "Historia",
  27: "Terror", 10402: "Música", 9648: "Misterio", 10749: "Romance", 878: "Ciencia ficción",
  53: "Thriller", 10752: "Bélica", 37: "Western",
};

const TV_GENRES: Record<number, string> = {
  10759: "Acción y aventura", 16: "Animación", 35: "Comedia", 80: "Crimen",
  99: "Documental", 18: "Drama", 10751: "Familia", 9648: "Misterio",
  10765: "Ciencia ficción y fantasía", 10768: "Guerra y política", 37: "Western",
};

function genreNameMap(type: CinemaMediaType): Record<number, string> {
  return type === "movie" ? MOVIE_GENRES : TV_GENRES;
}

const GENRE_ALIASES: Record<string, { movie?: number; tv?: number }> = {
  "action": { movie: 28, tv: 10759 }, "accion": { movie: 28, tv: 10759 },
  "adventure": { movie: 12, tv: 10759 }, "aventura": { movie: 12, tv: 10759 },
  "animation": { movie: 16, tv: 16 }, "animacion": { movie: 16, tv: 16 }, "anime": { movie: 16, tv: 16 },
  "comedy": { movie: 35, tv: 35 }, "comedia": { movie: 35, tv: 35 },
  "crime": { movie: 80, tv: 80 }, "crimen": { movie: 80, tv: 80 }, "policiaca": { movie: 80, tv: 80 },
  "documentary": { movie: 99, tv: 99 }, "documental": { movie: 99, tv: 99 },
  "drama": { movie: 18, tv: 18 },
  "family": { movie: 10751, tv: 10751 }, "familia": { movie: 10751, tv: 10751 }, "familiar": { movie: 10751, tv: 10751 },
  "fantasy": { movie: 14, tv: 10765 }, "fantasia": { movie: 14, tv: 10765 },
  "history": { movie: 36, tv: 10768 }, "historia": { movie: 36, tv: 10768 }, "historica": { movie: 36, tv: 10768 },
  "horror": { movie: 27, tv: 9648 }, "terror": { movie: 27, tv: 9648 }, "miedo": { movie: 27, tv: 9648 },
  "music": { movie: 10402 }, "musica": { movie: 10402 }, "musical": { movie: 10402 },
  "mystery": { movie: 9648, tv: 9648 }, "misterio": { movie: 9648, tv: 9648 }, "suspenso": { movie: 53, tv: 9648 }, "suspense": { movie: 53, tv: 9648 },
  "romance": { movie: 10749, tv: 18 }, "romantica": { movie: 10749, tv: 18 },
  "sci fi": { movie: 878, tv: 10765 }, "sci-fi": { movie: 878, tv: 10765 }, "science fiction": { movie: 878, tv: 10765 }, "ciencia ficcion": { movie: 878, tv: 10765 },
  "thriller": { movie: 53, tv: 9648 },
  "war": { movie: 10752, tv: 10768 }, "belica": { movie: 10752, tv: 10768 }, "guerra": { movie: 10752, tv: 10768 },
  "western": { movie: 37, tv: 37 },
};

export function genreIdsForNames(type: CinemaMediaType, names: readonly string[]): number[] {
  const table = genreNameMap(type);
  const reverse = new Map<string, number>();
  for (const [id, label] of Object.entries(table)) {
    reverse.set(label.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase(), Number(id));
  }
  const ids: number[] = [];
  for (const raw of names) {
    const key = raw.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().trim();
    const hit = reverse.get(key) ?? GENRE_ALIASES[key]?.[type];
    if (hit && !ids.includes(hit)) ids.push(hit);
  }
  return ids;
}

export function tmdbConfigured(): boolean {
  return Boolean(process.env.TMDB_READ_ACCESS_TOKEN?.trim() || process.env.TMDB_API_KEY?.trim());
}

async function tmdbJson(
  path: string,
  params: Record<string, string> = {},
  revalidate = 86400,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const bearer = process.env.TMDB_READ_ACCESS_TOKEN?.trim();
  const apiKey = process.env.TMDB_API_KEY?.trim();
  if (!bearer && !apiKey) throw new Error("TMDB not configured");
  const url = new URL(`${TMDB}${path}`);
  const query = new URLSearchParams({ language: "es-MX", ...params });
  if (!bearer && apiKey) query.set("api_key", apiKey);
  url.search = query.toString();
  const headers: HeadersInit = { Accept: "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) };
  const timeoutSignal = AbortSignal.timeout(4500);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  const response = await fetch(url, { headers, redirect: "error", signal: combinedSignal, next: { revalidate } });
  if (!response.ok) throw new Error(`TMDB HTTP ${response.status}`);
  const body: unknown = await response.json();
  return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

function parseListRow(mediaType: CinemaMediaType, raw: unknown): TmdbTitle | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const id = row.id;
  const title = typeof row.title === "string" ? row.title.trim() : typeof row.name === "string" ? row.name.trim() : "";
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0 || !title) return null;
  const rawDate = typeof row.release_date === "string" ? row.release_date : typeof row.first_air_date === "string" ? row.first_air_date : "";
  const year = /^\d{4}/.test(rawDate) ? rawDate.slice(0, 4) : null;
  const poster = typeof row.poster_path === "string" && POSTER_RE.test(row.poster_path) ? row.poster_path : null;
  const overview = typeof row.overview === "string" && row.overview.trim() ? row.overview.trim().slice(0, 360) : null;
  const voteAvg = typeof row.vote_average === "number" && Number.isFinite(row.vote_average) ? Math.round(row.vote_average * 10) / 10 : null;
  const voteCount = typeof row.vote_count === "number" && Number.isSafeInteger(row.vote_count) && row.vote_count >= 0 ? row.vote_count : 0;
  const map = genreNameMap(mediaType);
  const genreIds = Array.isArray(row.genre_ids)
    ? row.genre_ids.filter((g): g is number => typeof g === "number" && Number.isInteger(g))
    : Array.isArray(row.genres)
      ? row.genres.flatMap((g) => g && typeof g === "object" && typeof (g as { id?: unknown }).id === "number" ? [(g as { id: number }).id] : [])
      : [];
  const genres = Array.isArray(row.genres)
    ? row.genres.flatMap((g) => g && typeof g === "object" && typeof (g as { name?: unknown }).name === "string" ? [(g as { name: string }).name.trim()] : []).filter(Boolean)
    : genreIds.flatMap((gid) => map[gid] ? [map[gid]] : []);
  const originalLanguage = typeof row.original_language === "string" && /^[a-z]{2}$/i.test(row.original_language.trim())
    ? row.original_language.trim().toLowerCase() : null;
  return {
    media_type: mediaType,
    tmdb_id: id,
    title,
    year,
    overview,
    poster_path: poster,
    rating: voteAvg,
    vote_count: voteCount,
    genres: [...new Set(genres)].slice(0, 5),
    genre_ids: genreIds,
    keywords: [],
    creator: null,
    original_language: originalLanguage,
  };
}

export async function fetchTitleDetails(mediaType: CinemaMediaType, tmdbId: number, signal?: AbortSignal): Promise<TmdbTitle | null> {
  const data = await tmdbJson(`/${mediaType}/${tmdbId}`, { append_to_response: "credits,keywords" }, 86400, signal);
  const base = parseListRow(mediaType, data);
  if (!base) return null;
  let creator: string | null = null;
  let creatorId: number | null = null;
  if (mediaType === "movie") {
    const credits = data.credits as { crew?: unknown[] } | undefined;
    const director = Array.isArray(credits?.crew)
      ? credits.crew.find((member) => member && typeof member === "object" && (member as { job?: unknown }).job === "Director") as { id?: unknown; name?: unknown } | undefined
      : undefined;
    if (typeof director?.name === "string" && director.name.trim()) {
      creator = director.name.trim();
      if (typeof director.id === "number" && Number.isSafeInteger(director.id) && director.id > 0) creatorId = director.id;
    }
  } else if (Array.isArray(data.created_by)) {
    const first = data.created_by[0] as { id?: unknown; name?: unknown } | undefined;
    if (typeof first?.name === "string" && first.name.trim()) {
      creator = first.name.trim();
      if (typeof first.id === "number" && Number.isSafeInteger(first.id) && first.id > 0) creatorId = first.id;
    }
  }
  const kwBlock = data.keywords as { keywords?: unknown[]; results?: unknown[] } | undefined;
  const kwList = Array.isArray(kwBlock?.keywords) ? kwBlock.keywords : Array.isArray(kwBlock?.results) ? kwBlock.results : [];
  const keywords = kwList
    .flatMap((k) => k && typeof k === "object" && typeof (k as { name?: unknown }).name === "string" ? [(k as { name: string }).name.trim().toLowerCase()] : [])
    .filter(Boolean)
    .slice(0, 8);
  const runtimeRaw = mediaType === "movie"
    ? data.runtime
    : Array.isArray(data.episode_run_time) ? data.episode_run_time[0] : undefined;
  const runtimeMinutes = typeof runtimeRaw === "number" && Number.isInteger(runtimeRaw) && runtimeRaw > 0 && runtimeRaw <= 1000
    ? runtimeRaw : null;
  const seasonsRaw = mediaType === "tv" ? data.number_of_seasons : undefined;
  const seasonsCount = typeof seasonsRaw === "number" && Number.isInteger(seasonsRaw) && seasonsRaw > 0 && seasonsRaw <= 200
    ? seasonsRaw : null;
  return { ...base, creator, creator_id: creatorId, keywords, runtime_minutes: runtimeMinutes, seasons_count: seasonsCount };
}

export async function fetchTmdbNeighbors(mediaType: CinemaMediaType, tmdbId: number, deep: boolean): Promise<TmdbTitle[]> {
  const endpoint = deep ? `/${mediaType}/${tmdbId}/similar` : `/${mediaType}/${tmdbId}/recommendations`;
  const data = await tmdbJson(endpoint, { page: "1" }, 3600);
  const rows = Array.isArray(data.results) ? data.results : [];
  return rows.flatMap((row) => {
    const parsed = parseListRow(mediaType, row);
    return parsed ? [parsed] : [];
  }).slice(0, 16);
}

export type TmdbDiscoverOptions = {
  genreIds?: readonly number[];
  deep?: boolean;
  page?: number;
  yearFrom?: number;
  yearTo?: number;
  language?: string;
  minRating?: number;
  maxRuntime?: number;
  currentYear?: number;
  signal?: AbortSignal;
};

export async function discoverTmdbTitles(
  mediaType: CinemaMediaType,
  options: TmdbDiscoverOptions = {},
): Promise<TmdbTitle[]> {
  const {
    genreIds = [], deep = false, page = 1,
    yearFrom, yearTo, language, minRating, maxRuntime,
    currentYear = new Date().getUTCFullYear(),
    signal,
  } = options;
  const recentRelease = yearFrom !== undefined && yearFrom >= currentYear - 1;
  const minVotes = recentRelease ? 15 : (deep ? 120 : (yearFrom || language || maxRuntime ? 80 : 450));
  const voteFloor = minRating !== undefined ? minRating : (recentRelease ? 6.0 : (deep ? 7.2 : 6.8));

  const params: Record<string, string> = {
    include_adult: "false",
    sort_by: deep ? "vote_average.desc" : "popularity.desc",
    "vote_average.gte": String(voteFloor),
    "vote_count.gte": String(minVotes),
    page: String(Math.max(1, Math.min(page, 5))),
  };
  if (deep && !recentRelease) params["vote_count.lte"] = "2500";
  if (genreIds.length) params.with_genres = genreIds.slice(0, 2).join("|");
  if (yearFrom !== undefined) {
    params[mediaType === "movie" ? "primary_release_date.gte" : "first_air_date.gte"] = `${yearFrom}-01-01`;
  }
  if (yearTo !== undefined) {
    params[mediaType === "movie" ? "primary_release_date.lte" : "first_air_date.lte"] = `${yearTo}-12-31`;
  }
  if (language) params.with_original_language = language;
  if (mediaType === "movie" && maxRuntime !== undefined) params["with_runtime.lte"] = String(maxRuntime);

  const data = await tmdbJson(`/discover/${mediaType}`, params, recentRelease ? 1800 : 3600, signal);
  const rows = Array.isArray(data.results) ? data.results : [];
  return rows.flatMap((row) => {
    const parsed = parseListRow(mediaType, row);
    return parsed ? [parsed] : [];
  }).slice(0, 20);
}

export async function searchTmdbMovie(title: string, year: string | null): Promise<TmdbTitle | null> {
  const params: Record<string, string> = { query: title, include_adult: "false", page: "1" };
  if (year) params.primary_release_year = year;
  const data = await tmdbJson("/search/movie", params, 86400);
  const rows = Array.isArray(data.results) ? data.results : [];
  const first = rows[0] ? parseListRow("movie", rows[0]) : null;
  return first;
}

export async function searchTmdbTitle(query: string, kind: CinemaKindFilter = "all"): Promise<TmdbTitle | null> {
  const endpoint = kind === "movie" ? "/search/movie" : kind === "tv" ? "/search/tv" : "/search/multi";
  const data = await tmdbJson(endpoint, { query, include_adult: "false", page: "1" }, 86400);
  const rows = Array.isArray(data.results) ? data.results : [];
  for (const raw of rows) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const row = raw as Record<string, unknown>;
    const resolvedType: CinemaMediaType | null = kind !== "all"
      ? kind
      : row.media_type === "movie" || row.media_type === "tv"
        ? row.media_type
        : null;
    if (!resolvedType) continue;
    const parsed = parseListRow(resolvedType, row);
    if (parsed) return parsed;
  }
  return null;
}

export type CinemaPersonCreditRole = "director" | "actor" | "any";
export type CinemaPersonCredit = TmdbTitle & { credit_role: "director" | "actor" | "crew" };

// Resolve a person by tmdb_person_id or person_name in one tool call and return pruned filmography credits.
export async function cinemaPersonCredits(params: {
  tmdbPersonId?: number;
  personName?: string;
  role?: CinemaPersonCreditRole;
  yearFrom?: number;
  yearTo?: number;
  limit?: number;
  signal?: AbortSignal;
}): Promise<{ personId: number | null; personName: string | null; items: CinemaPersonCredit[] }> {
  const role: CinemaPersonCreditRole = params.role ?? "any";
  const limit = Math.max(1, Math.min(params.limit ?? 10, 12));
  let personId = typeof params.tmdbPersonId === "number" && Number.isSafeInteger(params.tmdbPersonId) && params.tmdbPersonId > 0
    ? params.tmdbPersonId : null;
  let personName = params.personName?.trim() || null;

  if (!personId && personName) {
    const search = await tmdbJson("/search/person", { query: personName, include_adult: "false", page: "1" }, 86400, params.signal);
    const people = Array.isArray(search.results) ? search.results : [];
    const first = people[0] as { id?: unknown; name?: unknown } | undefined;
    if (typeof first?.id === "number" && Number.isSafeInteger(first.id) && first.id > 0) {
      personId = first.id;
      if (typeof first.name === "string" && first.name.trim()) personName = first.name.trim();
    }
  }
  if (!personId) return { personId: null, personName, items: [] };

  const data = await tmdbJson(`/person/${personId}/combined_credits`, {}, 21600, params.signal);
  if (!personName) {
    const details = await tmdbJson(`/person/${personId}`, {}, 86400, params.signal).catch(() => ({} as Record<string, unknown>));
    if (typeof details.name === "string" && details.name.trim()) personName = details.name.trim();
  }

  const rawCrew = Array.isArray(data.crew) ? data.crew : [];
  const rawCast = Array.isArray(data.cast) ? data.cast : [];
  const entries: { item: CinemaPersonCredit; score: number }[] = [];

  const consider = (raw: unknown, creditRole: "director" | "actor" | "crew") => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const row = raw as Record<string, unknown>;
    const mediaType = row.media_type === "movie" || row.media_type === "tv" ? row.media_type : null;
    if (!mediaType) return;
    const parsed = parseListRow(mediaType, row);
    if (!parsed) return;
    const yearNum = parsed.year ? Number(parsed.year) : null;
    if (params.yearFrom !== undefined && (!yearNum || yearNum < params.yearFrom)) return;
    if (params.yearTo !== undefined && (!yearNum || yearNum > params.yearTo)) return;
    const pop = Math.log10(1 + parsed.vote_count);
    const ratingBonus = parsed.rating ? (parsed.rating - 5.5) * 0.8 : 0;
    const recencyBonus = yearNum ? Math.max(0, (yearNum - 1980) / 50) : 0;
    const roleBonus = creditRole === "director" ? 2.5 : creditRole === "actor" ? 1.2 : 0.4;
    entries.push({
      item: { ...parsed, creator: creditRole === "director" ? personName : parsed.creator, creator_id: creditRole === "director" ? personId : parsed.creator_id, credit_role: creditRole },
      score: pop * 2.2 + ratingBonus + recencyBonus + roleBonus,
    });
  };

  if (role === "director" || role === "any") {
    for (const raw of rawCrew) {
      const job = raw && typeof raw === "object" ? (raw as { job?: unknown }).job : null;
      if (job === "Director") consider(raw, "director");
      else if (role === "any" && (job === "Creator" || job === "Executive Producer")) consider(raw, "crew");
    }
  }
  if (role === "actor" || role === "any") {
    for (const raw of rawCast) consider(raw, "actor");
  }

  entries.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const items: CinemaPersonCredit[] = [];
  for (const { item } of entries) {
    const key = `${item.media_type}:${item.tmdb_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(item);
    if (items.length >= limit) break;
  }
  return { personId, personName, items };
}

export async function cinemaCatalogDiscover(params: {
  kind?: CinemaKindFilter;
  genre?: string;
  yearFrom?: number;
  yearTo?: number;
  language?: string;
  minRating?: number;
  maxRuntime?: number;
  deep?: boolean;
  limit?: number;
  signal?: AbortSignal;
}): Promise<TmdbTitle[]> {
  const kind: CinemaKindFilter = params.kind ?? "all";
  const limit = Math.max(1, Math.min(params.limit ?? 10, 10));
  const types: CinemaMediaType[] = kind === "all" ? ["movie", "tv"] : [kind];
  const batches = await Promise.all(types.map(async (mediaType) => {
    const genreIds = params.genre ? genreIdsForNames(mediaType, [params.genre]) : [];
    return discoverTmdbTitles(mediaType, {
      genreIds,
      deep: Boolean(params.deep),
      yearFrom: params.yearFrom,
      yearTo: params.yearTo,
      language: params.language,
      minRating: params.minRating,
      maxRuntime: params.maxRuntime,
      signal: params.signal,
    }).catch(() => [] as TmdbTitle[]);
  }));
  const merged: TmdbTitle[] = [];
  const maxLen = Math.max(0, ...batches.map((b) => b.length));
  const seen = new Set<string>();
  for (let i = 0; i < maxLen && merged.length < limit; i++) {
    for (const batch of batches) {
      const item = batch[i];
      if (!item) continue;
      const key = `${item.media_type}:${item.tmdb_id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
      if (merged.length >= limit) break;
    }
  }
  return merged;
}
