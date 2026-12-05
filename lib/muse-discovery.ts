import { createHash, randomInt } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  appleMusicMatch, artistRadio, catalogKey, favoriteArtist, findCatalogArtist, recordingMetadata, tagRadio,
  type CatalogRecording, type CatalogSeed, type CatalogSuggestion,
} from "./muse-catalog";
import {
  buildFacetProfile, normalizeDiscoveryKey, scoreFacetAlignment, selectStratifiedSeeds, spreadAcrossCreators, takeValidPoolPage,
  type FacetProfile,
} from "./discovery/core";
import {
  formatPersonalReason, readPooledCandidates,
  type PooledCandidate, type ResolvedSeed, type TasteProfile,
} from "./muse-profile";
import { readDiscoveryResult, type DiscoveryRequest, type DiscoveryResult } from "./muse-recommendations";
import { curateCandidates, type CurationConfig } from "./muse-curation";
import type { OracleReporter, OracleUsage } from "./oracle";

const WORKOUT_CATALOG_TAGS = [
  ["workout", "high energy"],
  ["drum and bass", "drum & bass", "dubstep", "hardstyle", "hard techno", "hardcore punk", "phonk", "bass house", "thrash metal", "trap metal"],
] as const;
const WORKOUT_TAG_KEYS = new Set(WORKOUT_CATALOG_TAGS.flat().map(catalogKey));
const DISCOVERY_TAGS = ["alternative rock", "ambient", "electronic", "folk", "funk", "hip hop", "indie pop", "jazz", "metal", "soul", "trip hop"];
const CANDIDATE_BATCH = 48;

type Pick = { track: CatalogRecording; source: CatalogSuggestion; known: boolean; score: number; activityTag?: string; affinityTag?: string };
export type DiscoveryContext = { id: string; artist: string };
export type Rerank = (nuance: string, candidates: CatalogRecording[]) => Promise<string[]>;

export class DiscoveryError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

const ok = (items: DiscoveryResult["items"]): DiscoveryResult => ({ status: items.length ? "ok" : "no_matches", items });
const empty = (status: DiscoveryResult["status"]): DiscoveryResult => ({ status, items: [] });

function openMix(query: DiscoveryRequest, anchor?: DiscoveryContext) {
  return query.mode === "mix" && !anchor && !query.artist && !query.genre && !query.activity && !query.nuance;
}

function sampleTags() {
  const choices = [...DISCOVERY_TAGS];
  return Array.from({ length: 3 }, () => choices.splice(randomInt(choices.length), 1)[0]);
}

function discoveryKey(query: DiscoveryRequest, anchor?: DiscoveryContext, curator?: CurationConfig) {
  const settings = [query.mode, query.count, query.artist, query.genre, query.nuance, anchor?.id, ...(query.activity ? [query.activity] : [])]
    .map((part) => typeof part === "string" ? part.toLowerCase() : part ?? null);
  if (curator) settings.push("curated-v3", curator.model);
  if (openMix(query, anchor)) settings.push("profile-v2");
  if (query.activity === "workout") settings.push("workout-feedback");
  return createHash("sha256").update(JSON.stringify(settings)).digest("hex");
}

function pickSeed(mapped: CatalogRecording | undefined, label?: string): CatalogSeed | undefined {
  return mapped?.artists.find((artist) => label && catalogKey(artist.name) === catalogKey(label)) ?? mapped?.artists[0];
}

async function resolveStrongSignalArtists(profile: TasteProfile): Promise<string[]> {
  const urls = [...new Set([
    ...(profile.favorites ?? (profile.favorite ? [profile.favorite] : [])),
    ...(profile.downloads ?? []),
  ])].slice(0, 4);
  if (!urls.length) return [];
  const names = await Promise.all(urls.map((url) => favoriteArtist(url).catch(() => null)));
  return [...new Set(names.filter((name): name is string => Boolean(name)))];
}

