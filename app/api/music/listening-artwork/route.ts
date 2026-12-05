import { can } from "@/lib/access";
import { appleMusicMatch } from "@/lib/muse-catalog";
import { checkRateLimit } from "@/lib/rate-limit";
import { authenticateUser, loadUserAccess } from "@/lib/server-auth";

const headers = { "Cache-Control": "private, no-store" };
const mbid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function boundedParam(params: URLSearchParams, name: string, max = 140): string | null {
  const raw = params.get(name)?.trim();
  if (!raw || raw.length > max) return null;
  return raw;
}

export async function GET(request: Request) {
  const auth = await authenticateUser(request);
  if (!auth.ok) return Response.json(null, { status: auth.status, headers });
  const { db, userId } = auth;

  const params = new URL(request.url).searchParams;
  const rawRecording = params.get("recording")?.trim().toLowerCase() ?? "";
  const recording = rawRecording && mbid.test(rawRecording) ? rawRecording : null;
  const title = boundedParam(params, "title");
  const artist = boundedParam(params, "artist");
  const album = boundedParam(params, "album");

  if (!recording && !(title && artist)) return Response.json(null, { status: 400, headers });

  const access = await loadUserAccess(db);
  if (!access || !can(access, "apple_music", "download")) {
    return Response.json(null, { status: 403, headers });
  }

  const rate = checkRateLimit(`music:listening-artwork:${userId}`, { limit: 45, windowMs: 60_000 });
  if (!rate.allowed) {
    return Response.json(null, {
      status: 429,
      headers: { ...headers, "Retry-After": String(rate.retryAfterSeconds) },
    });
  }

  if (recording) {
    const releaseLookup = new URL("https://api.listenbrainz.org/1/metadata/recording/");
    releaseLookup.search = new URLSearchParams({ recording_mbids: recording, inc: "release" }).toString();
    try {
      const response = await fetch(releaseLookup, {
        redirect: "error",
        signal: AbortSignal.timeout(4000),
        next: { revalidate: 86400 },
      });
      const metadata = response.ok ? await response.json() : null;
      const release = metadata?.[recording]?.release;
      const releaseId = release?.caa_release_mbid;
      const imageId = release?.caa_id;
      if (
        typeof release?.name === "string" &&
        typeof releaseId === "string" &&
        mbid.test(releaseId) &&
        Number.isSafeInteger(imageId) &&
        imageId > 0
      ) {
        return Response.json(
          { album: release.name, artwork: `https://coverartarchive.org/release/${releaseId}/${imageId}-250.jpg` },
          { headers },
        );
      }
    } catch {
      // Fall through to Apple Music catalog lookup when Cover Art Archive is unavailable.
    }
  }

  if (title && artist) {
    try {
      const match = await appleMusicMatch({
        id: recording ?? "00000000-0000-4000-8000-000000000000",
        title,
        artist,
        artists: [],
        album,
        artwork: null,
        duration: null,
        recordingTags: [],
        tags: [],
      });
      if (match?.artwork) {
        return Response.json(
          { album: album ?? title, artwork: match.artwork, matchedByTrack: true },
          { headers },
        );
      }
    } catch {
      // Listening history stays visible when artwork is unavailable.
    }
  }

  return Response.json(null, { headers });
}
