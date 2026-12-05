// Domain-agnostic recommendation primitives shared by The Muse and future The Cinema adapters.

export type DiscoveryTier = "recent" | "core" | "classic";

export type DiscoverySeed = {
  id: string;
  name: string;
  tier?: DiscoveryTier;
  plays?: number;
};

export type FacetProfile = {
  positiveTags: Map<string, number>;
  negativeTags: Map<string, number>;
  hiddenCreators: Map<string, number>;
  topTags: string[];
};

export type CurationCandidate = {
  id: string;
  creator: string;
  title: string;
  subtitle: string | null;
  facets: readonly string[];
  known: boolean;
};

export type CurationSelection = {
  id: string;
  reason: string;
};

export function normalizeDiscoveryKey(value: string): string {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

export function cleanDiscoveryLine(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length && clean.length <= limit && !/[\p{Cc}]/u.test(clean) ? clean : null;
}

function pickFromPool<T extends DiscoverySeed>(
  pool: readonly T[],
  picked: ReadonlySet<string>,
  randomIndex: (max: number) => number,
): T | null {
  const available = pool.filter((seed) => !picked.has(seed.id));
  if (!available.length) return null;
  const window = Math.min(available.length, 4);
  return available[randomIndex(window)] ?? available[0];
}

// Balance seeds across recent, core, and classic tiers while rotating away from recently shown creators.
export function selectStratifiedSeeds<T extends DiscoverySeed>(
  candidates: readonly T[],
  maxCount = 4,
  excludeCreatorKeys: ReadonlySet<string> = new Set(),
  randomIndex: (max: number) => number = () => 0,
): { selected: T[]; reserve: T[] } {
  const unique: T[] = [];
  const seenIds = new Set<string>();
  for (const seed of candidates) {
    if (!seed.id || seenIds.has(seed.id)) continue;
    seenIds.add(seed.id);
    unique.push(seed);
  }
  if (!unique.length || maxCount <= 0) return { selected: [], reserve: [] };

  const fresh = unique.filter((seed) => !excludeCreatorKeys.has(normalizeDiscoveryKey(seed.name)));
  const tiers: DiscoveryTier[] = ["recent", "core", "classic"];
  const selected: T[] = [];
  const picked = new Set<string>();

  for (const tier of tiers) {
    if (selected.length >= maxCount) break;
    const pool = fresh.filter((seed) => (seed.tier ?? "core") === tier);
    const chosen = pickFromPool(pool, picked, randomIndex)
      ?? pickFromPool(unique.filter((seed) => (seed.tier ?? "core") === tier), picked, randomIndex);
    if (chosen) {
      picked.add(chosen.id);
      selected.push(chosen);
    }
  }

  for (const pool of [fresh, unique]) {
    while (selected.length < maxCount) {
      const chosen = pickFromPool(pool, picked, randomIndex);
      if (!chosen) break;
      picked.add(chosen.id);
      selected.push(chosen);
    }
  }

  const reserve = [
    ...fresh.filter((seed) => !picked.has(seed.id)),
    ...unique.filter((seed) => !picked.has(seed.id) && excludeCreatorKeys.has(normalizeDiscoveryKey(seed.name))),
  ];
  return { selected, reserve };
}

export function buildFacetProfile(
  positiveFacetGroups: readonly (readonly string[])[],
  negativeItems: readonly { creator: string; creators?: readonly string[]; facets: readonly string[] }[],
): FacetProfile {
  const positiveTags = new Map<string, number>();
  const negativeTags = new Map<string, number>();
  const hiddenCreators = new Map<string, number>();
  const labels = new Map<string, string>();

  for (const group of positiveFacetGroups) {
    const seen = new Set<string>();
    for (const raw of group) {
      const key = normalizeDiscoveryKey(raw);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      positiveTags.set(key, (positiveTags.get(key) ?? 0) + 1);
      if (!labels.has(key)) labels.set(key, raw.trim());
    }
  }

  for (const item of negativeItems) {
    const seenFacets = new Set<string>();
    for (const raw of item.facets) {
      const key = normalizeDiscoveryKey(raw);
      if (!key || seenFacets.has(key)) continue;
      seenFacets.add(key);
      negativeTags.set(key, (negativeTags.get(key) ?? 0) + 1);
    }
    const creatorKeys = new Set([item.creator, ...(item.creators ?? [])].map(normalizeDiscoveryKey));
    for (const key of creatorKeys) {
      if (key) hiddenCreators.set(key, (hiddenCreators.get(key) ?? 0) + 1);
    }
  }

  const topTags = [...positiveTags.entries()]
    .map(([key, pos]) => ({ key, score: pos - (negativeTags.get(key) ?? 0) * 1.5 }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.key.localeCompare(b.key))
    .slice(0, 10)
    .map(({ key }) => labels.get(key) ?? key);

  return { positiveTags, negativeTags, hiddenCreators, topTags };
}

export function scoreFacetAlignment(
  item: { creator: string; creators?: readonly string[]; facets: readonly string[] },
  facets: FacetProfile,
): { bonus: number; penalty: number; sharedFacet?: string } {
  let positiveScore = 0;
  let negativeScore = 0;
  let bestFacet: string | undefined;
  let bestWeight = 0;
  const seen = new Set<string>();

  for (const raw of item.facets) {
    const key = normalizeDiscoveryKey(raw);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const pos = facets.positiveTags.get(key) ?? 0;
    const neg = facets.negativeTags.get(key) ?? 0;
    if (pos > 0 && pos > neg) {
      positiveScore += Math.min(pos, 3);
      if (pos > bestWeight) {
        bestWeight = pos;
        bestFacet = raw;
      }
    } else if (neg > 0) {
      negativeScore += Math.min(neg, 2);
    }
  }

  const creatorKeys = new Set([item.creator, ...(item.creators ?? [])].map(normalizeDiscoveryKey));
  let hiddenCreatorHits = 0;
  for (const key of creatorKeys) {
    hiddenCreatorHits = Math.max(hiddenCreatorHits, facets.hiddenCreators.get(key) ?? 0);
  }

  return {
    bonus: Math.min(3, positiveScore * 0.6),
    penalty: Math.min(4, negativeScore * 1.2) + hiddenCreatorHits * 3,
    sharedFacet: bestFacet,
  };
}

// Keep at most one leading item per creator/franchise before allowing repeats.
export function spreadAcrossCreators<T>(items: readonly T[], creatorKeyOf: (item: T) => string): T[] {
  const counts = new Map<string, number>();
  const leading: T[] = [];
  const extra: T[] = [];
  for (const item of items) {
    const key = creatorKeyOf(item);
    const count = counts.get(key) ?? 0;
    (count === 0 ? leading : extra).push(item);
    counts.set(key, count + 1);
  }
  return [...leading, ...extra];
}

export function takeValidPoolPage<T extends { id: string }>(
  pool: readonly T[],
  validIds: ReadonlySet<string>,
  count: number,
  dedupeKeyOf: (item: T) => string,
): { page: T[]; remaining: T[] } {
  const page: T[] = [];
  const remaining: T[] = [];
  const seenKeys = new Set<string>();
  for (const item of pool) {
    if (!validIds.has(item.id)) continue;
    const key = dedupeKeyOf(item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (page.length < count) page.push(item);
    else remaining.push(item);
  }
  return { page, remaining };
}

// Build a compact, privacy-safe payload containing only public candidate metadata (no user history).
export function buildRerankPayload(candidates: readonly CurationCandidate[], maxItems = 16) {
  return candidates.slice(0, maxItems).map((item, index) => ({
    n: index + 1,
    creator: item.creator.slice(0, 80),
    title: item.title.slice(0, 100),
    ...(item.subtitle ? { subtitle: item.subtitle.slice(0, 80) } : {}),
    tags: item.facets.slice(0, 4),
  }));
}

export function parseRerankSelections(
  raw: unknown,
  candidates: readonly CurationCandidate[],
  maxItems = 10,
): CurationSelection[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const selections: CurationSelection[] = [];
  for (const value of raw) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const n = row.n;
    const reason = cleanDiscoveryLine(row.reason, 160);
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > candidates.length || seen.has(n)) continue;
    if (!reason || /https?:\/\/|\bwww\./i.test(reason)) continue;
    seen.add(n);
    selections.push({ id: candidates[n - 1].id, reason });
    if (selections.length >= maxItems) break;
  }
  return selections;
}