async function getSeeds(
  db: SupabaseClient,
  run: string,
  profile: TasteProfile,
  query: DiscoveryRequest,
  anchor?: DiscoveryContext,
  excludeArtistKeys: ReadonlySet<string> = new Set(),
): Promise<{ artists: ResolvedSeed[]; reserveArtists: ResolvedSeed[]; facets: FacetProfile; seedMeta: Map<string, ResolvedSeed> }> {
  const direct = Boolean(query.artist || anchor);
  const hides = profile.hides ?? [];

  if (direct) {
    const label = anchor?.artist ?? query.artist!;
    const directSeed = !anchor ? profile.seeds.find((item) => item.artist_mbid && catalogKey(item.artist) === catalogKey(label)) : undefined;
    const seeds: ResolvedSeed[] = [];
    if (directSeed?.artist_mbid) {
      seeds.push({ id: directSeed.artist_mbid, name: directSeed.artist, tier: directSeed.tier, plays: directSeed.plays });
    } else {
      const ids = anchor ? [anchor.id] : profile.seeds.filter((item) => catalogKey(item.artist) === catalogKey(label))
        .flatMap(({ recording }) => recording ? [recording] : []);
      const mapped = await recordingMetadata(ids, "artist").catch(() => new Map<string, CatalogRecording>());
      for (const id of ids) {
        const found = pickSeed(mapped.get(id), label);
        if (found && !seeds.some(({ id: sid }) => sid === found.id)) seeds.push(found);
      }
      if (!seeds.length) {
        const { data } = await db.rpc("muse_reserve_artist_lookup", { p_run: run });
        if (!data) throw new DiscoveryError("El catálogo está ocupado. Inténtalo de nuevo en unos segundos.", 429);
        const found = await findCatalogArtist(label);
        if (found) seeds.push(found);
      }
    }
    const seedMeta = new Map(seeds.map((seed) => [seed.id, seed]));
    const facets = buildFacetProfile([], []);
    return { artists: seeds.slice(0, 1), reserveArtists: [], facets, seedMeta };
  }

  // Only fetch recording metadata for likes, hides, and seeds not yet enriched in muse_artist_catalog.
  const recordingIds = [...new Set([
    ...profile.likes,
    ...hides,
    ...profile.seeds.filter((item) => !item.artist_mbid && item.recording).map((item) => item.recording!),
  ])].slice(0, 40);

  const [mapped, strongArtists] = await Promise.all([
    recordingMetadata(recordingIds, "artist tag").catch(() => new Map<string, CatalogRecording>()),
    resolveStrongSignalArtists(profile),
  ]);

  const pool: ResolvedSeed[] = [];
  const add = (seed?: ResolvedSeed | null) => {
    if (seed && !pool.some(({ id }) => id === seed.id)) pool.push(seed);
  };

  for (const likeId of profile.likes.slice(0, 2)) {
    const found = pickSeed(mapped.get(likeId));
    if (found) add({ ...found, tier: "recent" });
  }

  // Strong signals (favorites + completed downloads) get promoted to recent priority if resolved.
  for (const strongName of strongArtists) {
    const match = profile.seeds.find((item) => catalogKey(item.artist) === catalogKey(strongName));
    if (match?.artist_mbid) {
      add({ id: match.artist_mbid, name: match.artist, tier: "recent", plays: match.plays });
    } else if (match?.recording) {
      const found = pickSeed(mapped.get(match.recording), strongName);
      if (found) add({ ...found, tier: "recent", plays: match.plays });
    }
  }

  for (const item of profile.seeds) {
    if (item.artist_mbid) {
      add({ id: item.artist_mbid, name: item.artist, tier: item.tier ?? "core", plays: item.plays });
    } else if (item.recording) {
      const found = pickSeed(mapped.get(item.recording), item.artist);
      if (found) add({ ...found, tier: item.tier ?? "core", plays: item.plays });
    }
  }

  if (!pool.length || (strongArtists[0] && !pool.some(({ name }) => catalogKey(name) === catalogKey(strongArtists[0])))) {
    const label = strongArtists[0] ?? profile.seeds[0]?.artist;
    if (label) {
      const { data } = await db.rpc("muse_reserve_artist_lookup", { p_run: run });
      if (data) {
        const title = profile.seeds.find((item) => catalogKey(item.artist) === catalogKey(label))?.title;
        const found = await findCatalogArtist(label, title ?? undefined).catch(() => null);
        if (found && !pool.some(({ id }) => id === found.id)) pool.unshift({ ...found, tier: "recent" });
      } else if (!pool.length && !query.genre && !query.activity && !openMix(query, anchor)) {
        throw new DiscoveryError("El catálogo está ocupado. Inténtalo de nuevo en unos segundos.", 429);
      }
    }
  }

  const positiveTagGroups: string[][] = [
    ...profile.seeds.flatMap((seed) => seed.tags?.length ? [seed.tags] : []),
    ...profile.likes.flatMap((id) => {
      const track = mapped.get(id);
      return track?.tags.length ? [track.tags] : [];
    }),
    ...profile.seeds.flatMap((seed) => {
      const track = seed.recording ? mapped.get(seed.recording) : undefined;
      return !seed.tags?.length && track?.tags.length ? [track.tags] : [];
    }),
  ];
  const hiddenTracks = hides.flatMap((id) => {
    const track = mapped.get(id);
    return track ? [{ creator: track.artist, creators: track.artists.map(({ name }) => name), facets: track.tags }] : [];
  });
  const facets = buildFacetProfile(positiveTagGroups, hiddenTracks);
  const { selected, reserve } = selectStratifiedSeeds(pool, 4, excludeArtistKeys, (max) => max > 1 ? randomInt(max) : 0);
  const seedMeta = new Map(pool.map((seed) => [seed.id, seed]));
  return { artists: selected, reserveArtists: reserve, facets, seedMeta };
}

