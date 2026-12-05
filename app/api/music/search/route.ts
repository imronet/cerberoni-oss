import { can } from "@/lib/access";
import { searchAppleMusicCatalog } from "@/lib/apple-music-catalog";
import { appleRow, readAppleSearchInput } from "@/lib/apple-music-ranking";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

const headers = { "Cache-Control": "private, no-store" };

function fail(status: number, code: string) {
  return Response.json({ status: code, items: [] }, { status, headers });
}

export async function POST(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) return fail(auth.status, auth.status === 401 ? "unauthenticated" : "search_unavailable");
  const { db } = auth;
  const access = await loadUserAccess(db);
  if (!access || !can(access, "apple_music", "download")) return fail(403, "forbidden");

  const body = appleRow(await request.json().catch(() => null));
  if (!readAppleSearchInput(body?.query)) return fail(400, "invalid_input");
  const { error } = await db.rpc("muse_reserve_catalog_search").abortSignal(request.signal);
  if (error?.code === "PT429") return fail(429, "quota_exceeded");
  if (error?.code === "42501") return fail(403, "forbidden");
  if (error) return fail(503, "search_unavailable");

  const result = await searchAppleMusicCatalog(body?.query, request.signal);
  return Response.json(result, { status: result.status === "catalog_unavailable" ? 503 : 200, headers });
}
