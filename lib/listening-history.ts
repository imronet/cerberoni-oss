export const SPOTIFY_MAX_FILE_BYTES = 32 * 1024 ** 2;
export const SPOTIFY_MAX_TOTAL_BYTES = 256 * 1024 ** 2;
export const SPOTIFY_MAX_ROWS = 500_000;
export const SPOTIFY_IMPORT_BATCH = 500;

export type SpotifyListen = {
  ended_at: string;
  artist: string;
  title: string;
  album: string | null;
  spotify_id: string | null;
  played_ms: number;
};

export type ListeningSummary = {
  artists: { artist: string; plays: number }[];
  recent: {
    id: string; listened_at: string; artist: string; title: string;
    album: string | null; service: string | null; recording_mbid?: string | null;
  }[];
  days?: { date: string; plays: number }[];
};

export const serviceLabels: Record<string, string> = { spotify: "Spotify", apple_music: "Apple Music" };

function readText(value: unknown): string {
  return typeof value === "string" ? value.replace(/\u0000/g, "").trim().slice(0, 250) : "";
}

// Keep only the fields The Muse uses before sending any rows to Supabase.
export function readSpotifyHistory(text: string): SpotifyListen[] {
  const data: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
  if (!Array.isArray(data) || !data.some((row) => row && typeof row === "object" && "ts" in row &&
    "ms_played" in row && ("spotify_track_uri" in row || "master_metadata_track_name" in row))) {
    throw new Error("El archivo no parece un JSON de Extended streaming history de Spotify.");
  }

  return data.flatMap((row) => {
    if (!row || typeof row !== "object" || row.incognito_mode === true || row.episode_name || row.episode_show_name || row.spotify_episode_uri ||
        typeof row.ts !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(row.ts) ||
        !Number.isSafeInteger(row.ms_played) || row.ms_played < 1 || row.ms_played > 86_400_000) return [];
    const ended = Date.parse(row.ts);
    const artist = readText(row.master_metadata_album_artist_name);
    const title = readText(row.master_metadata_track_name);
    if (!title || !artist || !Number.isFinite(ended) || ended < Date.UTC(2002, 9, 4) || ended > Date.now() + 86_400_000) return [];
    const spotify = typeof row.spotify_track_uri === "string" ? /^spotify:track:([A-Za-z0-9]{22})$/.exec(row.spotify_track_uri) : null;
    return [{
      ended_at: new Date(ended).toISOString(), artist, title, album: readText(row.master_metadata_album_name) || null,
      spotify_id: spotify?.[1] ?? null, played_ms: row.ms_played,
    }];
  });
}
