// Pure, privacy-safe working memory & temporal context helpers for The Gate v2.
// Zero runtime relative imports so it runs natively under `node --experimental-strip-types --test`.

export type GateDateInfo = {
  isoDate: string;
  year: number;
  month: number;
  day: number;
};

export type ThreadTurnSnapshot = {
  prompt: string;
  reply: string | null;
  cinema_recommendations?: unknown;
  music_recommendations?: unknown;
  job_id?: string | null;
};

export type WorkingMemoryCinemaItem = {
  n: number;
  key: string;
  tipo: "movie" | "tv";
  titulo: string;
  anio: string | null;
  rating: number | null;
  generos: string[];
  sinopsis: string | null;
};

export type WorkingMemoryMusicItem = {
  n: number;
  titulo: string;
  artista: string;
  album: string | null;
};

export type WorkingMemorySearchItem = {
  tipo: "movie" | "tv";
  titulo: string;
  anio: string | null;
  disponibilidad: string | null;
};

export type ThreadEntityKind = "movie" | "tv" | "ep" | "album" | "single" | "track";

export type ThreadEntity = {
  idx: number;
  kind: ThreadEntityKind;
  id: string;
  title: string;
  year: string | null;
  creator: string | null;
  creatorId: string | null;
};

export type ThreadWorkingMemory = {
  ultima_lista_cine?: WorkingMemoryCinemaItem[];
  ultima_lista_musica?: WorkingMemoryMusicItem[];
  ultima_busqueda_homelab?: WorkingMemorySearchItem[];
};

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanStr(value: unknown, limit: number): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return trimmed ? trimmed.slice(0, limit) : null;
}

export function bogotaDateInfo(now: Date = new Date()): GateDateInfo {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = Number(parts.find((p) => p.type === "year")?.value ?? now.getUTCFullYear());
  const month = Number(parts.find((p) => p.type === "month")?.value ?? now.getUTCMonth() + 1);
  const day = Number(parts.find((p) => p.type === "day")?.value ?? now.getUTCDate());
  const isoDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { isoDate, year, month, day };
}

function extractCinemaList(raw: unknown): WorkingMemoryCinemaItem[] {
  if (!isObj(raw) || !Array.isArray(raw.items)) return [];
  const items: WorkingMemoryCinemaItem[] = [];
  for (const entry of raw.items.slice(0, 5)) {
    if (!isObj(entry)) continue;
    const tipo = entry.media_type === "movie" || entry.media_type === "tv" ? entry.media_type : null;
    const tmdbId = typeof entry.tmdb_id === "number" && Number.isSafeInteger(entry.tmdb_id) && entry.tmdb_id > 0 ? entry.tmdb_id : null;
    const titulo = cleanStr(entry.title, 90);
    if (!tipo || !tmdbId || !titulo) continue;
    const anio = typeof entry.year === "string" && /^\d{4}$/.test(entry.year) ? entry.year : null;
    const rating = typeof entry.rating === "number" && Number.isFinite(entry.rating) ? Math.round(entry.rating * 10) / 10 : null;
    const generos = Array.isArray(entry.genres)
      ? entry.genres.flatMap((g) => { const s = cleanStr(g, 30); return s ? [s] : []; }).slice(0, 3)
      : [];
    const sinopsis = cleanStr(entry.overview, 130);
    items.push({ n: items.length + 1, key: `${tipo}:${tmdbId}`, tipo, titulo, anio, rating, generos, sinopsis });
  }
  return items;
}

function extractMusicList(raw: unknown): WorkingMemoryMusicItem[] {
  if (!isObj(raw) || !Array.isArray(raw.items)) return [];
  const items: WorkingMemoryMusicItem[] = [];
  for (const entry of raw.items.slice(0, 5)) {
    if (!isObj(entry)) continue;
    const titulo = cleanStr(entry.title, 80);
    const artista = cleanStr(entry.artist, 80);
    if (!titulo || !artista) continue;
    items.push({ n: items.length + 1, titulo, artista, album: cleanStr(entry.album, 60) });
  }
  return items;
}

