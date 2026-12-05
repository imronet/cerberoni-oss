import { can } from "@/lib/access";
import { fetchTitleDetails, tmdbConfigured } from "@/lib/cinema-catalog";
import type { CinemaMediaType } from "@/lib/cinema-profile";
import { oracleWriteKey } from "@/lib/oracle";
import { checkRateLimit } from "@/lib/rate-limit";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";
import { validateJellyfinWebBaseUrl } from "@/lib/workspace-library";

export const maxDuration = 20;
const headers = { "Cache-Control": "private, no-store" };

function serverJellyfinWebUrl(): string | null {
  return validateJellyfinWebBaseUrl(process.env.JELLYFIN_WEB_URL);
}

function toCacheEntry(detail: NonNullable<Awaited<ReturnType<typeof fetchTitleDetails>>>) {
  return {
    media_type: detail.media_type,
    tmdb_id: detail.tmdb_id,
    title: detail.title,
    creator: detail.creator,
    release_year: detail.year,
    genres: detail.genres,
    keywords: detail.keywords,
    poster_path: detail.poster_path,
    overview: detail.overview,
    runtime_minutes: detail.runtime_minutes ?? null,
    seasons_count: detail.seasons_count ?? null,
    vote_average: detail.rating,
    vote_count: detail.vote_count,
  };
}

function canReadCinemaLibrary(access: NonNullable<Awaited<ReturnType<typeof loadUserAccess>>>): boolean {
  return can(access, "seerr", "search") || can(access, "radarr", "read") || can(access, "sonarr", "read");
}

export async function GET(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) {
    return Response.json(
      { error: auth.status === 401 ? "Vuelve a iniciar sesión." : "The Cinema no está configurado." },
      { status: auth.status, headers },
    );
  }
  const { db, userId } = auth;

  const access = await loadUserAccess(db);
  if (!access || !canReadCinemaLibrary(access)) {
    return Response.json({ error: "Sin permiso para consultar la biblioteca." }, { status: 403, headers });
  }

  const rate = checkRateLimit(`cinema:library-metadata:${userId}`, { limit: 40, windowMs: 60_000 });
  if (!rate.allowed) {
    return Response.json(
      { error: "Demasiadas consultas de metadatos. Inténtalo en unos segundos." },
      { status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  const params = new URL(request.url).searchParams;
  if (params.get("config") === "1") {
    return Response.json({ jellyfin_web_url: serverJellyfinWebUrl() }, { headers });
  }

  const mediaType = params.get("media_type");
  const rawId = Number(params.get("tmdb_id"));
  if ((mediaType !== "movie" && mediaType !== "tv") || !Number.isSafeInteger(rawId) || rawId <= 0) {
    return Response.json({ error: "Parámetros de título inválidos." }, { status: 400, headers });
  }

  if (!tmdbConfigured()) {
    return Response.json({ item: null, configured: false }, { headers });
  }

  try {
    const detail = await fetchTitleDetails(mediaType, rawId, request.signal);
    if (!detail) return Response.json({ item: null, configured: true }, { headers });

    const writeKey = oracleWriteKey();
    if (writeKey) {
      await db.rpc("cinema_cache_title_detail", { p_key: writeKey, p_entries: [toCacheEntry(detail)] });
    }

    return Response.json({
      configured: true,
      item: {
        media_type: detail.media_type,
        tmdb_id: detail.tmdb_id,
        poster_path: detail.poster_path,
        overview: detail.overview,
        runtime_minutes: detail.runtime_minutes ?? null,
        seasons_count: detail.seasons_count ?? null,
        genres: detail.genres,
        creator: detail.creator,
        rating: detail.rating,
      },
    }, { headers });
  } catch {
    return Response.json({ item: null, configured: true }, { headers });
  }
}

export async function POST(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) {
    return Response.json(
      { error: auth.status === 401 ? "Vuelve a iniciar sesión." : "The Cinema no está configurado." },
      { status: auth.status, headers },
    );
  }
  const { db, userId } = auth;

  const access = await loadUserAccess(db);
  if (!access || !canReadCinemaLibrary(access)) {
    return Response.json({ error: "Sin permiso para consultar la biblioteca." }, { status: 403, headers });
  }

  const rate = checkRateLimit(`cinema:library-metadata:${userId}`, { limit: 40, windowMs: 60_000 });
  if (!rate.allowed) {
    return Response.json(
      { error: "Demasiadas consultas de metadatos. Inténtalo en unos segundos." },
      { status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  const fallbackWebUrl = serverJellyfinWebUrl();
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json({ items: [], jellyfin_web_url: fallbackWebUrl }, { headers });
  }

  const rawList = body && typeof body === "object" && Array.isArray((body as { items?: unknown }).items)
    ? (body as { items: unknown[] }).items
    : [];

  const targets: { media_type: CinemaMediaType; tmdb_id: number }[] = [];
  const seen = new Set<string>();
  for (const row of rawList) {
    if (!row || typeof row !== "object") continue;
    const mt = (row as { media_type?: unknown }).media_type;
    const id = (row as { tmdb_id?: unknown }).tmdb_id;
    if ((mt !== "movie" && mt !== "tv") || typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) continue;
    const key = `${mt}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ media_type: mt, tmdb_id: id });
    if (targets.length >= 12) break;
  }

  if (!targets.length || !tmdbConfigured()) {
    return Response.json({ items: [], jellyfin_web_url: fallbackWebUrl }, { headers });
  }

  const fetched = await Promise.all(
    targets.map((target) => fetchTitleDetails(target.media_type, target.tmdb_id, request.signal).catch(() => null)),
  );
  const valid = fetched.filter((entry): entry is NonNullable<typeof entry> => entry !== null);

  const writeKey = oracleWriteKey();
  if (writeKey && valid.length) {
    await db.rpc("cinema_cache_title_detail", { p_key: writeKey, p_entries: valid.map(toCacheEntry) });
  }

  return Response.json({
    jellyfin_web_url: fallbackWebUrl,
    items: valid.map((detail) => ({
      media_type: detail.media_type,
      tmdb_id: detail.tmdb_id,
      poster_path: detail.poster_path,
      overview: detail.overview,
      runtime_minutes: detail.runtime_minutes ?? null,
      seasons_count: detail.seasons_count ?? null,
      genres: detail.genres,
      creator: detail.creator,
      rating: detail.rating,
    })),
  }, { headers });
}
