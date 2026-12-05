import { createHash, randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  buildFacetProfile, normalizeDiscoveryKey, scoreFacetAlignment, selectStratifiedSeeds, spreadAcrossCreators, takeValidPoolPage,
  type DiscoverySeed, type DiscoveryTier,
} from "./discovery/core";
import {
  discoverTmdbTitles, fetchTitleDetails, fetchTmdbNeighbors, genreIdsForNames, searchTmdbTitle, tmdbConfigured,
  type TmdbTitle,
} from "./cinema-catalog";
import { curateCinemaCandidates, type CinemaCurationConfig } from "./cinema-curation";
import {
  cinemaKey, formatCinemaReason, hasCinemaHardFilters, matchesCinemaHardFilters,
  rankLibraryUnwatched, readCinemaDiscoveryResult, readCinemaPooledCandidates, summarizeCinemaFallbackReply,
  type CinemaCirclePick, type CinemaDiscoveryRequest, type CinemaDiscoveryResult,
  type CinemaLibraryUnwatchedRow, type CinemaMediaType,
  type CinemaPooledCandidate, type CinemaRecommendation, type CinemaSeedRow, type CinemaTasteProfile,
} from "./cinema-profile";
import { bogotaDateInfo } from "./gate/context";
import { oracleWriteKey, type OracleReporter, type OracleUsage } from "./oracle";

export class CinemaDiscoveryError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

export type CinemaDiscoveryContext = {
  media_type: CinemaMediaType;
  tmdb_id: number;
  title: string;
};

type CinemaSeed = DiscoverySeed & {
  media_type: CinemaMediaType;
  tmdb_id: number;
};

type CandidateEntry = {
  item: TmdbTitle;
  seed?: CinemaSeed;
  circle?: CinemaCirclePick;
  votes: number;
  score: number;
  sharedFacet?: string;
};

