import test from "node:test";
import assert from "node:assert/strict";
import { formatPersonalReason, readPooledCandidates } from "../lib/muse-profile.ts";

test("formatPersonalReason produces natural Spanish explanations without provider debug jargon", () => {
  const seedReason = formatPersonalReason({
    mode: "mix",
    seed: { id: "s1", name: "Portishead", tier: "recent" },
    sameArtistAsSeed: false,
    known: false,
    sharedTag: "trip hop",
  });
  assert.equal(seedReason, "Afín a Portishead (tu rotación reciente) · comparte «trip hop».");
  assert.ok(!seedReason.toLowerCase().includes("listenbrainz"));

  const deepReason = formatPersonalReason({
    mode: "deep",
    sameArtistAsSeed: false,
    known: false,
    sharedTag: "ambient",
    popularity: 420,
  });
  assert.equal(deepReason, "Joya poco conocida · «ambient» (420 escuchas).");
});

test("readPooledCandidates keeps only valid MusicBrainz UUID entries with safe artwork", () => {
  const raw = [
    { id: "11111111-1111-4111-8111-111111111111", title: "A", artist: "One", album: null, artwork: null, duration: 200000, reason: "R1", origin: "curated", known: false },
    { id: "22222222-2222-4222-8222-222222222222", title: "B", artist: "Two", album: "Alb", artwork: "https://evil.example/a.jpg", duration: 210000, reason: "R2" },
    { id: "not-a-uuid", title: "Bad", artist: "Bad", album: null, artwork: null, duration: 1000, reason: "R4" },
  ];
  const pool = readPooledCandidates(raw);
  assert.equal(pool.length, 2);
  assert.equal(pool[1].artwork, null);
});
