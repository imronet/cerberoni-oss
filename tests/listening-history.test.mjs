import test from "node:test";
import assert from "node:assert/strict";
import { readSpotifyHistory } from "../lib/listening-history.ts";

test("readSpotifyHistory extracts valid music listens and strips BOM and NUL bytes", () => {
  const payload = "\uFEFF" + JSON.stringify([
    {
      ts: "2026-11-20T15:30:00Z",
      ms_played: 185000,
      master_metadata_album_artist_name: "  Daft Punk\u0000 ",
      master_metadata_track_name: "Voyager",
      master_metadata_album_name: "Discovery",
      spotify_track_uri: "spotify:track:7cMFjxhbXBpKyais7K1234",
      incognito_mode: false,
    },
  ]);
  assert.deepEqual(readSpotifyHistory(payload), [
    {
      ended_at: "2026-11-20T15:30:00.000Z",
      artist: "Daft Punk",
      title: "Voyager",
      album: "Discovery",
      spotify_id: "7cMFjxhbXBpKyais7K1234",
      played_ms: 185000,
    },
  ]);
});

test("readSpotifyHistory omits incognito sessions, podcasts, and invalid rows", () => {
  const payload = JSON.stringify([
    {
      ts: "2026-11-20T15:30:00Z",
      ms_played: 180000,
      master_metadata_album_artist_name: "Portishead",
      master_metadata_track_name: "Roads",
      spotify_track_uri: "spotify:track:2sW8fmnISifQHOgnRr0000",
    },
    {
      ts: "2026-11-20T15:35:00Z",
      ms_played: 180000,
      master_metadata_album_artist_name: "Private Artist",
      master_metadata_track_name: "Private Track",
      incognito_mode: true,
    },
    {
      ts: "2026-11-20T15:40:00Z",
      ms_played: 900000,
      episode_name: "Episode 1",
      episode_show_name: "Show",
      spotify_episode_uri: "spotify:episode:123",
    },
    {
      ts: "2026-11-20T15:45:00Z",
      ms_played: 0,
      master_metadata_album_artist_name: "Zero",
      master_metadata_track_name: "Skip",
    },
  ]);
  const rows = readSpotifyHistory(payload);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Roads");
});

test("readSpotifyHistory rejects files that do not match Spotify export structure", () => {
  assert.throws(() => readSpotifyHistory("[]"));
  assert.throws(() => readSpotifyHistory(JSON.stringify([{ title: "not spotify" }])));
});