function interleave(groups: CatalogSuggestion[][]) {
  const first = new Map<string, { source: CatalogSuggestion; votes: number }>();
  const rounds = Math.max(0, ...groups.map((group) => group.length));
  for (let i = 0; i < rounds; i++) {
    for (const group of groups) {
      const source = group[i];
      if (!source) continue;
      const seen = first.get(source.id);
      if (seen) {
        seen.votes++;
        seen.source = {
          ...seen.source, seed: seen.source.seed ?? source.seed,
          tagged: seen.source.tagged || source.tagged, activity: seen.source.activity || source.activity,
        };
      } else first.set(source.id, { source, votes: 1 });
    }
  }
  return first;
}

function spreadAcrossArtists(items: Pick[]) {
  return spreadAcrossCreators(items, (item) => item.track.artists[0]?.id ?? catalogKey(item.track.artist));
}

function reason(pick: Pick, query: DiscoveryRequest, seedMeta: Map<string, ResolvedSeed>) {
  const seed = pick.source.seed ? seedMeta.get(pick.source.seed.id) ?? pick.source.seed : undefined;
  const sameArtistAsSeed = Boolean(seed && pick.track.artists.some(({ id }) => id === seed.id));
  return formatPersonalReason({
    mode: query.mode,
    genre: query.genre,
    activity: query.activity,
    seed,
    sameArtistAsSeed,
    known: pick.known,
    activityTag: pick.activityTag,
    sharedTag: pick.affinityTag,
    popularity: pick.source.popularity,
  });
}

