import { can } from "@/lib/access";
import { searchAppleMusicCatalog } from "@/lib/apple-music-catalog";
import { readAppleSearchInput } from "@/lib/apple-music-ranking";
import type { MusicMetadata } from "@/lib/music";
import { checkRateLimit } from "@/lib/rate-limit";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

const headers = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) return Response.json({ metadata: null }, { status: auth.status, headers });
  const { db, userId } = auth;

  const input = readAppleSearchInput(new URL(request.url).searchParams.get("url"));
  if (input?.kind !== "url") return Response.json({ metadata: null }, { status: 400, headers });

  const access = await loadUserAccess(db);
  if (!access || !can(access, "apple_music", "download")) {
    return Response.json({ metadata: null }, { status: 403, headers });
  }

  const rate = checkRateLimit(`music:metadata:${userId}`, { limit: 30, windowMs: 60_000 });
  if (!rate.allowed) {
    return Response.json(
      { metadata: null },
      { status: 429, headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) } },
    );
  }

  let metadata: MusicMetadata | null = null;
  try {
    const result = await searchAppleMusicCatalog(input.url, request.signal);
    const item = result.items[0];
    if (item) {
      const { title, artist, artwork, previewUrl } = item;
      metadata = { title, artist, artwork, ...(previewUrl ? { previewUrl } : {}) };
    }
  } catch {
    // The Apple Music link stays usable if its catalog entry cannot be loaded.
  }
  return Response.json({ metadata }, { headers });
}
