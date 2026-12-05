export type LibraryKind = "movie" | "tv" | "download";

export interface LibraryItem {
  poster_url?: string | null;
  id: number | string;
  tmdb_id?: number | null;
  media_type: LibraryKind;
  title: string;
  year: number | null;
  size_bytes: number;
  downloaded_bytes?: number;
  seasons: { number: number; size_bytes: number; files: number | null }[];
}

export interface LibraryPage {
  items: LibraryItem[];
  page: number;
  pages: number;
  total: number;
  media_type: LibraryKind;
  query: string;
}

export type TorrentMatchSource = "api" | "inode" | "api+inode";

export interface MatchedTorrent {
  hash: string;
  name: string;
  size_bytes: number;
  state: string;
  match_source: TorrentMatchSource;
  shared_pack: boolean;
  safe_to_delete: boolean;
}

export interface DeletePreview {
  title: string;
  media_type: LibraryKind;
  scope: "all" | "seasons";
  seasons: number[];
  size_bytes: number;
  file_count: number;
  expires: number;
  confirmation: string;
  notice: string;
  file_details?: { name: string; size_bytes: number }[];
  matched_torrents?: MatchedTorrent[];
  can_delete_torrents?: boolean;
  reclaimed_library_only_bytes?: number;
  reclaimed_with_torrents_bytes?: number;
  confirmation_with_torrents?: string;
}

export function formatBytes(value: number): string {
  if (!Number.isFinite(value) || value < 0) return "Sin dato";
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toLocaleString("es-CO", { maximumFractionDigits: 2 })} GB`;
  return `${(value / 1024 ** 2).toLocaleString("es-CO", { maximumFractionDigits: 1 })} MB`;
}

// Treat the worker result as untrusted until the page shape is checked.
export function readLibraryPage(value: unknown): LibraryPage | null {
  if (!value || typeof value !== "object") return null;
  const page = value as LibraryPage;
  if (!Number.isInteger(page.page) || page.page < 1 || !Number.isInteger(page.pages) || page.pages < 1 ||
      !Number.isInteger(page.total) || page.total < 0 || !["movie", "tv", "download"].includes(page.media_type) ||
      typeof page.query !== "string" || !Array.isArray(page.items)) return null;
  const valid = page.items.every((item) => item &&
    (item.media_type === "download" ? typeof item.id === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(item.id) : typeof item.id === "number" && Number.isSafeInteger(item.id) && item.id > 0) &&
    item.media_type === page.media_type && typeof item.title === "string" && typeof item.size_bytes === "number" &&
    Number.isFinite(item.size_bytes) && item.size_bytes >= 0 && Array.isArray(item.seasons) &&
    item.seasons.every((season) => season && Number.isInteger(season.number) && season.number >= 0 &&
      typeof season.size_bytes === "number" && Number.isFinite(season.size_bytes) && season.size_bytes >= 0));
  return valid ? page : null;
}

const HASH_RE = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MATCH_SOURCES = new Set(["api", "inode", "api+inode"]);

function validMatchedTorrent(entry: unknown): entry is MatchedTorrent {
  if (!entry || typeof entry !== "object") return false;
  const item = entry as MatchedTorrent;
  return typeof item.hash === "string" && HASH_RE.test(item.hash) &&
    typeof item.name === "string" && item.name.length > 0 &&
    typeof item.size_bytes === "number" && Number.isFinite(item.size_bytes) && item.size_bytes >= 0 &&
    typeof item.state === "string" && MATCH_SOURCES.has(item.match_source) &&
    typeof item.shared_pack === "boolean" && typeof item.safe_to_delete === "boolean";
}

// In Downloads, confirm the package only if the full file list can be reviewed.
export function readDeletePreview(value: unknown): DeletePreview | null {
  if (!value || typeof value !== "object") return null;
  const preview = value as DeletePreview;
  const filesValid = preview.media_type !== "download" ||
    (preview.scope === "all" && Array.isArray(preview.file_details) && preview.file_details.length === preview.file_count && preview.file_count <= 500 &&
      preview.file_details.every((file) => file && typeof file.name === "string" && file.name.length > 0 && typeof file.size_bytes === "number" && Number.isFinite(file.size_bytes) && file.size_bytes >= 0));
  const torrentsValid = preview.matched_torrents === undefined ||
    (Array.isArray(preview.matched_torrents) && preview.matched_torrents.length <= 20 &&
      preview.matched_torrents.every(validMatchedTorrent));
  const unifiedTokenValid = preview.confirmation_with_torrents === undefined ||
    (typeof preview.confirmation_with_torrents === "string" && preview.confirmation_with_torrents.length > 0);
  const reclaimedValid =
    (preview.reclaimed_library_only_bytes === undefined || (typeof preview.reclaimed_library_only_bytes === "number" && Number.isFinite(preview.reclaimed_library_only_bytes) && preview.reclaimed_library_only_bytes >= 0)) &&
    (preview.reclaimed_with_torrents_bytes === undefined || (typeof preview.reclaimed_with_torrents_bytes === "number" && Number.isFinite(preview.reclaimed_with_torrents_bytes) && preview.reclaimed_with_torrents_bytes >= 0));
  return filesValid && torrentsValid && unifiedTokenValid && reclaimedValid &&
    ["movie", "tv", "download"].includes(preview.media_type) && typeof preview.title === "string" && ["all", "seasons"].includes(preview.scope) &&
    Array.isArray(preview.seasons) && preview.seasons.every((season) => Number.isInteger(season) && season >= 0) &&
    typeof preview.confirmation === "string" && preview.confirmation.length > 0 &&
    typeof preview.expires === "number" && Number.isFinite(preview.expires) &&
    typeof preview.size_bytes === "number" && Number.isFinite(preview.size_bytes) && preview.size_bytes >= 0 &&
    Number.isInteger(preview.file_count) && preview.file_count > 0 && typeof preview.notice === "string" ? preview : null;
}