async function checkQuickBatch(db: SupabaseClient, candidates: ReturnType<typeof interleave>, ids: string[],
  profile: TasteProfile, facets: FacetProfile, query: DiscoveryRequest, anchor?: DiscoveryContext): Promise<Pick[]> {
  if (!ids.length) return [];
  const direct = Boolean(anchor || query.artist);
  const workout = query.activity === "workout";
  const deep = query.mode === "deep";
  const tracks = [...(await recordingMetadata(ids)).values()].filter(({ id }) => id !== anchor?.id);
  if (!tracks.length) return [];
  const [checks, workoutFeedback] = await Promise.all([
    db.rpc("muse_check_candidates", { p_tracks: tracks.map(({ id, artist, title }) => ({ id, artist, title })) }),
    scopedFeedback(db, query, tracks),
  ]);
  if (checks.error) throw new Error(checks.error.code);
  const seen = new Map((checks.data as { id: string; excluded: boolean; known_artist: boolean }[]).map((row) => [row.id, row]));
  const genre = query.genre ? catalogKey(query.genre) : null;
  return tracks.flatMap((track, index): Pick[] => {
    const candidate = candidates.get(track.id)!;
    const { source, votes } = candidate;
    const history = seen.get(track.id);
    const activityTag = workout ? track.recordingTags.find((tag) => WORKOUT_TAG_KEYS.has(catalogKey(tag))) : undefined;
    const known = history?.known_artist === true || profile.seeds.some((item) =>
      track.artists.some(({ name }) => catalogKey(name) === catalogKey(item.artist)));
    if (!history || history.excluded || workoutFeedback[track.id] === "hide" || (query.mode === "artists" && known) || (direct && !source.seed) ||
        (workout && !activityTag && !source.activity) ||
        (genre && !source.tagged && !track.tags.some((tag) => catalogKey(tag) === genre))) return [];
    const popularity = Math.log10(1 + source.popularity);
    const roughEdition = /\b(live|demo|karaoke|tribute|bootleg)\b/i.test(track.title) ? 3 : 0;
    const alignment = scoreFacetAlignment(
      { creator: track.artist, creators: track.artists.map(({ name }) => name), facets: track.tags },
      facets,
    );
    const score = 4 * votes + (source.seed ? 2 : 0) + (source.tagged ? 2 : 0) + (known ? 0 : 1)
      + alignment.bonus - alignment.penalty
      + (activityTag ? 2 : 0) - (workoutFeedback[track.id] === "more" ? 30 : 0)
      + (deep ? -popularity : .65 * popularity) + (track.artwork ? .4 : 0)
      - roughEdition - index / 40 + (openMix(query, anchor) ? Math.random() * 1.4 : 0);
    return [{ track, source, known, score, activityTag, affinityTag: alignment.sharedFacet }];
  });
}

type RetrievedShortlist = {
  status: "ok" | "no_profile" | "unknown_artist";
  picks: Pick[];
  seedMeta: Map<string, ResolvedSeed>;
};