function extractSearchResults(raw: unknown): WorkingMemorySearchItem[] {
  if (!isObj(raw) || !Array.isArray(raw.results)) return [];
  const items: WorkingMemorySearchItem[] = [];
  for (const entry of raw.results.slice(0, 5)) {
    if (!isObj(entry)) continue;
    const tipo = entry.media_type === "movie" || entry.media_type === "tv" ? entry.media_type : null;
    const titulo = cleanStr(entry.title, 80);
    if (!tipo || !titulo) continue;
    const anio = typeof entry.year === "string" && /^\d{4}$/.test(entry.year) ? entry.year : null;
    const disponibilidad = cleanStr(entry.availability, 30);
    items.push({ tipo, titulo, anio, disponibilidad });
  }
  return items;
}

// Build compact public working memory + anti-repeat keys from recent turns (newest first).
export function buildThreadWorkingMemory(
  turnsNewestFirst: readonly ThreadTurnSnapshot[],
  searchJobResults?: ReadonlyMap<string, unknown>,
): { memory: ThreadWorkingMemory; shownCinemaKeys: string[] } {
  const memory: ThreadWorkingMemory = {};
  const shownCinema = new Set<string>();

  for (const turn of turnsNewestFirst) {
    const cinemaItems = extractCinemaList(turn.cinema_recommendations);
    if (cinemaItems.length) {
      for (const item of cinemaItems) shownCinema.add(item.key);
      if (!memory.ultima_lista_cine) memory.ultima_lista_cine = cinemaItems;
    }

    if (!memory.ultima_lista_musica) {
      const musicItems = extractMusicList(turn.music_recommendations);
      if (musicItems.length) memory.ultima_lista_musica = musicItems;
    }

    if (!memory.ultima_busqueda_homelab && turn.job_id && searchJobResults?.has(turn.job_id)) {
      const searchItems = extractSearchResults(searchJobResults.get(turn.job_id));
      if (searchItems.length) memory.ultima_busqueda_homelab = searchItems;
    }
  }

  return { memory, shownCinemaKeys: [...shownCinema] };
}

const VALID_ENTITY_KINDS = new Set<ThreadEntityKind>(["movie", "tv", "ep", "album", "single", "track"]);

export function readThreadEntities(raw: unknown, max = 12): ThreadEntity[] {
  if (!Array.isArray(raw)) return [];
  const out: ThreadEntity[] = [];
  for (const entry of raw.slice(0, max)) {
    if (!isObj(entry)) continue;
    const kind = typeof entry.kind === "string" && VALID_ENTITY_KINDS.has(entry.kind as ThreadEntityKind)
      ? entry.kind as ThreadEntityKind : null;
    const id = cleanStr(entry.id, 64);
    const title = cleanStr(entry.title, 90);
    if (!kind || !id || !title) continue;
    const year = typeof entry.year === "string" && /^\d{4}$/.test(entry.year) ? entry.year : null;
    const creator = cleanStr(entry.creator, 80);
    const creatorId = cleanStr(entry.creatorId, 48);
    out.push({ idx: out.length + 1, kind, id, title, year, creator, creatorId });
  }
  return out;
}

// FIFO Thread Entity Registry (max 12): latest shown cards occupy idx 1..K for direct ordinal coreference.
export function mergeThreadEntities(
  existing: readonly ThreadEntity[],
  incoming: readonly Omit<ThreadEntity, "idx">[],
  max = 12,
): ThreadEntity[] {
  const seen = new Set<string>();
  const combined: Omit<ThreadEntity, "idx">[] = [];
  const pushUnique = (item: Omit<ThreadEntity, "idx">) => {
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    combined.push({
      kind: item.kind,
      id: item.id,
      title: item.title.slice(0, 90),
      year: item.year && /^\d{4}$/.test(item.year) ? item.year : null,
      creator: item.creator ? item.creator.slice(0, 80) : null,
      creatorId: item.creatorId ? item.creatorId.slice(0, 48) : null,
    });
  };
  for (const item of incoming) pushUnique(item);
  for (const item of existing) pushUnique(item);
  return combined.slice(0, max).map((item, i) => ({ ...item, idx: i + 1 }));
}

