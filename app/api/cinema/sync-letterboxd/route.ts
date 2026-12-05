import { can } from "@/lib/access";
import { fetchTitleDetails, tmdbConfigured } from "@/lib/cinema-catalog";
import { fetchLetterboxdRss, parseLetterboxdRss, parseLetterboxdUsername } from "@/lib/letterboxd-rss";
import { oracleWriteKey } from "@/lib/oracle";
import { checkRateLimit } from "@/lib/rate-limit";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

export const maxDuration = 45;
const headers = { "Cache-Control": "private, no-store" };

type FeedRow = { username: string; role: "self" | "follow"; last_sync_at: string | null };

export async function POST(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) {
    return Response.json(
      { error: auth.status === 401 ? "Vuelve a iniciar sesión." : "The Cinema todavía no está configurado." },
      { status: auth.status, headers },
    );
  }
  const { db, userId } = auth;

  const access = await loadUserAccess(db);
  if (!access || !can(access, "seerr", "search")) {
    return Response.json({ error: "Tu cuenta no tiene acceso a The Cinema." }, { status: 403, headers });
  }

  const rate = checkRateLimit(`cinema:sync-letterboxd:${userId}`, { limit: 10, windowMs: 60_000 });
  if (!rate.allowed) {
    return Response.json(
      { error: "Demasiadas sincronizaciones seguidas. Inténtalo en un minuto." },
      { status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let requestedUser: string | null = null;
  try {
    const body = await request.json();
    if (body && typeof body === "object" && typeof (body as { username?: unknown }).username === "string") {
      requestedUser = parseLetterboxdUsername((body as { username: string }).username);
    }
  } catch { /* Empty body syncs all active feeds. */ }

  const settingsRes = await db.rpc("cinema_letterboxd_settings");
  if (settingsRes.error?.code === "PGRST202") {
    return Response.json({ error: "Falta aplicar la migración de feeds de Letterboxd en Supabase." }, { status: 503, headers });
  }
  if (settingsRes.error) {
    return Response.json({ error: "No se pudieron consultar los feeds de Letterboxd." }, { status: 503, headers });
  }

  const allFeeds = ((settingsRes.data as { feeds?: FeedRow[] } | null)?.feeds ?? []) as FeedRow[];
  const targets = requestedUser ? allFeeds.filter((f) => f.username === requestedUser) : allFeeds;
  if (!targets.length) {
    return Response.json({ synced: 0, entries: 0, settings: settingsRes.data }, { headers });
  }

  let totalEntries = 0;
  let syncedCount = 0;
  const newTmdbIds = new Set<number>();
  const errors: Record<string, string> = {};

  // Sync in small batches of 4 to stay polite with Letterboxd RSS endpoints.
  for (let i = 0; i < targets.length; i += 4) {
    const chunk = targets.slice(i, i + 4);
    await Promise.all(chunk.map(async (feed) => {
      try {
        const xml = await fetchLetterboxdRss(feed.username, { signal: request.signal });
        const items = parseLetterboxdRss(xml, 50);
        const saved = await db.rpc("cinema_save_letterboxd_sync", {
          p_username: feed.username,
          p_entries: items,
          p_error: null,
        });
        if (saved.error) throw new Error("No se pudo guardar en Supabase.");
        totalEntries += Number(saved.data ?? 0);
        syncedCount++;
        for (const item of items.slice(0, 6)) newTmdbIds.add(item.tmdb_id);
      } catch (reason) {
        const msg = reason instanceof Error ? reason.message : "No se pudo leer el RSS.";
        errors[feed.username] = msg;
        await db.rpc("cinema_save_letterboxd_sync", {
          p_username: feed.username,
          p_entries: [],
          p_error: msg,
        });
      }
    }));
  }

  // Opportunistically hydrate posters/genres for a few freshly synced movies so cards render rich artwork immediately.
  if (tmdbConfigured() && newTmdbIds.size > 0) {
    const toHydrate = [...newTmdbIds].slice(0, 8);
    const details = await Promise.all(toHydrate.map((id) => fetchTitleDetails("movie", id).catch(() => null)));
    const catalogEntries = details.flatMap((title) => title ? [{
      media_type: title.media_type,
      tmdb_id: title.tmdb_id,
      title: title.title,
      creator: title.creator,
      release_year: title.year,
      genres: title.genres,
      keywords: title.keywords,
      poster_path: title.poster_path,
      vote_average: title.rating,
      vote_count: title.vote_count,
    }] : []);
    const writeKey = oracleWriteKey();
    if (writeKey && catalogEntries.length) {
      await db.rpc("cinema_upsert_catalog", { p_key: writeKey, p_entries: catalogEntries });
    }
  }

  const updated = await db.rpc("cinema_letterboxd_settings");
  return Response.json(
    { synced: syncedCount, entries: totalEntries, errors, settings: updated.error ? settingsRes.data : updated.data },
    { headers },
  );
}
