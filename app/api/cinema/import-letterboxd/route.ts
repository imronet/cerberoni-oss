import { can } from "@/lib/access";
import { searchTmdbMovie, tmdbConfigured } from "@/lib/cinema-catalog";
import { oracleWriteKey } from "@/lib/oracle";
import { checkRateLimit } from "@/lib/rate-limit";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

export const maxDuration = 45;
const headers = { "Cache-Control": "private, no-store" };
const MAX_BATCH = 30;

type IncomingRow = { title: string; year: string | null; rating: number | null; watchedAt: string | null };

function readBatch(body: unknown): IncomingRow[] | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const rows = (body as { rows?: unknown }).rows;
  if (!Array.isArray(rows) || !rows.length || rows.length > MAX_BATCH) return null;
  const cleaned: IncomingRow[] = [];
  for (const entry of rows) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const row = entry as Record<string, unknown>;
    const title = typeof row.title === "string" ? row.title.trim().slice(0, 200) : "";
    if (!title) continue;
    const year = typeof row.year === "string" && /^\d{4}$/.test(row.year) ? row.year : null;
    const rating = typeof row.rating === "number" && Number.isFinite(row.rating) && row.rating >= 0.5 && row.rating <= 5
      ? Math.round(row.rating * 2) / 2 : null;
    const watchedAt = typeof row.watchedAt === "string" && /^\d{4}-\d{2}-\d{2}/.test(row.watchedAt) ? row.watchedAt : null;
    cleaned.push({ title, year, rating, watchedAt });
  }
  return cleaned.length ? cleaned : null;
}

export async function POST(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) {
    return Response.json(
      { error: auth.status === 401 ? "Vuelve a iniciar sesión." : "The Cinema todavía no está configurado." },
      { status: auth.status, headers },
    );
  }
  if (!tmdbConfigured()) {
    return Response.json({ error: "Falta configurar TMDB en Vercel antes de importar historial." }, { status: 503, headers });
  }
  const { db, userId } = auth;

  const access = await loadUserAccess(db);
  if (!access || !can(access, "seerr", "search")) {
    return Response.json({ error: "Tu cuenta no tiene permiso para importar historial en The Cinema." }, { status: 403, headers });
  }

  const rate = checkRateLimit(`cinema:import-letterboxd:${userId}`, { limit: 20, windowMs: 60_000 });
  if (!rate.allowed) {
    return Response.json(
      { error: "Demasiados lotes seguidos. Espera unos segundos antes de continuar." },
      { status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try { body = await request.json(); }
  catch { return Response.json({ error: "Cuerpo JSON inválido." }, { status: 400, headers }); }
  const batch = readBatch(body);
  if (!batch) return Response.json({ error: "Envía entre 1 y 30 títulos válidos por lote." }, { status: 400, headers });

  // Resolve in small concurrent chunks to stay polite with TMDB rate limits.
  const resolved: Record<string, unknown>[] = [];
  const catalogEntries: Record<string, unknown>[] = [];
  for (let i = 0; i < batch.length; i += 5) {
    const chunk = batch.slice(i, i + 5);
    const matches = await Promise.all(chunk.map(async (row) => ({
      row,
      tmdb: await searchTmdbMovie(row.title, row.year).catch(() => null),
    })));
    for (const { row, tmdb } of matches) {
      if (!tmdb) continue;
      resolved.push({
        media_type: "movie",
        tmdb_id: tmdb.tmdb_id,
        title: tmdb.title,
        release_year: tmdb.year ?? row.year,
        rating: row.rating,
        watched_at: row.watchedAt,
      });
      catalogEntries.push({
        media_type: "movie",
        tmdb_id: tmdb.tmdb_id,
        title: tmdb.title,
        release_year: tmdb.year,
        genres: tmdb.genres,
        poster_path: tmdb.poster_path,
        vote_average: tmdb.rating,
        vote_count: tmdb.vote_count,
      });
    }
  }

  if (!resolved.length) return Response.json({ imported: 0, matched: 0 }, { headers });

  const writeKey = oracleWriteKey();
  if (writeKey && catalogEntries.length) {
    await db.rpc("cinema_upsert_catalog", { p_key: writeKey, p_entries: catalogEntries });
  }
  const saved = await db.rpc("cinema_import_watched", { p_rows: resolved });
  if (saved.error) {
    return Response.json({ error: "No se pudo guardar el lote de historial en Supabase." }, { status: 503, headers });
  }
  return Response.json({ imported: Number(saved.data ?? 0), matched: resolved.length }, { headers });
}
