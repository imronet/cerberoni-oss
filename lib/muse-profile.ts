import type { DiscoverySeed, DiscoveryTier } from "./discovery/core";
import { appleArtwork } from "./music.ts";

export type SeedTier = DiscoveryTier;
export type ResolvedSeed = DiscoverySeed;

export type ProfileSeed = {
  artist: string;
  recording: string | null;
  title: string | null;
  artist_mbid?: string | null;
  tags?: string[];
  tier?: SeedTier;
  plays?: number;
};

export type TasteProfile = {
  seeds: ProfileSeed[];
  likes: string[];
  hides?: string[];
  favorite: string | null;
  favorites?: string[];
  downloads?: string[];
};

export type PooledCandidate = {
  id: string;
  title: string;
  artist: string;
  album: string | null;
  artwork: string | null;
  duration: number | null;
  reason: string;
  origin?: "quick" | "curated";
  known?: boolean;
};

const POOL_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const TIER_LABELS: Record<SeedTier, string> = {
  recent: "tu rotación reciente",
  core: "tus habituales",
  classic: "tus clásicos",
};

function cleanShortText(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean.length && clean.length <= limit && !/[\p{Cc}]/u.test(clean) ? clean : null;
}

export function formatPersonalReason(params: {
  mode: string;
  genre?: string;
  activity?: string;
  seed?: ResolvedSeed;
  sameArtistAsSeed: boolean;
  known: boolean;
  activityTag?: string;
  sharedTag?: string;
  popularity?: number;
}): string {
  const { mode, genre, activity, seed, sameArtistAsSeed, known, activityTag, sharedTag, popularity } = params;
  if (activity === "workout") {
    return activityTag ? `Ritmo para entrenar · «${activityTag}».` : "Ritmo seleccionado para entrenar.";
  }
  if (genre && seed) return `En la línea de ${seed.name} · «${genre}».`;
  if (genre) return `Selección de «${genre}» afín a tu perfil.`;
  if (seed && sameArtistAsSeed) {
    if (seed.tier === "recent") return `Otro tema de ${seed.name}, en tu rotación reciente.`;
    if (seed.tier === "classic") return `Un corte distinto de ${seed.name}, clásico en tu historial.`;
    return `Tema nuevo de ${seed.name}, uno de tus habituales.`;
  }
  if (seed) {
    const context = seed.tier ? ` (${TIER_LABELS[seed.tier]})` : "";
    if (sharedTag) return `Afín a ${seed.name}${context} · comparte «${sharedTag}».`;
    return `Afín a ${seed.name}${context}.`;
  }
  if (mode === "deep" && typeof popularity === "number" && popularity > 0) {
    return sharedTag ? `Joya poco conocida · «${sharedTag}» (${popularity} escuchas).` : `Joya poco conocida (${popularity} escuchas en catálogo).`;
  }
  if (sharedTag) return `Conecta con tu perfil por «${sharedTag}».`;
  return known ? "Tema nuevo de un artista de tu historial." : "Descubrimiento fuera de tu historial.";
}

export function readPooledCandidates(raw: unknown): PooledCandidate[] {
  if (!Array.isArray(raw)) return [];
  const items: PooledCandidate[] = [];
  for (const value of raw.slice(0, 15)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    const id = typeof row.id === "string" && POOL_ID.test(row.id) ? row.id : null;
    const title = cleanShortText(row.title, 180);
    const artist = cleanShortText(row.artist, 180);
    const reason = cleanShortText(row.reason, 230);
    if (!id || !title || !artist || !reason) continue;
    const artwork = typeof row.artwork === "string" && /^https:\/\/coverartarchive\.org\/release\/[0-9a-f-]{36}\/\d+-250\.jpg$/.test(row.artwork)
      ? row.artwork : appleArtwork(row.artwork);
    items.push({
      id,
      title,
      artist,
      album: cleanShortText(row.album, 180),
      artwork,
      duration: typeof row.duration === "number" && Number.isFinite(row.duration) && row.duration > 0 ? row.duration : null,
      reason,
      ...(row.origin === "quick" || row.origin === "curated" ? { origin: row.origin } : {}),
      ...(typeof row.known === "boolean" ? { known: row.known } : {}),
    });
  }
  return items;
}