// Deterministic fallback when chat_threads.working_entities is empty or migration is not yet applied.
export const GATE_MAX_CHAT_CARDS = 4;

export type ThreadTitleContext = {
  prompt: string;
  cinemaCreator?: string | null;
  cinemaKind?: "movie" | "tv" | "any" | null;
  cinemaYear?: number | null;
  musicArtist?: string | null;
  musicReleaseKind?: "ep" | "album" | "single" | "track" | "any" | null;
  musicYear?: number | null;
  mediaSearchQuery?: string | null;
  hasMusicProposal?: boolean;
};

const TITLE_FILLER_PREFIXES = [
  /^(?:¡?\s*(?:hola|buenas(?:\s+(?:tardes|noches|d[ií]as))?|hey|oye|disculpa|por\s+favor)[,!.\s]+)+/iu,
  /^(?:(?:me\s+)?(?:puedes|podr[ií]as|quiero\s+que\s+me|necesito\s+que\s+me|dime|cu[eé]ntame|b[uú]scame|recomi[eé]ndame|recomienda|recomendar|sugerir|buscar|mu[eé]strame|mostrar|dame|hay|tienes|sabes)\s+)+/iu,
  /^(?:qu[eé]\s+(?:pel[ií]culas?|series?|m[uú]sica|canciones?|eps?|[aá]lbum(?:es)?|sencillos?|temas?)\s+(?:me\s+)?(?:puedes|podr[ií]as)\s+(?:recomendar|sugerir|buscar)\s+(?:de|sobre|con)?\s*)+/iu,
  /^(?:qu[eé]\s+(?:me\s+)?(?:recomiendas|sugieres|sac[oó]|ha\s+sacado|lanz[oó]|tiene)\s+)/iu,
  /^(?:can\s+you\s+|could\s+you\s+|please\s+|recommend\s+me\s+|find\s+me\s+|what\s+(?:movies?|shows?|music|songs?|eps?|albums?)\s+)/iu,
];

