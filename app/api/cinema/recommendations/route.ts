import { can } from "@/lib/access";
import { tmdbConfigured } from "@/lib/cinema-catalog";
import { cinemaCurationConfig } from "@/lib/cinema-curation";
import { CinemaDiscoveryError, recommendCinema } from "@/lib/cinema-discovery";
import { readCinemaDiscoveryRequest, type CinemaDiscoveryMetrics } from "@/lib/cinema-profile";
import { oracleReporter, type OracleUsage } from "@/lib/oracle";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

export const maxDuration = 45;
const headers = { "Cache-Control": "private, no-store" };

export async function POST(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) {
    return Response.json(
      { error: auth.status === 401 ? "Vuelve a iniciar sesión." : "The Cinema todavía no está configurado." },
      { status: auth.status, headers },
    );
  }
  const { db } = auth;
  const params = new URL(request.url).searchParams;
  const engine = params.get("engine") ?? "quick";
  const query = (engine === "quick" || engine === "curated") &&
    readCinemaDiscoveryRequest({ mode: params.get("mode") ?? "mix", kind: params.get("kind") ?? "all" });
  if (!query) return Response.json({ error: "Parámetros de descubrimiento inválidos." }, { status: 400, headers });

  if (query.mode !== "library" && !tmdbConfigured()) {
    return Response.json({ configured: false, error: "Falta configurar TMDB_READ_ACCESS_TOKEN o TMDB_API_KEY en Vercel." }, { status: 200, headers });
  }

  const config = cinemaCurationConfig();
  const availability = async () => {
    const { data, error } = await db.rpc("cinema_discovery_status", { p_daily_limit: config?.dailyLimit ?? 30 });
    return error ? null : data;
  };

  try {
    const access = await loadUserAccess(db);
    if (!access || !can(access, "seerr", "search")) {
      return Response.json({ error: "Tu cuenta no tiene acceso a The Cinema." }, { status: 403, headers });
    }
    const pilot = Boolean(config && access.is_admin);
    if (engine === "curated" && !pilot) {
      return Response.json({ error: "Curated Discovery solo está habilitado para cuentas administradoras." }, { status: 403, headers });
    }

    let usage: OracleUsage | undefined;
    const start = performance.now();
    const result = await recommendCinema(db, query, {
      refresh: params.get("refresh") === "true",
      curator: pilot && engine === "curated" ? config ?? undefined : undefined,
      onUsage: (counts) => { usage = counts; },
      report: oracleReporter(db),
    });

    const metrics: CinemaDiscoveryMetrics = {
      elapsedMs: Math.round(performance.now() - start),
      titles: result.items.length,
      ...(usage ? { usage } : {}),
    };

    return Response.json(
      { ...result, configured: true, pilot, availability: await availability(), ...(pilot ? { metrics } : {}) },
      { headers },
    );
  } catch (error) {
    if (error instanceof CinemaDiscoveryError) {
      return Response.json(
        { error: error.message, configured: true, ...(error.status === 429 ? { availability: await availability() } : {}) },
        { headers, status: error.status },
      );
    }
    return Response.json({ error: "No se pudo consultar el catálogo de cine. Inténtalo de nuevo en un momento." }, { status: 503, headers });
  }
}
