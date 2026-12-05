import { can } from "@/lib/access";
import { curationConfig } from "@/lib/muse-curation";
import { DiscoveryError, recommend } from "@/lib/muse-discovery";
import { readDiscoveryRequest, type DiscoveryMetrics } from "@/lib/muse-recommendations";
import { oracleReporter, type OracleUsage } from "@/lib/oracle";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

export const maxDuration = 55;
const headers = { "Cache-Control": "private, no-store" };

export async function POST(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) {
    return Response.json(
      { error: auth.status === 401 ? "Vuelve a iniciar sesión." : "The Muse todavía no está configurado." },
      { status: auth.status, headers },
    );
  }
  const { db } = auth;
  const params = new URL(request.url).searchParams;
  const engine = params.get("engine") ?? "quick";
  const query = (engine === "quick" || engine === "curated") &&
    readDiscoveryRequest({ mode: params.get("mode") ?? "mix" });
  if (!query) return Response.json({ error: "Modo de descubrimiento inválido." }, { status: 400, headers });
  const config = curationConfig();
  const availability = async () => {
    const { data, error } = await db.rpc("muse_discovery_status", { p_daily_limit: config?.dailyLimit ?? 30 });
    return error ? null : data;
  };
  try {
    let pilot = false;
    if (config) {
      const access = await loadUserAccess(db);
      pilot = Boolean(access && access.is_admin && can(access, "apple_music", "download"));
    }
    if (engine === "curated" && !pilot) {
      return Response.json({ error: "La comparación todavía no está habilitada para esta cuenta." }, { status: 403, headers });
    }
    let usage: OracleUsage | undefined;
    const start = performance.now();
    const result = await recommend(db, query, {
      refresh: params.get("refresh") === "true",
      curator: pilot && engine === "curated" ? config ?? undefined : undefined,
      onUsage: (counts) => { usage = counts; },
      report: oracleReporter(db),
      verifyCache: pilot,
    });
    const metrics: DiscoveryMetrics = {
      elapsedMs: Math.round(performance.now() - start),
      recordings: result.items.length,
      artists: new Set(result.items.map(({ artist }) => artist.toLowerCase())).size,
      verified: result.items.filter(({ appleUrl }) => appleUrl).length,
      newArtists: result.newArtists,
      ...(usage ? { usage } : {}),
    };
    return Response.json({ ...result, pilot, availability: await availability(), ...(pilot ? { metrics } : {}) }, { headers });
  } catch (error) {
    if (error instanceof DiscoveryError) return Response.json({ error: error.message,
      ...(error.status === 429 ? { availability: await availability() } : {}) }, { headers, status: error.status });
    return Response.json({ error: "El catálogo de The Muse no respondió. Inténtalo de nuevo en un momento." }, { status: 503, headers });
  }
}