function capitalizeFirst(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function clampTitle(raw: string, maxLen = 48): string {
  const clean = raw.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  const cut = clean.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  const safe = lastSpace >= Math.floor(maxLen * 0.55) ? cut.slice(0, lastSpace) : cut;
  return `${safe.replace(/[,:;.\-–—\s]+$/, "")}…`;
}

// Deterministic, zero-latency concise summary for a new Gate thread title (<= 48 chars).
export function summarizeThreadTitle(ctx: ThreadTitleContext): string {
  if (ctx.mediaSearchQuery) {
    const q = cleanStr(ctx.mediaSearchQuery, 32);
    if (q) return clampTitle(`Disponibilidad de ${q}`);
  }
  if (ctx.hasMusicProposal) return "Pedido de Apple Music";

  if (ctx.musicArtist) {
    const artist = cleanStr(ctx.musicArtist, 28);
    if (artist) {
      const kindLabel = ctx.musicReleaseKind === "ep"
        ? "EPs"
        : ctx.musicReleaseKind === "album"
          ? "Álbumes"
          : ctx.musicReleaseKind === "single"
            ? "Sencillos"
            : ctx.musicReleaseKind === "track"
              ? "Canciones"
              : "Lanzamientos";
      const yearPart = ctx.musicYear ? ` (${ctx.musicYear})` : "";
      return clampTitle(`${kindLabel} de ${artist}${yearPart}`);
    }
  }

  if (ctx.cinemaCreator) {
    const creator = cleanStr(ctx.cinemaCreator, 28);
    if (creator) {
      const kindLabel = ctx.cinemaKind === "tv"
        ? "Series"
        : ctx.cinemaKind === "movie"
          ? "Películas"
          : "Filmografía";
      const yearPart = ctx.cinemaYear ? ` (${ctx.cinemaYear})` : "";
      return clampTitle(`${kindLabel} de ${creator}${yearPart}`);
    }
  }

  let text = ctx.prompt
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[¿?¡!]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  for (const pattern of TITLE_FILLER_PREFIXES) {
    const stripped = text.replace(pattern, "").trim();
    if (stripped.length >= 6) text = stripped;
  }

  text = text.replace(/^(?:las?\s+[uú]ltimas?\s+que\s+(?:ha\s+sacado|sac[oó]|lanz[oó])\s+)/iu, "Recientes de ");
  text = text.replace(/^(?:de\s+las?\s+[uú]ltimas?\s+que\s+(?:ha\s+sacado|sac[oó]|lanz[oó])\s+)/iu, "Recientes de ");
  text = text.replace(/^(?:una\s+pel[ií]cula\s+(?:de|sobre)\s+)/iu, "Películas de ");
  text = text.replace(/^(?:un[ao]s?\s+)/iu, "");
  text = text.replace(/[.,;:\-–—\s]+$/, "").trim();

  if (!text) return clampTitle(ctx.prompt || "Conversación");
  return clampTitle(capitalizeFirst(text));
}

export function deriveEntitiesFromTurns(turnsNewestFirst: readonly ThreadTurnSnapshot[], max = 12): ThreadEntity[] {
  const collected: Omit<ThreadEntity, "idx">[] = [];
  for (const turn of turnsNewestFirst.slice(0, 2)) {
    if (isObj(turn.cinema_recommendations) && Array.isArray(turn.cinema_recommendations.items)) {
      for (const entry of turn.cinema_recommendations.items.slice(0, 5)) {
        if (!isObj(entry)) continue;
        const kind = entry.media_type === "movie" || entry.media_type === "tv" ? entry.media_type : null;
        const tmdbId = typeof entry.tmdb_id === "number" && Number.isSafeInteger(entry.tmdb_id) && entry.tmdb_id > 0 ? String(entry.tmdb_id) : null;
        const title = cleanStr(entry.title, 90);
        if (!kind || !tmdbId || !title) continue;
        collected.push({
          kind,
          id: tmdbId,
          title,
          year: typeof entry.year === "string" && /^\d{4}$/.test(entry.year) ? entry.year : null,
          creator: cleanStr(entry.creator, 80),
          creatorId: typeof entry.creator_id === "number" && Number.isSafeInteger(entry.creator_id) ? String(entry.creator_id) : cleanStr(entry.creator_id, 48),
        });
      }
    }
    if (isObj(turn.music_recommendations) && Array.isArray(turn.music_recommendations.items)) {
      for (const entry of turn.music_recommendations.items.slice(0, 5)) {
        if (!isObj(entry)) continue;
        const title = cleanStr(entry.title, 90);
        const artist = cleanStr(entry.artist, 80);
        const id = cleanStr(entry.id, 64);
        if (!title || !artist || !id) continue;
        const catalogId = id.match(/^[a-z]{2}:(?:album|song):(\d{1,16})$/)?.[1];
        const kind = catalogId ? entry.catalogKind : entry.releaseKind;
        const rawKind = kind === "album" || kind === "single" || kind === "ep" ? kind : "track";
        collected.push({
          kind: rawKind,
          id: catalogId ?? id,
          title,
          year: typeof entry.year === "string" && /^\d{4}$/.test(entry.year) ? entry.year : null,
          creator: artist,
          creatorId: cleanStr(entry.appleArtistId, 48),
        });
      }
    }
  }
  return mergeThreadEntities([], collected, max);
}
