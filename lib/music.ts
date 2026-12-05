import type { JobStatus } from "./supabase";

export const REQUEST_FORMATS = { mp3: "MP3", alac: "ALAC Lossless", flac: "FLAC Lossless", atmos: "Dolby Atmos" } as const;
export const FORMATS = { ...REQUEST_FORMATS, aac: "AAC" } as const;
export type Format = keyof typeof FORMATS;
export type RequestFormat = keyof typeof REQUEST_FORMATS;
export const MAX_MUSIC_FORMATS = 3;
export const FORMAT_DETAILS: Record<RequestFormat, string> = {
  mp3: "320 kb/s", alac: "Sin pérdida", flac: "Archivo en Telegram", atmos: "Audio espacial",
};
export const MUSIC_AUTHORIZATION_NOTICE = "Si procedes, confirmas que estás autorizado para hacer esto.";
export const MUSIC_FORMAT_NOTICE = "Puedes combinar MP3, Dolby Atmos y un solo formato sin pérdida: ALAC o FLAC.";

export function conflictsWithLossless(formats: readonly unknown[], format: RequestFormat) {
  return (format === "alac" && formats.includes("flac")) || (format === "flac" && formats.includes("alac"));
}

export function validMusicFormats(formats: readonly unknown[]): formats is RequestFormat[] {
  return formats.length > 0 && formats.length <= MAX_MUSIC_FORMATS
    && new Set(formats).size === formats.length
    && formats.every((format) => typeof format === "string" && Object.hasOwn(REQUEST_FORMATS, format))
    && !(formats.includes("alac") && formats.includes("flac"));
}
export type MusicMetadata = { title: string; artist: string; artwork: string | null; previewUrl?: string };

export function applePreviewUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\\u0000-\u001f\u007f]/u.test(value) ||
    !/^https:\/\/audio-ssl\.itunes\.apple\.com(?::443)?\/.+$/.test(value)) return null;
  return value;
}

export function appleSongPreview(source: string | null | undefined, previewUrl: unknown): string | null {
  return source && musicCatalogItem(source)?.song ? applePreviewUrl(previewUrl) : null;
}

export function appleArtwork(value: unknown) {
  if (typeof value !== "string" || value.length > 2048 || /[\s\\\u0000-\u001f\u007f?#]/u.test(value) ||
    !/^https:\/\/(?:[a-z0-9]+(?:-[a-z0-9]+)*\.)+mzstatic\.com\//i.test(value)) return null;
  const url = new URL(value);
  const size = /\/\d{2,4}x\d{2,4}b[bf]\.(jpe?g|png|webp)$/i;
  if (!/^\/image\/thumb\/.+\//.test(url.pathname) || !size.test(url.pathname)) return null;
  url.pathname = url.pathname.replace(size, (_match, extension: string) => `/320x320bb.${extension.toLowerCase()}`);
  return url.href;
}

export type FormatResult = { format: Format; status: "done" | "partial" | "failed"; files: number | null; error?: string };
// The visible delivery state omits bot tokens, paths, and Telegram chat IDs.
export type TelegramDelivery = {
  status: "pending" | "sending" | "sent" | "delivered" | "failed";
  sent: number;
  total: number;
  error?: "destination" | "file" | "too_large" | "telegram" | null;
};
export type MusicJob = {
  id: string;
  url: string;
  formats: Format[];
  status: JobStatus;
  result: { results?: FormatResult[]; delivery_ready?: boolean; delivery_error?: boolean; telegram_delivery?: TelegramDelivery } | null;
  error: string | null;
  created_at: string;
  finished_at?: string | null;
};

export const MUSIC_COLUMNS = "id,url,formats,status,result,error,created_at,finished_at";

export function isMusicLink(value: string) {
  return value.length <= 2048 && /^https:\/\/music\.apple\.com\/[a-z]{2}\/(album|song)\/(?:[^/?#\s]+\/)?\d+\/?(?:[?#][^\s]*)?$/.test(value);
}

export function musicCatalogItem(value: string) {
  if (!isMusicLink(value)) return null;
  const url = new URL(value);
  const [country, kind, ...segments] = url.pathname.split("/").filter(Boolean);
  const track = kind === "album" ? url.searchParams.get("i") : null;
  const id = track ?? segments.at(-1) ?? "";
  if (!/^\d{1,16}$/.test(id)) return null;
  return { country, id, song: kind === "song" || track !== null };
}

export type AppleMusicCatalogCard = MusicMetadata & {
  id: string;
  appleId: string;
  appleArtistId: string | null;
  kind: "track" | "album" | "ep" | "single";
  album: string | null;
  year: string | null;
  appleUrl: string;
};

export function appleCatalogLink(value: unknown, kind: "track" | "album", id: string, country: string, collectionId?: string) {
  if (typeof value !== "string" || /[\\\u0000-\u001f\u007f]/.test(value)) return null;
  const item = musicCatalogItem(value);
  if (!item || item.id !== id || item.country !== country || item.song !== (kind === "track")) return null;
  const url = new URL(value);
  const path = url.pathname.split("/").filter(Boolean);
  if (url.searchParams.getAll("i").length > 1 ||
    (path[1] === "song" && url.searchParams.has("i")) ||
    (path[1] === "album" && kind === "track" && collectionId !== undefined && path.at(-1) !== collectionId)) return null;
  return value;
}

export function musicFavoriteUrl(value: string) {
  const item = musicCatalogItem(value);
  return item ? `https://music.apple.com/${item.country}/${item.song ? "song" : "album"}/${item.id}` : null;
}

export type MusicSubmissionStatus = { now: string; ready: (string | null)[]; active: number; totalActive: number };
export function musicQueueCanFit(status: MusicSubmissionStatus, count: number) {
  return status.totalActive + count <= 10 && status.active + count <= (count === 1 ? 2 : 5);
}
export type MusicQueueActions = {
  status: MusicSubmissionStatus | null;
  skew: number;
  formats: string;
  ready: boolean;
  sending: boolean;
  queued: readonly string[];
  send: (urls: string[]) => void;
};

export function musicTitle(url: string) {
  try {
    const parts = new URL(url).pathname.split("/").filter(Boolean);
    return parts.length > 3 ? decodeURIComponent(parts[2]).replace(/-/g, " ") : "Apple Music";
  } catch { return "Apple Music"; }
}
