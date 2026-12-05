import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try { return nextResolve(specifier, context); }
    catch (error) {
      if ((specifier.startsWith("./") || specifier.startsWith("../")) && !/\.[a-z]+$/i.test(specifier)) {
        return nextResolve(`${specifier}.ts`, context);
      }
      throw error;
    }
  },
});

const { appleMusicSearchTerms, cleanTrackTitle, matchAppleMusic } = await import("../lib/muse-catalog.ts");

function baseTrack(overrides = {}) {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    title: "Lullaby",
    artist: "The Cure",
    artists: [],
    album: "Disintegration",
    artwork: null,
    duration: 249000,
    recordingTags: [],
    tags: [],
    ...overrides,
  };
}

function appleSong(overrides = {}) {
  const trackId = overrides.trackId ?? 1001;
  const collectionId = overrides.collectionId ?? 2001;
  return {
    kind: "song",
    isStreamable: true,
    trackId,
    collectionId,
    trackName: "Lullaby",
    artistName: "The Cure",
    collectionName: "Disintegration",
    trackTimeMillis: 249500,
    trackViewUrl: `https://music.apple.com/co/album/lullaby/${collectionId}?i=${trackId}`,
    artworkUrl100: "https://is1-ssl.mzstatic.com/image/thumb/Music/v4/aa/bb/cc/100x100bb.jpg",
    previewUrl: "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/v4/aa/bb/cc/sample.m4a",
    ...overrides,
  };
}

test("cleanTrackTitle strips remaster, single, radio edit, and featuring suffixes", () => {
  assert.equal(cleanTrackTitle("Lullaby (2010 Remaster)"), "Lullaby");
  assert.equal(cleanTrackTitle("Lullaby - Single Version"), "Lullaby");
  assert.equal(cleanTrackTitle("Lullaby (feat. Guest) (Remastered)"), "Lullaby");
  assert.equal(cleanTrackTitle("Lullaby (Acoustic)"), "Lullaby (Acoustic)");
});

test("matchAppleMusic resolves noisy remaster titles and prefers sameAlbum with previewUrl over duplicates", () => {
  const track = baseTrack({ title: "Lullaby", album: "Disintegration (Deluxe Edition)" });
  const results = [
    appleSong({
      trackId: 1002,
      collectionId: 2002,
      trackName: "Lullaby (2010 Remaster)",
      collectionName: "Greatest Hits",
      previewUrl: undefined,
    }),
    appleSong({
      trackId: 1001,
      collectionId: 2001,
      trackName: "Lullaby (Remastered)",
      collectionName: "Disintegration",
    }),
  ];
  const matched = matchAppleMusic(results, track);
  assert.ok(matched);
  assert.equal(matched.sameAlbum, true);
  assert.match(matched.url, /2001\?i=1001/);
  assert.equal(matched.previewUrl, "https://audio-ssl.itunes.apple.com/itunes-assets/AudioPreview/v4/aa/bb/cc/sample.m4a");
});

test("matchAppleMusic resolves when multiple releases exist without exact album match, preferring previewUrl", () => {
  const track = baseTrack({ album: null });
  const results = [
    appleSong({ trackId: 1002, collectionId: 2002, collectionName: "Galore", previewUrl: undefined }),
    appleSong({ trackId: 1003, collectionId: 2003, collectionName: "Standing on a Beach" }),
  ];
  const matched = matchAppleMusic(results, track);
  assert.ok(matched);
  assert.match(matched.url, /2003\?i=1003/);
  assert.ok(matched.previewUrl);
});

test("matchAppleMusic resolves when source duration is missing and when collaborators differ in format", () => {
  const track = baseTrack({
    title: "Lullaby",
    artist: "Sigala & Paloma Faith",
    album: null,
    duration: null,
  });
  const results = [
    appleSong({
      trackId: 5001,
      collectionId: 6001,
      trackName: "Lullaby (feat. Paloma Faith)",
      artistName: "Sigala",
      collectionName: "Brighter Days",
      trackViewUrl: "https://music.apple.com/co/album/lullaby/6001?i=5001",
    }),
  ];
  const matched = matchAppleMusic(results, track);
  assert.ok(matched);
  assert.match(matched.url, /6001\?i=5001/);
});

test("matchAppleMusic rejects karaoke, cover, and live editions for studio tracks", () => {
  const track = baseTrack();
  const results = [
    appleSong({ trackId: 9001, trackName: "Lullaby (Live)", collectionName: "In Concert" }),
    appleSong({ trackId: 9002, trackName: "Lullaby (Karaoke Version)", collectionName: "Karaoke Hits" }),
  ];
  assert.equal(matchAppleMusic(results, track), null);
});

test("matchAppleMusic and appleMusicSearchTerms normalize & collaborators and match reversed collaborator credits", () => {
  const track = baseTrack({
    title: "Flight",
    artist: "Tristam & Braken",
    album: "Monstercat 012 - Aftermath",
    duration: 219000,
  });

  assert.deepEqual(appleMusicSearchTerms(track), [
    "Tristam Braken Flight",
    "Tristam Flight",
    "Braken Flight",
  ]);

  const reversedResults = [
    appleSong({
      trackId: 7001,
      collectionId: 8001,
      trackName: "Flight",
      artistName: "Braken & Tristam",
      collectionName: "Flight - Single",
      trackTimeMillis: 226000,
      trackViewUrl: "https://music.apple.com/co/album/flight/8001?i=7001",
    }),
  ];
  const matched = matchAppleMusic(reversedResults, track);
  assert.ok(matched);
  assert.match(matched.url, /8001\?i=7001/);

  const singleCredit = [
    appleSong({
      trackId: 7002,
      collectionId: 8002,
      trackName: "Flight (feat. Braken)",
      artistName: "Tristam",
      collectionName: "Flight - Single",
      trackTimeMillis: 220000,
      trackViewUrl: "https://music.apple.com/co/album/flight/8002?i=7002",
    }),
  ];
  const matchedFeat = matchAppleMusic(singleCredit, track);
  assert.ok(matchedFeat);
  assert.match(matchedFeat.url, /8002\?i=7002/);
});