function cacheKey(
  query: CinemaDiscoveryRequest,
  curator?: CinemaCurationConfig,
  anchor?: CinemaDiscoveryContext,
  excludeKeys?: readonly string[],
): string {
  const parts = [
    "cinema-v2", query.mode, query.kind, query.count,
    query.genre ? normalizeDiscoveryKey(query.genre) : "",
    query.reference ? normalizeDiscoveryKey(query.reference) : "",
    query.nuance ? normalizeDiscoveryKey(query.nuance) : "",
    query.yearFrom ?? "", query.yearTo ?? "", query.language ?? "",
    query.minRating ?? "", query.maxRuntime ?? "",
    anchor ? cinemaKey(anchor.media_type, anchor.tmdb_id) : "",
    excludeKeys?.length ? excludeKeys.slice(0, 15).join(",") : "",
    ...(curator ? ["curated", curator.model] : []),
  ];
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function targetMediaTypes(kind: CinemaDiscoveryRequest["kind"]): CinemaMediaType[] {
  return kind === "all" ? ["movie", "tv"] : [kind];
}

async function upsertCinemaCatalog(
  db: SupabaseClient,
  entries: readonly Record<string, unknown>[],
  signal?: AbortSignal,
): Promise<void> {
  const writeKey = oracleWriteKey();
  if (!writeKey || !entries.length) return;
  const query = db.rpc("cinema_upsert_catalog", { p_key: writeKey, p_entries: entries });
  await (signal ? query.abortSignal(signal) : query);
}

async function hydrateMissingSeeds(
  db: SupabaseClient,
  seeds: CinemaSeedRow[],
  signal?: AbortSignal,
): Promise<CinemaSeedRow[]> {
  const missing = seeds.filter((seed) => !seed.genres?.length).slice(0, 4);
  if (!missing.length) return seeds;
  const fetched = await Promise.all(
    missing.map((seed) => fetchTitleDetails(seed.media_type, seed.tmdb_id, signal).catch(() => null)),
  );
  const byKey = new Map<string, TmdbTitle>();
  const catalogEntries: Record<string, unknown>[] = [];
  for (const title of fetched) {
    if (!title) continue;
    byKey.set(cinemaKey(title.media_type, title.tmdb_id), title);
    catalogEntries.push({
      media_type: title.media_type,
      tmdb_id: title.tmdb_id,
      title: title.title,
      creator: title.creator,
      release_year: title.year,
      genres: title.genres,
      keywords: title.keywords,
      poster_path: title.poster_path,
      vote_average: title.rating,
      vote_count: title.vote_count,
    });
  }
  await upsertCinemaCatalog(db, catalogEntries, signal);
  return seeds.map((seed) => {
    const rich = byKey.get(cinemaKey(seed.media_type, seed.tmdb_id));
    if (!rich) return seed;
    return {
      ...seed,
      title: rich.title,
      creator: rich.creator,
      release_year: rich.year,
      genres: rich.genres,
      keywords: rich.keywords,
    };
  });
}

function toRecommendation(
  entry: CandidateEntry,
  query: CinemaDiscoveryRequest,
  seeded: boolean,
  customReason?: string,
  origin?: "quick" | "curated",
): CinemaPooledCandidate {
  const { item, seed, circle, sharedFacet } = entry;
  return {
    key: cinemaKey(item.media_type, item.tmdb_id),
    media_type: item.media_type,
    tmdb_id: item.tmdb_id,
    title: item.title,
    year: item.year,
    overview: item.overview,
    poster_path: item.poster_path,
    rating: item.rating,
    genres: item.genres,
    reason: customReason ?? formatCinemaReason({
      mode: query.mode,
      seedTitle: seed?.name,
      seedTier: seed?.tier,
      sharedFacet,
      rating: item.rating,
      seeded,
      circleUser: circle?.username,
      circleRating: circle?.rating,
      circleCount: circle?.friend_count,
    }),
    ...(origin ? { origin } : {}),
    creator: item.creator,
  };
}

async function retrieveCinemaShortlist(
  db: SupabaseClient,
  query: CinemaDiscoveryRequest,
  previous: CinemaDiscoveryResult | null,
  anchor?: CinemaDiscoveryContext,
  excludeKeys: readonly string[] = [],
  signal?: AbortSignal,
): Promise<{ entries: CandidateEntry[]; seeded: boolean; unknownReference?: boolean; relaxed?: string[] }> {
  const profileReq = db.rpc("cinema_recommendation_profile");
  const profileRes = await (signal ? profileReq.abortSignal(signal) : profileReq);
  if (profileRes.error) throw new Error(profileRes.error.code);
  const rawProfile = profileRes.data as CinemaTasteProfile;
  const enrichedSeeds = await hydrateMissingSeeds(db, rawProfile.seeds ?? [], signal);
  const allowedTypes = targetMediaTypes(query.kind);
  const rawCircle = allowedTypes.includes("movie") ? (rawProfile.circle_picks ?? []) : [];
  const hardFiltered = hasCinemaHardFilters(query);
  const currentYear = bogotaDateInfo().year;

  let anchorSeed: CinemaSeed | null = null;
  let anchorGenres: string[] = [];
  if (anchor) {
    anchorSeed = {
      id: cinemaKey(anchor.media_type, anchor.tmdb_id),
      name: anchor.title,
      tier: "recent",
      media_type: anchor.media_type,
      tmdb_id: anchor.tmdb_id,
    };
  } else if (query.reference) {
    const resolved = await searchTmdbTitle(query.reference, query.kind).catch(() => null);
    if (!resolved) return { entries: [], seeded: false, unknownReference: true };
    anchorSeed = {
      id: cinemaKey(resolved.media_type, resolved.tmdb_id),
      name: resolved.title,
      tier: "recent",
      media_type: resolved.media_type,
      tmdb_id: resolved.tmdb_id,
    };
    anchorGenres = resolved.genres;
  }
  if (anchorSeed && !anchorGenres.length) {
    const detail = await fetchTitleDetails(anchorSeed.media_type, anchorSeed.tmdb_id, signal).catch(() => null);
    if (detail?.genres.length) anchorGenres = detail.genres;
  }

  const seeded = Boolean(anchorSeed) || enrichedSeeds.length > 0 || rawCircle.length > 0;

  // Hydrate up to 4 uncached movies from followed Letterboxd feeds so they enter with posters & genres.
  const circleHydrated = new Map<number, TmdbTitle>();
  const missingCircle = rawCircle.filter((pick) => !pick.poster_path || !pick.genres?.length).slice(0, 4);
  if (missingCircle.length) {
    const details = await Promise.all(missingCircle.map((pick) => fetchTitleDetails("movie", pick.tmdb_id, signal).catch(() => null)));
    const catalogEntries: Record<string, unknown>[] = [];
    for (const detail of details) {
      if (!detail) continue;
      circleHydrated.set(detail.tmdb_id, detail);
      catalogEntries.push({
        media_type: detail.media_type,
        tmdb_id: detail.tmdb_id,
        title: detail.title,
        creator: detail.creator,
        release_year: detail.year,
        genres: detail.genres,
        keywords: detail.keywords,
        poster_path: detail.poster_path,
        vote_average: detail.rating,
        vote_count: detail.vote_count,
      });
    }
    await upsertCinemaCatalog(db, catalogEntries, signal);
  }

  const positiveGroups = enrichedSeeds.map((seed) => [...(seed.genres ?? []), ...(seed.keywords ?? [])]).filter((g) => g.length > 0);
  const negativeItems = (rawProfile.hides ?? []).map((hide) => ({
    creator: hide.creator ?? "",
    facets: [...(hide.genres ?? []), ...(hide.keywords ?? [])],
  }));
  const facets = buildFacetProfile(positiveGroups, negativeItems);

  const seedPool: CinemaSeed[] = enrichedSeeds
    .filter((seed) => allowedTypes.includes(seed.media_type))
    .map((seed) => ({
      id: cinemaKey(seed.media_type, seed.tmdb_id),
      name: seed.title,
      tier: (seed.tier ?? "core") as DiscoveryTier,
      media_type: seed.media_type,
      tmdb_id: seed.tmdb_id,
    }));

  const excludeTitles = new Set((previous?.items ?? []).map((item) => normalizeDiscoveryKey(item.title)));
  const { selected: profileSelected, reserve } = selectStratifiedSeeds(seedPool, anchorSeed ? 1 : 3, excludeTitles, (max) => max > 1 ? randomInt(max) : 0);
  const selected = anchorSeed
    ? [anchorSeed, ...(hardFiltered ? [] : profileSelected.filter((s) => s.id !== anchorSeed.id))]
    : (hardFiltered ? [] : profileSelected);
  const deep = query.mode === "deep";
  const fresh = query.mode === "fresh";
  const explicitGenreKey = query.genre ? normalizeDiscoveryKey(query.genre) : "";

  const buildDiscoverCalls = (activeQuery: CinemaDiscoveryRequest) => {
    const pages = hardFiltered ? [1, 2] : [previous ? randomInt(1, 4) : 1];
    return allowedTypes.flatMap((mediaType) => {
      const explicitIds = activeQuery.genre ? genreIdsForNames(mediaType, [activeQuery.genre]) : [];
      const anchorIds = !explicitIds.length && anchorGenres.length ? genreIdsForNames(mediaType, anchorGenres) : [];
      const genreIds = explicitIds.length
        ? explicitIds
        : anchorIds.length
          ? anchorIds
          : (fresh || hardFiltered ? [] : genreIdsForNames(mediaType, facets.topTags));
      return pages.map((page) => discoverTmdbTitles(mediaType, {
        genreIds,
        deep,
        page,
        yearFrom: activeQuery.yearFrom ?? (anchorIds.length && !deep ? Math.max(2005, currentYear - 18) : undefined),
        yearTo: activeQuery.yearTo,
        language: activeQuery.language,
        minRating: activeQuery.minRating,
        maxRuntime: activeQuery.maxRuntime,
        currentYear,
      }));
    });
  };

  const discoverCalls = buildDiscoverCalls(query);

  const neighborCalls = selected.map(async (seed) => ({
    seed,
    items: await fetchTmdbNeighbors(seed.media_type, seed.tmdb_id, deep),
  }));
  if (anchorSeed) {
    neighborCalls.push((async () => ({
      seed: anchorSeed,
      items: await fetchTmdbNeighbors(anchorSeed.media_type, anchorSeed.tmdb_id, !deep),
    }))());
  }

  const [neighborResults, discoverResults] = await Promise.all([
    Promise.allSettled(neighborCalls),
    Promise.allSettled(discoverCalls),
  ]);

  const byKey = new Map<string, { item: TmdbTitle; seed?: CinemaSeed; circle?: CinemaCirclePick; votes: number }>();
  const addCandidate = (item: TmdbTitle, seed?: CinemaSeed, circle?: CinemaCirclePick) => {
    if (!allowedTypes.includes(item.media_type)) return;
    const key = cinemaKey(item.media_type, item.tmdb_id);
    const existing = byKey.get(key);
    if (existing) {
      existing.votes++;
      if (!existing.seed && seed) existing.seed = seed;
      if (!existing.circle && circle) existing.circle = circle;
    } else {
      byKey.set(key, { item, seed, circle, votes: circle ? Math.max(1, Math.min(circle.friend_count ?? 1, 3)) : 1 });
    }
  };

  for (const pick of rawCircle) {
    const rich = circleHydrated.get(pick.tmdb_id);
    const item: TmdbTitle = rich ?? {
      media_type: "movie",
      tmdb_id: pick.tmdb_id,
      title: pick.title,
      year: pick.release_year ?? null,
      overview: null,
      poster_path: pick.poster_path ?? null,
      rating: typeof pick.vote_average === "number" ? pick.vote_average : null,
      vote_count: typeof pick.vote_count === "number" ? pick.vote_count : 0,
      genres: pick.genres ?? [],
      genre_ids: [],
      keywords: pick.keywords ?? [],
      creator: pick.creator ?? null,
      original_language: null,
    };
    if (!hardFiltered || matchesCinemaHardFilters(item, query)) {
      addCandidate(item, undefined, pick);
    }
  }

  for (const res of neighborResults) {
    if (res.status === "fulfilled") {
      for (const item of res.value.items) addCandidate(item, res.value.seed);
    }
  }
  for (const res of discoverResults) {
    if (res.status === "fulfilled") {
      for (const item of res.value) addCandidate(item);
    }
  }

  // If few neighbors returned (and no strict hard filters are active), pull from reserve seeds too.
  if (!hardFiltered && byKey.size < 16 && reserve.length) {
    const extraRes = await Promise.allSettled(
      reserve.slice(0, 2).map(async (seed) => ({ seed, items: await fetchTmdbNeighbors(seed.media_type, seed.tmdb_id, deep) })),
    );
    for (const res of extraRes) {
      if (res.status === "fulfilled") {
        for (const item of res.value.items) addCandidate(item, res.value.seed);
      }
    }
  }

  const threadExcluded = new Set(excludeKeys);
  const anchorKey = anchorSeed ? anchorSeed.id : null;

  const scoreCandidates = async (
    pool: { item: TmdbTitle; seed?: CinemaSeed; circle?: CinemaCirclePick; votes: number }[],
    activeQuery: CinemaDiscoveryRequest,
  ): Promise<CandidateEntry[]> => {
    const filtered = pool.filter(({ item }) => {
      const key = cinemaKey(item.media_type, item.tmdb_id);
      if (key === anchorKey || threadExcluded.has(key)) return false;
      // Reject ultra-low-vote TMDB /similar noise (e.g. 1-vote 10.0/10 entries or obscure catalog stubs).
      const itemYear = item.year ? Number(item.year) : 0;
      const minVotes = itemYear >= currentYear ? 8 : 25;
      if (item.vote_count > 0 && item.vote_count < minVotes) return false;
      if (!matchesCinemaHardFilters(item, activeQuery)) return false;
      if (explicitGenreKey) {
        const expectedIds = genreIdsForNames(item.media_type, [activeQuery.genre!]);
        const genreOk = item.genres.some((g) => normalizeDiscoveryKey(g).includes(explicitGenreKey))
          || expectedIds.some((gid) => item.genre_ids.includes(gid));
        if (!genreOk) return false;
      }
      return true;
    }).slice(0, 55);
    if (!filtered.length) return [];

    const checkRes = await db.rpc("cinema_check_candidates", {
      p_items: filtered.map(({ item }) => ({ media_type: item.media_type, tmdb_id: item.tmdb_id })),
    });
    if (checkRes.error) throw new Error(checkRes.error.code);
    const excluded = new Set(
      (checkRes.data as { key: string; excluded: boolean }[]).filter((row) => row.excluded).map((row) => row.key),
    );
    const previousKeys = new Set((previous?.items ?? []).map((item) => item.key));

    const results: CandidateEntry[] = [];
    for (const candidate of filtered) {
      const key = cinemaKey(candidate.item.media_type, candidate.item.tmdb_id);
      if (excluded.has(key)) continue;
      const alignment = scoreFacetAlignment(
        { creator: candidate.item.creator ?? candidate.item.title, facets: [...candidate.item.genres, ...candidate.item.keywords] },
        facets,
      );
      const ratingScore = candidate.item.rating ? (candidate.item.rating - 6.0) * 1.25 : 0;
      const popLog = Math.log10(1 + candidate.item.vote_count);
      const popTerm = deep ? (candidate.item.vote_count > 3000 ? -2.2 : 1.2 - popLog * 0.3) : popLog * 0.55;
      const freshBonus = fresh ? (alignment.bonus > 0 ? -0.8 : 1.4) : alignment.bonus * (hardFiltered ? 0.6 : 1);
      const circleBonus = candidate.circle
        ? (candidate.circle.rating && candidate.circle.rating >= 4.0 ? 2.6 : 1.4) + (candidate.circle.liked ? 0.8 : 0)
        : 0;
      const anchorBonus = anchorSeed && candidate.seed?.id === anchorSeed.id ? 4.2 : 0;
      const seedWeight = hardFiltered ? 1.0 : 2.0;
      const score = candidate.votes * (hardFiltered ? 1.8 : 3.2) + (candidate.seed ? seedWeight : 0) + anchorBonus + circleBonus + freshBonus - alignment.penalty
        + ratingScore + popTerm + (candidate.item.poster_path ? 0.5 : -1)
        - (previousKeys.has(key) ? 20 : 0) + Math.random() * 0.7;
      results.push({
        item: candidate.item,
        seed: candidate.seed,
        circle: candidate.circle,
        votes: candidate.votes,
        score,
        sharedFacet: activeQuery.genre ?? alignment.sharedFacet,
      });
    }
    return results;
  };

  let scored = await scoreCandidates([...byKey.values()], query);
  let relaxed: string[] | undefined;

  // Transparent 1-step relaxation ONLY if strict year filter produced 0 valid matches.
  if (!scored.length && query.yearFrom !== undefined) {
    const relaxedQuery: CinemaDiscoveryRequest = {
      ...query,
      yearFrom: Math.max(1900, query.yearFrom - 1),
    };
    const relaxedDiscover = await Promise.allSettled(buildDiscoverCalls(relaxedQuery));
    for (const res of relaxedDiscover) {
      if (res.status === "fulfilled") {
        for (const item of res.value) addCandidate(item);
      }
    }
    scored = await scoreCandidates([...byKey.values()], relaxedQuery);
    if (scored.length) relaxed = ["year"];
  }

  if (!scored.length) return { entries: [], seeded };

  scored.sort((a, b) => b.score - a.score);
  const diverse = spreadAcrossCreators(
    scored,
    (entry) => entry.item.genres[0] ? `${entry.item.media_type}:${normalizeDiscoveryKey(entry.item.genres[0])}:${entry.item.year ?? ""}` : entry.item.title,
  ).slice(0, 16);

  // Cache top shortlist metadata so feedback and future seeds have instant genres/posters.
  await upsertCinemaCatalog(
    db,
    diverse.map(({ item }) => ({
      media_type: item.media_type,
      tmdb_id: item.tmdb_id,
      title: item.title,
      creator: item.creator,
      release_year: item.year,
      genres: item.genres,
      keywords: item.keywords,
      poster_path: item.poster_path,
      vote_average: item.rating,
      vote_count: item.vote_count,
    })),
    signal,
  );

  return { entries: diverse, seeded, ...(relaxed ? { relaxed } : {}) };
}

export { rankLibraryUnwatched };

async function retrieveLibraryUnwatchedShortlist(
  db: SupabaseClient,
  query: CinemaDiscoveryRequest,
  previous: CinemaDiscoveryResult | null,
  excludeKeys: readonly string[] = [],
  signal?: AbortSignal,
): Promise<{ items: CinemaPooledCandidate[]; seeded: boolean }> {
  const libReq = db.rpc("cinema_library_unwatched", { p_kind: query.kind, p_limit: 80 });
  const profReq = db.rpc("cinema_recommendation_profile");
  const [libraryRes, profileRes] = await Promise.all([
    signal ? libReq.abortSignal(signal) : libReq,
    signal ? profReq.abortSignal(signal) : profReq,
  ]);
  if (libraryRes.error || !libraryRes.data || typeof libraryRes.data !== "object") {
    return { items: [], seeded: false };
  }
  const rawItems = Array.isArray((libraryRes.data as { items?: unknown }).items)
    ? (libraryRes.data as { items: CinemaLibraryUnwatchedRow[] }).items
    : [];
  if (!rawItems.length) {
    return { items: [], seeded: false };
  }
  const rawProfile: CinemaTasteProfile = !profileRes.error && profileRes.data
    ? (profileRes.data as CinemaTasteProfile)
    : { seeds: [], hides: [], watched_count: 0 };

  const previousKeys = new Set((previous?.items ?? []).map((item) => item.key));
  const ranked = rankLibraryUnwatched(rawItems, rawProfile, query, {
    previousKeys,
    excludeKeys: new Set(excludeKeys),
  });
  if (!ranked.length) return { items: [], seeded: (rawProfile.seeds?.length ?? 0) > 0 };

  // Opportunistically hydrate posters/ratings for up to 4 top unwatched titles when TMDB is configured.
  const missingPosters = tmdbConfigured()
    ? ranked.slice(0, Math.max(query.count, 5)).filter((item) => !item.poster_path).slice(0, 4)
    : [];
  if (missingPosters.length) {
    const details = await Promise.all(
      missingPosters.map((item) => fetchTitleDetails(item.media_type, item.tmdb_id, signal).catch(() => null)),
    );
    const byKey = new Map<string, TmdbTitle>();
    const catalogEntries: Record<string, unknown>[] = [];
    for (const detail of details) {
      if (!detail) continue;
      byKey.set(cinemaKey(detail.media_type, detail.tmdb_id), detail);
      catalogEntries.push({
        media_type: detail.media_type,
        tmdb_id: detail.tmdb_id,
        title: detail.title,
        creator: detail.creator,
        release_year: detail.year,
        genres: detail.genres,
        keywords: detail.keywords,
        poster_path: detail.poster_path,
        vote_average: detail.rating,
        vote_count: detail.vote_count,
      });
    }
    await upsertCinemaCatalog(db, catalogEntries, signal);
    return {
      seeded: (rawProfile.seeds?.length ?? 0) > 0,
      items: ranked.map((item) => {
        const rich = byKey.get(item.key);
        if (!rich) return item;
        return {
          ...item,
          poster_path: rich.poster_path ?? item.poster_path,
          overview: rich.overview ?? item.overview,
          rating: rich.rating ?? item.rating,
          genres: rich.genres.length ? rich.genres : item.genres,
          creator: rich.creator ?? item.creator,
        };
      }),
    };
  }

  return { items: ranked, seeded: (rawProfile.seeds?.length ?? 0) > 0 };
}

function stripToRecommendation(item: CinemaPooledCandidate): CinemaRecommendation {
  return {
    key: item.key,
    media_type: item.media_type,
    tmdb_id: item.tmdb_id,
    title: item.title,
    year: item.year,
    overview: item.overview,
    poster_path: item.poster_path,
    rating: item.rating,
    genres: item.genres,
    reason: item.reason,
    ...(item.origin ? { origin: item.origin } : {}),
    ...(item.in_library ? { in_library: true } : {}),
  };
}

export async function recommendCinema(
  db: SupabaseClient,
  query: CinemaDiscoveryRequest,
  options: {
    refresh?: boolean;
    curator?: CinemaCurationConfig;
    anchor?: CinemaDiscoveryContext;
    turnId?: string;
    excludeKeys?: readonly string[];
    composeReply?: (result: CinemaDiscoveryResult) => Promise<string | null>;
    rerank?: (
      nuance: string,
      candidates: { key: string; title: string; year: string | null; genres: string[]; overview: string | null }[],
    ) => Promise<{ key: string; reason?: string }[]>;
    onUsage?: (usage: OracleUsage) => void;
    report?: OracleReporter;
    poolRetried?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<CinemaDiscoveryResult> {
  if (options.signal?.aborted) throw new Error("aborted");
  if (query.mode !== "library" && !tmdbConfigured()) {
    throw new CinemaDiscoveryError("Configura TMDB_READ_ACCESS_TOKEN o TMDB_API_KEY en Vercel para activar The Cinema.", 503);
  }
  const effectiveCurator = query.mode === "library" ? undefined : options.curator;

  const saveTurn = async (res: CinemaDiscoveryResult) => {
    if (!options.turnId) return;
    const grounded = options.composeReply ? await options.composeReply(res).catch(() => null) : null;
    const reply = grounded || summarizeCinemaFallbackReply(query, res);
    const savedTurn = await db.rpc("cinema_save_chat_recommendation", {
      p_turn_id: options.turnId,
      p_result: { ...res, reply },
    });
    if (savedTurn.error) throw new Error(savedTurn.error.code);
  };

  const args = { p_key: cacheKey(query, effectiveCurator, options.anchor, options.excludeKeys), p_refresh: Boolean(options.refresh) };
  const startReq = effectiveCurator
    ? db.rpc("cinema_start_curated", { ...args, p_daily_limit: effectiveCurator.dailyLimit })
    : db.rpc("cinema_start_recommendation", args);
  const started = await (options.signal ? startReq.abortSignal(options.signal) : startReq);

  if (effectiveCurator && (started.error?.code === "PT428" || started.error?.code === "PGRST202")) {
    return recommendCinema(db, query, { ...options, curator: undefined });
  }
  if (started.error?.code === "42501") throw new CinemaDiscoveryError("Tu cuenta no tiene acceso a The Cinema.", 403);
  if (started.error?.code === "PT429") throw new CinemaDiscoveryError("Espera un momento para pedir otra recomendación.", 429);
  if (started.error?.code === "PGRST202") throw new CinemaDiscoveryError("El recomendador de The Cinema requiere aplicar el SQL en Supabase.", 503);
  if (started.error) throw new Error(started.error.code);

  // Instant zero-token shuffle from non-stale paginated pool.
  const poolRun = typeof started.data?.pool_run === "string" ? started.data.pool_run : null;
  const rawPool = poolRun ? readCinemaPooledCandidates(started.data?.pool) : [];
  if (poolRun && rawPool.length) {
    const checkRes = await db.rpc("cinema_check_candidates", {
      p_items: rawPool.map(({ media_type, tmdb_id }) => ({ media_type, tmdb_id })),
    });
    if (checkRes.error) throw new Error(checkRes.error.code);
    const validIds = new Set(
      (checkRes.data as { key: string; excluded: boolean }[]).filter((row) => !row.excluded).map((row) => row.key),
    );
    const keyedPool = rawPool.map((item) => ({ ...item, id: item.key }));
    const { page, remaining } = takeValidPoolPage(keyedPool, validIds, query.count, (item) => item.key);
    if (page.length >= Math.min(query.count, 3)) {
      const engine = options.curator ? "curated" as const : "quick" as const;
      const result: CinemaDiscoveryResult = {
        status: "ok",
        items: page.map(stripToRecommendation),
        engine,
        ...(remaining.length > 0 ? { hasPool: true } : {}),
      };
      await db.rpc("cinema_advance_pool", {
        p_run: poolRun,
        p_result: result,
        p_pool: remaining.map(stripToRecommendation),
      });
      await saveTurn(result);
      return result;
    }
    await db.rpc("cinema_advance_pool", { p_run: poolRun, p_result: null, p_pool: [] });
    if (!options.poolRetried) {
      return recommendCinema(db, query, { ...options, poolRetried: true });
    }
  }

  const run = typeof started.data?.id === "string" ? started.data.id : null;
  const cached = readCinemaDiscoveryResult(started.data?.cached);
  if (cached && !run) {
    await saveTurn(cached);
    return cached;
  }
  if (!run) throw new Error("Invalid cinema discovery reservation");

  try {
    const previous = options.refresh ? readCinemaDiscoveryResult(started.data?.previous) : null;
    if (query.mode === "library") {
      const { items: libraryItems, seeded } = await retrieveLibraryUnwatchedShortlist(
        db, query, previous, options.excludeKeys ?? [], options.signal,
      );
      if (!libraryItems.length) {
        const emptyResult: CinemaDiscoveryResult = { status: "no_matches", items: [], engine: "quick", seeded };
        await db.rpc("cinema_finish_recommendation", { p_run: run, p_result: emptyResult });
        await saveTurn(emptyResult);
        return emptyResult;
      }
      const active = libraryItems.slice(0, query.count);
      const pool = libraryItems.slice(query.count, query.count + 10);
      const result: CinemaDiscoveryResult = {
        status: "ok",
        items: active.map(stripToRecommendation),
        engine: "quick",
        seeded,
        ...(pool.length > 0 ? { hasPool: true } : {}),
      };
      const saved = await db.rpc("cinema_finish_recommendation", { p_run: run, p_result: result });
      if (saved.error) throw new Error(saved.error.code);
      if (pool.length) {
        await db.rpc("cinema_save_pool", { p_run: run, p_pool: pool.map(stripToRecommendation) });
      }
      await saveTurn(result);
      return result;
    }

    const { entries, seeded, unknownReference, relaxed } = await retrieveCinemaShortlist(
      db, query, previous, options.anchor, options.excludeKeys ?? [], options.signal,
    );
    if (unknownReference) {
      const unknownResult: CinemaDiscoveryResult = { status: "unknown_reference", items: [], engine: "quick", seeded: false };
      await db.rpc("cinema_finish_recommendation", { p_run: run, p_result: unknownResult });
      await saveTurn(unknownResult);
      return unknownResult;
    }
    if (!entries.length) {
      const emptyResult: CinemaDiscoveryResult = { status: "no_matches", items: [], engine: "quick", seeded };
      await db.rpc("cinema_finish_recommendation", { p_run: run, p_result: emptyResult });
      await saveTurn(emptyResult);
      return emptyResult;
    }

    let ordered: CinemaPooledCandidate[] = [];
    let engine: "quick" | "curated" = "quick";
    let approximate = false;

    if (options.curator && options.onUsage) {
      const curationInputs = entries.map(({ item }) => ({
        id: cinemaKey(item.media_type, item.tmdb_id),
        creator: item.creator ?? (item.media_type === "movie" ? "Película" : "Serie"),
        title: item.title,
        subtitle: item.year,
        facets: [...item.genres, ...item.keywords],
        known: false,
      }));
      const selections = await curateCinemaCandidates(options.curator, query, curationInputs, options.onUsage, options.report).catch(() => []);
      if (selections.length) {
        const byId = new Map(entries.map((entry) => [cinemaKey(entry.item.media_type, entry.item.tmdb_id), entry]));
        const used = new Set<string>();
        for (const selection of selections) {
          const entry = byId.get(selection.id);
          if (!entry || used.has(selection.id)) continue;
          used.add(selection.id);
          ordered.push(toRecommendation(entry, query, seeded, selection.reason, "curated"));
        }
        if (ordered.length < query.count) {
          for (const entry of entries) {
            const key = cinemaKey(entry.item.media_type, entry.item.tmdb_id);
            if (used.has(key)) continue;
            used.add(key);
            ordered.push(toRecommendation(entry, query, seeded, undefined, "quick"));
            if (ordered.length >= query.count) break;
          }
        }
        if (ordered.length) engine = "curated";
      }
    } else if (query.nuance && options.rerank) {
      const picks = await options.rerank(
        query.nuance,
        entries.slice(0, 14).map(({ item }) => ({
          key: cinemaKey(item.media_type, item.tmdb_id),
          title: item.title,
          year: item.year,
          genres: item.genres,
          overview: item.overview,
        })),
      ).catch(() => []);
      if (picks.length) {
        const byKey = new Map(entries.map((entry) => [cinemaKey(entry.item.media_type, entry.item.tmdb_id), entry]));
        const used = new Set<string>();
        for (const pick of picks) {
          const entry = byKey.get(pick.key);
          if (!entry || used.has(pick.key)) continue;
          used.add(pick.key);
          ordered.push(toRecommendation(entry, query, seeded, pick.reason, "quick"));
        }
        if (ordered.length < query.count) {
          for (const entry of entries) {
            const key = cinemaKey(entry.item.media_type, entry.item.tmdb_id);
            if (used.has(key)) continue;
            used.add(key);
            ordered.push(toRecommendation(entry, query, seeded, undefined, "quick"));
            if (ordered.length >= query.count) break;
          }
        }
      } else {
        approximate = true;
      }
    }

    if (!ordered.length) {
      ordered = entries.map((entry) => toRecommendation(entry, query, seeded, undefined, "quick"));
    }

    const active = ordered.slice(0, query.count);
    const pool = ordered.slice(query.count, query.count + 10);
    const result: CinemaDiscoveryResult = {
      status: active.length ? "ok" : "no_matches",
      items: active.map(stripToRecommendation),
      engine,
      seeded,
      ...(pool.length > 0 ? { hasPool: true } : {}),
      ...(approximate ? { approximate: true } : {}),
      ...(relaxed?.length ? { relaxed } : {}),
    };

    const saved = await db.rpc("cinema_finish_recommendation", { p_run: run, p_result: result });
    if (saved.error) throw new Error(saved.error.code);
    if (pool.length) {
      await db.rpc("cinema_save_pool", { p_run: run, p_pool: pool.map(stripToRecommendation) });
    }
    await saveTurn(result);
    return result;
  } catch (error) {
    await db.rpc("cinema_finish_recommendation", { p_run: run, p_result: null });
    throw error;
  }
}