async function retrieveProfileShortlist(
  db: SupabaseClient,
  run: string,
  query: DiscoveryRequest,
  previous: DiscoveryResult | null,
  anchor: DiscoveryContext | undefined,
  curatorMode: boolean,
): Promise<RetrievedShortlist> {
  const profileResult = curatorMode
    ? await db.rpc("muse_curator_profile", { p_workout: query.activity === "workout" })
    : await db.rpc("muse_recommendation_profile");
  if (profileResult.error) throw new Error(profileResult.error.code);
  const profile = profileResult.data as TasteProfile;
  const direct = Boolean(anchor || query.artist);
  const workout = query.activity === "workout";
  const explore = openMix(query, anchor);
  if (!explore && !direct && !query.genre && !workout && !profile.seeds.length && !profile.likes.length && !profile.favorite && !profile.downloads?.length) {
    return { status: "no_profile", picks: [], seedMeta: new Map() };
  }

  const excludeArtists = new Set((previous?.items ?? []).map(({ artist }) => catalogKey(artist)));
  const { artists, reserveArtists, facets, seedMeta } = await getSeeds(db, run, profile, query, anchor, excludeArtists);
  if (direct && !artists.length) return { status: "unknown_artist", picks: [], seedMeta };
  const deep = query.mode === "deep";
  const sources = await Promise.allSettled([
    ...artists.map((seed) => artistRadio(seed, deep)),
    ...(query.genre ? [tagRadio([query.genre], deep)] : []),
    ...(workout ? WORKOUT_CATALOG_TAGS.map((group) => tagRadio(group, deep, true)) : []),
  ]);
  if (!explore && sources.length && sources.every((result) => result.status === "rejected")) {
    throw new Error("ListenBrainz radio unavailable");
  }
  const candidates = interleave(sources.flatMap((result) => result.status === "fulfilled" ? [result.value] : []));
  const ids = [...candidates.keys()];
  const picks = await checkQuickBatch(db, candidates, ids.slice(0, CANDIDATE_BATCH), profile, facets, query, anchor);
  const old = new Set(previous?.items.map(({ id }) => id));
  const previousPick = ({ track }: Pick) => old.has(track.id);
  const freshCount = new Set(picks.filter((pick) => !previousPick(pick))
    .map(({ track }) => `${catalogKey(track.artist)}:${catalogKey(track.title)}`)).size;

  const targetFresh = Math.max(query.count * 3, 12);
  if (freshCount < targetFresh) {
    const hasProfileSignals = artists.length > 0 || reserveArtists.length > 0 || facets.topTags.length > 0;
    const expansionRadios: Promise<CatalogSuggestion[]>[] = [
      ...(!direct ? reserveArtists.slice(0, 2).map((seed) => artistRadio(seed, deep)) : []),
      ...(explore && facets.topTags.length ? [tagRadio(facets.topTags.slice(0, 3), false)] : []),
      ...(explore && !hasProfileSignals ? [tagRadio(sampleTags(), false)] : []),
    ];
    const [more, radios] = await Promise.all([
      checkQuickBatch(db, candidates, ids.slice(CANDIDATE_BATCH, CANDIDATE_BATCH * 2), profile, facets, query, anchor),
      expansionRadios.length ? Promise.allSettled(expansionRadios) : Promise.resolve([]),
    ]);
    const extra = interleave(radios.flatMap((result) => result.status === "fulfilled" ? [result.value] : []));
    const checked = new Set(ids.slice(0, CANDIDATE_BATCH * 2));
    const remaining = [...extra.keys()].filter((id) => !checked.has(id)).slice(0, CANDIDATE_BATCH);
    picks.push(...more, ...await checkQuickBatch(db, extra, remaining, profile, facets, query, anchor));
    if (!picks.length && radios.length && radios.every((result) => result.status === "rejected")) {
      throw new Error("ListenBrainz radio unavailable");
    }
  }

  const uniqueTitles = new Set<string>();
  const unique = picks.sort((a, b) => Number(previousPick(a)) - Number(previousPick(b)) || b.score - a.score).filter(({ track }) => {
    const key = `${catalogKey(track.artist)}:${catalogKey(track.title)}`;
    if (uniqueTitles.has(key)) return false;
    uniqueTitles.add(key);
    return true;
  });
  const shortlist = [
    ...spreadAcrossArtists(unique.filter((pick) => !previousPick(pick))),
    ...spreadAcrossArtists(unique.filter(previousPick)),
  ].slice(0, 16);

  return { status: "ok", picks: shortlist, seedMeta };
}

function toPooledCandidate(
  pick: Pick,
  query: DiscoveryRequest,
  seedMeta: Map<string, ResolvedSeed>,
  customReason?: string,
  origin?: "quick" | "curated",
): PooledCandidate {
  const { id, title, artist, album, artwork, duration } = pick.track;
  return {
    id,
    title,
    artist,
    album,
    artwork,
    duration,
    reason: customReason ?? reason(pick, query, seedMeta),
    ...(origin ? { origin } : {}),
    known: pick.known,
  };
}

