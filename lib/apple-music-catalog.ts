import { createHash } from "node:crypto";
import { buildRfc3986Query } from "./gate/sanitize.ts";
import {
  appleRow, lookupAppleCatalogRow, rankAppleCatalogResults, readAppleCatalogRow, readAppleSearchInput, type AppleEntity,
} from "./apple-music-ranking.ts";
import type { AppleMusicCatalogCard } from "./music.ts";

const ITUNES = "https://itunes.apple.com";
const STOREFRONT = "CO";
const LEG_LIMIT = 12;
const SEARCH_BUDGET_MS = 4000;
const CACHE_TTL_MS = 5 * 60_000;
const CACHE_LIMIT = 128;
const RANKER_VERSION = "2";

export type AppleCatalogResult = {
  status: "ok" | "empty" | "invalid_input" | "catalog_unavailable";
  items: AppleMusicCatalogCard[];
  fallbackUrl?: string;
};

type FetchOptions = { signal: AbortSignal; fetcher?: typeof fetch; revalidate?: number };

export async function fetchItunesJson(path: "/search" | "/lookup", params: Record<string, string>, options: FetchOptions) {
  options.signal.throwIfAborted();
  const url = `${ITUNES}${path}?${buildRfc3986Query(params)}`;
  const init: RequestInit & { next?: { revalidate: number } } = {
    redirect: "error", signal: options.signal,
    ...(options.revalidate && !options.fetcher ? { next: { revalidate: options.revalidate } } : { cache: "no-store" }),
  };
  const response = await (options.fetcher ?? fetch)(url, init);
  if (!response.ok || response.redirected) throw new Error(`Catalog HTTP ${response.status}`);
  const data = appleRow(await response.json());
  options.signal.throwIfAborted();
  if (!data || !Array.isArray(data.results)) throw new Error("Invalid catalog response");
  return data;
}

export function createAppleMusicCatalog({
  fetcher, now = Date.now, timeoutSignal = () => AbortSignal.timeout(SEARCH_BUDGET_MS),
}: { fetcher?: typeof fetch; now?: () => number; timeoutSignal?: () => AbortSignal } = {}) {
  const cache = new Map<string, { expires: number; items: AppleMusicCatalogCard[] }>();

  return async function search(value: unknown, callerSignal?: AbortSignal): Promise<AppleCatalogResult> {
    callerSignal?.throwIfAborted();
    const input = readAppleSearchInput(value);
    if (!input) return { status: "invalid_input", items: [] };
    const deadline = timeoutSignal();
    const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
    if (input.kind === "url") {
      const { id, song, country } = input.item;
      try {
        const data = await fetchItunesJson("/lookup", { id, entity: song ? "song" : "album", country: country.toUpperCase() },
          { signal, fetcher });
        for (const row of data.results as unknown[]) {
          const card = lookupAppleCatalogRow(row, input);
          if (card) return { status: "ok", items: [card] };
        }
        return { status: "empty", items: [], fallbackUrl: input.url };
      } catch {
        callerSignal?.throwIfAborted();
        return { status: "catalog_unavailable", items: [], fallbackUrl: input.url };
      }
    }

    const normalizedQuery = input.term.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/gu, " ").trim();
    const digest = createHash("sha256").update(normalizedQuery).digest("hex");
    const key = `${RANKER_VERSION}:${STOREFRONT}:${input.entity ?? "any"}:${digest}`;
    const cached = cache.get(key);
    if (cached && cached.expires > now()) return { status: "ok", items: cached.items.map((item) => ({ ...item })) };
    cache.delete(key);

    const entities: AppleEntity[] = input.entity ? [input.entity] : ["song", "album"];
    const legs = await Promise.allSettled(entities.map(async (entity) => {
      const data = await fetchItunesJson("/search", {
        term: input.term, country: STOREFRONT, media: "music", entity, limit: String(LEG_LIMIT),
      }, { signal, fetcher });
      return (data.results as unknown[]).slice(0, LEG_LIMIT).flatMap((row) => {
        const item = readAppleCatalogRow(row, entity, STOREFRONT.toLowerCase());
        return item ? [item] : [];
      });
    }));
    callerSignal?.throwIfAborted();
    const items = rankAppleCatalogResults(input, legs.flatMap((leg) => leg.status === "fulfilled" ? leg.value : []));
    const failed = legs.some((leg) => leg.status === "rejected");
    if (!items.length) return { status: failed ? "catalog_unavailable" : "empty", items };
    if (!failed) {
      if (cache.size >= CACHE_LIMIT) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      cache.set(key, { expires: now() + CACHE_TTL_MS, items: items.map((item) => ({ ...item })) });
    }
    return { status: "ok", items };
  };
}

export const searchAppleMusicCatalog = createAppleMusicCatalog();
