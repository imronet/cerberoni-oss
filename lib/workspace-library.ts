// Pure, deterministic helpers for WorkspaceLibrary (Card Engine) and The Cinema -> Biblioteca.
// Zero runtime relative imports so Node --experimental-strip-types tests can import directly.

export type WorkspaceLibraryMode = "grid" | "list";
export type LibrarySortMode = "recent" | "alpha" | "unwatched";
export type LibraryFeedbackState = "more" | "hide" | null;
export type ArchiveSourceFilter = "all" | "media" | "music";

export interface CinemaCatalogItem {
  jellyfin_item_id: string;
  media_type: "movie" | "tv";
  tmdb_id: number;
  title: string;
  source_title?: string | null;
  year: string | null;
  genres: string[];
  date_added: string | null;
  poster_path: string | null;
  overview: string | null;
  runtime_minutes: number | null;
  seasons_count: number | null;
  creator: string | null;
  rating: number | null;
  is_watched: boolean;
  feedback: LibraryFeedbackState;
}

export interface InlineRowSlot {
  rowIndex: number;
  columnIndex: number;
  insertAfterIndex: number;
  caretPercent: number;
}

const JELLYFIN_ID_RE = /^[a-zA-Z0-9_-]{1,80}$/;

export function computeInlineRowSlot(
  selectedIndex: number,
  totalItems: number,
  columns: number,
): InlineRowSlot | null {
  if (!Number.isInteger(selectedIndex) || !Number.isInteger(totalItems) || !Number.isInteger(columns)) {
    return null;
  }
  if (totalItems <= 0 || columns <= 0 || selectedIndex < 0 || selectedIndex >= totalItems) {
    return null;
  }
  const rowIndex = Math.floor(selectedIndex / columns);
  const columnIndex = selectedIndex % columns;
  const rowEnd = (rowIndex + 1) * columns - 1;
  const insertAfterIndex = Math.min(rowEnd, totalItems - 1);
  const caretPercent = Math.round((((columnIndex + 0.5) / columns) * 100) * 100) / 100;
  return { rowIndex, columnIndex, insertAfterIndex, caretPercent };
}

export function normalizeLibraryText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function filterAndSortLibraryItems<T extends {
  title: string;
  year: string | null;
  date_added: string | null;
  is_watched: boolean;
}>(
  items: readonly T[],
  options: {
    query?: string;
    sort: LibrarySortMode;
  },
): T[] {
  const cleanQuery = normalizeLibraryText(options.query ?? "");
  const filtered = items.filter((item) => {
    if (options.sort === "unwatched" && item.is_watched) return false;
    if (!cleanQuery) return true;
    const haystack = normalizeLibraryText(`${item.title} ${item.year ?? ""}`);
    return haystack.includes(cleanQuery);
  });

  const sorted = [...filtered];
  if (options.sort === "alpha") {
    sorted.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base" }));
  } else {
    sorted.sort((a, b) => {
      const timeA = a.date_added ? Date.parse(a.date_added) : Number.NaN;
      const timeB = b.date_added ? Date.parse(b.date_added) : Number.NaN;
      const validA = Number.isFinite(timeA) ? timeA : -Infinity;
      const validB = Number.isFinite(timeB) ? timeB : -Infinity;
      if (validB !== validA) return validB - validA;
      return a.title.localeCompare(b.title, undefined, { sensitivity: "base" });
    });
  }
  return sorted;
}

export function validateJellyfinWebBaseUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 240 || /[\s<>"'`\\]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    const path = parsed.pathname.replace(/\/+$/, "");
    return `${parsed.origin}${path}`;
  } catch {
    return null;
  }
}

export function buildJellyfinDetailsUrl(
  baseUrl: string | null | undefined,
  jellyfinItemId: string | null | undefined,
): string | null {
  const cleanBase = validateJellyfinWebBaseUrl(baseUrl);
  if (!cleanBase || typeof jellyfinItemId !== "string") return null;
  const cleanId = jellyfinItemId.trim();
  if (!JELLYFIN_ID_RE.test(cleanId)) return null;
  return `${cleanBase}/web/index.html#!/details?id=${encodeURIComponent(cleanId)}`;
}

// Zero-downtime bridge: match a synced Jellyfin catalog item to a Radarr/Sonarr library_list entry.
// Prefers exact tmdb_id when available from updated agent-worker, falling back to normalized
// Jellyfin source_title or localized title + year.
export function matchArrLibraryItem<T extends {
  id: number | string;
  media_type: string;
  title: string;
  year: number | null;
  tmdb_id?: number | null;
}>(
  target: { media_type: "movie" | "tv"; tmdb_id: number; title: string; source_title?: string | null; year: string | null },
  candidates: readonly T[],
): T | null {
  const sameType = candidates.filter((entry) => entry.media_type === target.media_type);
  if (!sameType.length) return null;

  const byTmdb = sameType.find((entry) => typeof entry.tmdb_id === "number" && entry.tmdb_id === target.tmdb_id);
  if (byTmdb) return byTmdb;

  const wantedTitles = [...new Set(
    [target.source_title, target.title]
      .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
      .map(normalizeLibraryText)
      .filter(Boolean),
  )];
  if (!wantedTitles.length) return null;
  const wantedYear = target.year ? Number(target.year) : null;

  for (const wantedTitle of wantedTitles) {
    const exactTitleYear = sameType.filter((entry) => {
      if (normalizeLibraryText(entry.title) !== wantedTitle) return false;
      return wantedYear !== null && entry.year === wantedYear;
    });
    if (exactTitleYear.length === 1) return exactTitleYear[0];
  }

  for (const wantedTitle of wantedTitles) {
    const exactTitle = sameType.filter((entry) => normalizeLibraryText(entry.title) === wantedTitle);
    if (exactTitle.length === 1) return exactTitle[0];
  }

  return null;
}

export function filterArchiveEntries<T extends {
  source: "media" | "music";
  searchText: string;
}>(
  entries: readonly T[],
  options: {
    source: ArchiveSourceFilter;
    query?: string;
  },
): T[] {
  const cleanQuery = normalizeLibraryText(options.query ?? "");
  return entries.filter((entry) => {
    if (options.source !== "all" && entry.source !== options.source) return false;
    if (!cleanQuery) return true;
    return normalizeLibraryText(entry.searchText).includes(cleanQuery);
  });
}