async function hydrateItems(entries: readonly PooledCandidate[]): Promise<DiscoveryResult["items"]> {
  return Promise.all(entries.map(async (entry) => {
    const match = await appleMusicMatch({
      id: entry.id,
      title: entry.title,
      artist: entry.artist,
      artists: [],
      album: entry.album,
      artwork: entry.artwork,
      duration: entry.duration,
      recordingTags: [],
      tags: [],
    }).catch(() => null);
    return {
      id: entry.id,
      title: entry.title,
      artist: entry.artist,
      album: entry.album,
      artwork: entry.artwork ?? match?.artwork ?? null,
      reason: entry.reason,
      appleUrl: match?.url ?? null,
      ...(match?.previewUrl ? { previewUrl: match.previewUrl } : {}),
      ...(entry.origin ? { origin: entry.origin } : {}),
    };
  }));
}

async function generateQuick(
  db: SupabaseClient,
  run: string,
  query: DiscoveryRequest,
  previous: DiscoveryResult | null,
  anchor?: DiscoveryContext,
  rerank?: Rerank,
): Promise<{ result: DiscoveryResult; pool: PooledCandidate[] }> {
  const retrieved = await retrieveProfileShortlist(db, run, query, previous, anchor, false);
  if (retrieved.status !== "ok") return { result: empty(retrieved.status), pool: [] };

  let shortlist = retrieved.picks;
  let approximate = Boolean(query.nuance);
  // Keep the catalogue ranking if no shortlist item supports the requested nuance.
  if (query.nuance && rerank) {
    const withTags = shortlist.slice(0, 10).filter(({ track }) => track.tags.length);
    if (withTags.length) {
      const order = await rerank(query.nuance, withTags.map(({ track }) => track)).catch(() => []);
      const byId = new Map(withTags.map((item) => [item.track.id, item]));
      const refined = order.flatMap((id) => byId.get(id) ?? []);
      if (refined.length) {
        shortlist = refined;
        approximate = false;
      }
    }
  }

  const ordered = shortlist.map((pick) => toPooledCandidate(pick, query, retrieved.seedMeta));
  const active = ordered.slice(0, query.count);
  const pool = ordered.slice(query.count, query.count + 10);
  const result = ok(await hydrateItems(active));
  return {
    result: {
      ...result,
      approximate: approximate && result.items.length > 0,
      newArtists: new Set(active.filter(({ known }) => !known).map(({ artist }) => catalogKey(artist))).size,
    },
    pool,
  };
}

async function scopedFeedback(db: SupabaseClient, query: DiscoveryRequest, tracks: CatalogRecording[]) {
  if (query.activity !== "workout") return {};
  const result = await db.rpc("muse_workout_feedback", { p_recordings: tracks.map(({ id }) => id) });
  if (result.error?.code === "PGRST202") return {};
  if (result.error) throw new Error(result.error.code);
  return result.data as Record<string, string>;
}

// Retrieve-First, Rerank-Only: build a profile-grounded shortlist locally, then let Gemini curate it.
async function generateCurated(
  db: SupabaseClient,
  run: string,
  config: CurationConfig,
  query: DiscoveryRequest,
  previous: DiscoveryResult | null,
  anchor: DiscoveryContext | undefined,
  onUsage: (usage: OracleUsage) => void,
  report?: OracleReporter,
): Promise<{ result: DiscoveryResult; pool: PooledCandidate[] } | null> {
  const retrieved = await retrieveProfileShortlist(db, run, query, previous, anchor, true);
  if (retrieved.status !== "ok" || !retrieved.picks.length) return null;

  const candidates = retrieved.picks.map(({ track, known }) => ({
    id: track.id,
    creator: track.artist,
    title: track.title,
    subtitle: track.album,
    facets: track.tags,
    known,
  }));
  const selections = await curateCandidates(config, query, candidates, onUsage, report);
  if (!selections.length) return null;

  const byId = new Map(retrieved.picks.map((pick) => [pick.track.id, pick]));
  const curatedEntries: PooledCandidate[] = [];
  const usedIds = new Set<string>();
  for (const selection of selections) {
    const pick = byId.get(selection.id);
    if (!pick || usedIds.has(pick.track.id)) continue;
    usedIds.add(pick.track.id);
    curatedEntries.push(toPooledCandidate(pick, query, retrieved.seedMeta, selection.reason, "curated"));
  }
  if (!curatedEntries.length) return null;

  // Pad with deterministic picks only if Gemini returned fewer items than a full page.
  if (curatedEntries.length < query.count) {
    for (const pick of retrieved.picks) {
      if (usedIds.has(pick.track.id)) continue;
      usedIds.add(pick.track.id);
      curatedEntries.push(toPooledCandidate(pick, query, retrieved.seedMeta, undefined, "quick"));
      if (curatedEntries.length >= query.count) break;
    }
  }

  const active = curatedEntries.slice(0, query.count);
  const pool = curatedEntries.slice(query.count, query.count + 10);
  const hydrated = await hydrateItems(active);
  return {
    result: {
      ...ok(hydrated),
      newArtists: new Set(active.filter(({ known }) => !known).map(({ artist }) => catalogKey(artist))).size,
    },
    pool,
  };
}

export async function recommend(db: SupabaseClient, query: DiscoveryRequest, options: {
  refresh?: boolean;
  anchor?: DiscoveryContext;
  rerank?: Rerank;
  turnId?: string;
  composeReply?: (result: DiscoveryResult) => Promise<string | null>;
  curator?: CurationConfig;
  onUsage?: (usage: OracleUsage) => void;
  report?: OracleReporter;
  verifyCache?: boolean;
  poolRetried?: boolean;
  signal?: AbortSignal;
} = {}): Promise<DiscoveryResult> {
  if (options.signal?.aborted) throw new Error("aborted");
  const args = { p_key: discoveryKey(query, options.anchor, options.curator), p_refresh: Boolean(options.refresh) };
  const startReq = options.curator
    ? db.rpc("muse_start_curated", { ...args, p_daily_limit: options.curator.dailyLimit })
    : db.rpc("muse_start_recommendation", args);
  const started = await (options.signal ? startReq.abortSignal(options.signal) : startReq);
  if (options.curator && (started.error?.code === "PT428" || started.error?.code === "PGRST202")) {
    return recommend(db, query, { anchor: options.anchor, turnId: options.turnId, verifyCache: true, signal: options.signal });
  }
  if (started.error?.code === "42501") throw new DiscoveryError("Tu cuenta no tiene acceso a The Muse.", 403);
  if (started.error?.code === "PT429") throw new DiscoveryError("Espera un momento para pedir otra recomendación.", 429);
  if (started.error?.code === "PGRST202") throw new DiscoveryError("El recomendador de The Muse se está instalando.", 503);
  if (started.error) throw new Error(started.error.code);

  // Instant zero-token shuffle from the non-stale paginated candidate pool.
  const poolRun = typeof started.data?.pool_run === "string" ? started.data.pool_run : null;
  const rawPool = poolRun ? readPooledCandidates(started.data?.pool) : [];
  if (poolRun && rawPool.length) {
    const checkRes = await db.rpc("muse_check_candidates", {
      p_tracks: rawPool.map(({ id, artist, title }) => ({ id, artist, title })),
    });
    if (checkRes.error) throw new Error(checkRes.error.code);
    const checks = checkRes.data as { id: string; excluded: boolean; known_artist: boolean }[];
    const validIds = new Set(
      checks.filter((row) => !row.excluded && (query.mode !== "artists" || !row.known_artist)).map(({ id }) => id),
    );
    const { page, remaining } = takeValidPoolPage(
      rawPool,
      validIds,
      query.count,
      (item) => `${normalizeDiscoveryKey(item.artist)}:${normalizeDiscoveryKey(item.title)}`,
    );
    if (page.length >= Math.min(query.count, 3)) {
      const hydrated = await hydrateItems(page);
      const engine = options.curator ? "curated" as const : "quick" as const;
      const result: DiscoveryResult = {
        ...ok(hydrated),
        engine,
        ...(query.activity === "workout" ? { feedbackContext: "workout" as const } : {}),
        newArtists: new Set(page.filter(({ known }) => !known).map(({ artist }) => catalogKey(artist))).size,
        ...(remaining.length > 0 ? { hasPool: true } : {}),
      };
      await db.rpc("muse_advance_pool", { p_run: poolRun, p_result: result, p_pool: remaining });
      return result;
    }
    await db.rpc("muse_advance_pool", { p_run: poolRun, p_result: null, p_pool: [] });
    if (!options.poolRetried) {
      return recommend(db, query, { ...options, poolRetried: true });
    }
  }

  const run = typeof started.data?.id === "string" ? started.data.id : null;
  let cached = readDiscoveryResult(started.data?.cached);
  if (!run && !cached) throw new Error("Invalid discovery reservation");
  try {
    // A cached selection can contain a new listen or a vote recorded after the last run.
    if ((options.curator || options.verifyCache) && cached?.items.length) {
      const { data, error } = await db.rpc("muse_check_candidates", {
        p_tracks: cached.items.map(({ id, artist, title }) => ({ id, artist, title })),
      });
      if (error) throw new Error(error.code);
      const checks = data as { id: string; excluded: boolean; known_artist: boolean }[];
      const valid = new Set(checks.filter((row) => !row.excluded && (query.mode !== "artists" || !row.known_artist)).map(({ id }) => id));
      const items = cached.items.filter(({ id }) => valid.has(id));
      if (options.curator && !items.length) {
        return recommend(db, query, { anchor: options.anchor, turnId: options.turnId, verifyCache: true });
      }
      if (items.length !== cached.items.length) cached = { ...cached, ...ok(items), newArtists: undefined };
    }
    const previous = options.refresh ? readDiscoveryResult(started.data?.previous) : null;
    const curated = !cached && options.curator && options.onUsage && run
      ? await generateCurated(db, run, options.curator, query, previous, options.anchor, options.onUsage, options.report).catch(() => null)
      : null;
    let engineResult: DiscoveryResult;
    let poolToSave: PooledCandidate[] = [];
    if (cached) {
      engineResult = cached;
    } else if (curated?.result.items.length) {
      engineResult = { ...curated.result, engine: "curated" };
      poolToSave = curated.pool;
    } else {
      const quick = await generateQuick(db, run!, query, previous, options.anchor, options.rerank);
      engineResult = { ...quick.result, engine: "quick" };
      poolToSave = quick.pool;
    }
    const result: DiscoveryResult = {
      ...engineResult,
      ...(query.activity === "workout" ? { feedbackContext: "workout" as const } : {}),
      ...(poolToSave.length > 0 && !options.turnId ? { hasPool: true } : {}),
    };
    if (run || options.turnId) {
      if (run) {
        const finished = await db.rpc("muse_finish_recommendation", {
          p_run: run, p_result: result, p_turn_id: options.composeReply ? null : (options.turnId ?? null),
        });
        if (finished.error) throw new Error(finished.error.code);
      }
      if (options.turnId && (options.composeReply || !run)) {
        const grounded = options.composeReply ? await options.composeReply(result).catch(() => null) : null;
        const savedChat = await db.rpc("muse_save_chat_recommendation", {
          p_turn_id: options.turnId,
          p_result: grounded ? { ...result, reply: grounded } : result,
        });
        if (savedChat.error?.code === "PGRST202") {
          const fallback = await db.rpc("muse_finish_recommendation", {
            p_run: null, p_result: result, p_turn_id: options.turnId,
          });
          if (fallback.error) throw new Error(fallback.error.code);
        } else if (savedChat.error) {
          throw new Error(savedChat.error.code);
        }
      }
      if (run && poolToSave.length && !options.turnId) {
        // Persist extra ranked candidates for instant subsequent shuffles (best effort if SQL 11 is pending).
        await db.rpc("muse_save_pool", { p_run: run, p_pool: poolToSave });
      }
    }
    return result;
  } catch (error) {
    if (run) await db.rpc("muse_finish_recommendation", { p_run: run, p_result: null, p_turn_id: null });
    throw error;
  }
}
