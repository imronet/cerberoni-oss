import assert from "node:assert/strict";
import test from "node:test";
import { createAppleMusicCatalog } from "../lib/apple-music-catalog.ts";
import { rankAppleCatalogResults, readAppleCatalogRow, readAppleSearchInput } from "../lib/apple-music-ranking.ts";

const PREVIEW = "https://audio-ssl.itunes.apple.com/itunes-assets/clip.m4a";

function song({ id = 101, albumId = 201, title = "SOMA", artist = "Skrillex", country = "co", album = "Pulse", ...overrides } = {}) {
  return {
    wrapperType: "track", kind: "song", trackId: id, collectionId: albumId, artistId: 42,
    trackName: title, artistName: artist, collectionName: album, isStreamable: true,
    trackViewUrl: `https://music.apple.com/${country}/album/pulse/${albumId}?i=${id}`,
    previewUrl: PREVIEW, ...overrides,
  };
}

function album({ id = 201, title = "SOMA", country = "co", ...overrides } = {}) {
  return {
    wrapperType: "collection", collectionType: "Album", collectionId: id, collectionName: title,
    artistName: "Skrillex", artistId: 42, trackCount: 9,
    collectionViewUrl: `https://music.apple.com/${country}/album/pulse/${id}`, previewUrl: PREVIEW, ...overrides,
  };
}

const rows = (...results) => Response.json({ results });

test("URL fast path uses one fixed lookup by ID and storefront and keeps ?i= intact", async () => {
  const requests = [];
  const search = createAppleMusicCatalog({ fetcher: async (url, init) => {
    requests.push(new URL(url));
    assert.equal(init.redirect, "error");
    assert.equal(init.cache, "no-store");
    return rows(song({ country: "co" }), song({ country: "us", id: 99 }),
      song({ country: "us", trackViewUrl: "https://music.apple.com/us/album/pulse/201?i=999" }), song({ country: "us" }));
  } });
  const url = "https://music.apple.com/us/album/pulse/201?i=101&l=en";
  const result = await search(url);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].origin + requests[0].pathname, "https://itunes.apple.com/lookup");
  assert.deepEqual(Object.fromEntries(requests[0].searchParams), { id: "101", entity: "song", country: "US" });
  assert.equal(result.items[0].appleUrl, url);
  assert.equal(result.items[0].previewUrl, PREVIEW);

  const wrongAlbum = "https://music.apple.com/us/album/pulse/209?i=101";
  assert.deepEqual(await search(wrongAlbum), { status: "empty", items: [], fallbackUrl: wrongAlbum });
});

test("album lookups verify ID and storefront and discard album previews", async () => {
  const search = createAppleMusicCatalog({ fetcher: async (url) => {
    assert.equal(new URL(url).searchParams.get("entity"), "album");
    return rows(album({ country: "gb", id: 999 }), album(), album({ country: "gb" }));
  } });
  const url = "https://music.apple.com/gb/album/soma/201";
  const result = await search(url);
  assert.equal(result.items[0].appleUrl, url);
  assert.equal(result.items[0].kind, "album");
  assert.equal(result.items[0].previewUrl, undefined);
});

test("invalid URL-shaped inputs do not call Apple", async () => {
  let calls = 0;
  const search = createAppleMusicCatalog({ fetcher: async () => { calls++; return rows(); } });
  for (const input of ["https://evil.example/co/song/123", "music.apple.com/co/song/1", "http://music.apple.com/co/song/1",
    "https://music.apple.com/co/artist/example/1", "https://music.apple.com/co/album/a/1?i=abc",
    "https://music.apple.com/co/album/a/1?i=2&i=3", "See https://example.com", "https://music.apple.com/co/song/1?i=2", " "]) {
    assert.equal((await search(input)).status, "invalid_input", input);
  }
  assert.equal(calls, 0);
});

test("text search uses CO, bounded parallel legs, explicit entities and RFC 3986 encoding", async () => {
  const requests = [];
  const search = createAppleMusicCatalog({ fetcher: async (url) => { requests.push(url); return rows(); } });
  await search("Quiero Fred again.. - & Me!");
  assert.equal(requests.length, 2);
  for (const url of requests) {
    assert.match(url, /term=Fred%20again\.\.%20-%20%26%20Me%21/);
    assert.doesNotMatch(url, /\+/);
    assert.match(url, /country=CO/);
    assert.match(url, /limit=12/);
  }
  await search("Please find the album SOMA by Skrillex");
  assert.equal(requests.length, 3);
  assert.equal(new URL(requests.at(-1)).searchParams.get("entity"), "album");
  assert.deepEqual(readAppleSearchInput("Quiero escuchar la canción SOMA de Skrillex"), { kind: "text", term: "SOMA de Skrillex", entity: "song" });
  assert.equal(readAppleSearchInput("a".repeat(300)).term.length, 160);
});

test("ranking prioritizes exact ES and EN matches, penalizes noise, and honors requested versions", () => {
  const input = [
    song({ id: 8, title: "SOMA", artist: "Skrilléx" }),
    song({ id: 7, title: "SOMA", artist: "Skrillex", album: "Top Compilation" }),
    song({ id: 3, title: "SOMA", artist: "Other" }),
    song({ id: 4, title: "SOMA (Live)" }),
    song({ id: 5, title: "SOMA (Karaoke)" }),
    song({ id: 6, title: "SOMA (DJ Mix)" }),
    song({ id: 9, title: "Something different", artist: "Another" }),
  ].map((row) => readAppleCatalogRow(row, "song", "co"));
  const rank = (query) => rankAppleCatalogResults(readAppleSearchInput(query), input).map((card) => card.appleId);
  assert.equal(rank("Quiero Skrillex - SOMA")[0], "8");
  assert.equal(rank("Find the song SOMA by Skrillex")[0], "8");
  assert.equal(rank("Busca la canción SOMA de Skrillex")[0], "8");
  assert.ok(!rank("SOMA").includes("7"));
  assert.ok(!rank("SOMA").includes("4"));
  assert.equal(rank("Skrillex SOMA Live")[0], "4");
  assert.equal(rank("Skrillex SOMA Karaoke")[0], "5");
  assert.equal(rank("Skrillex SOMA DJ Mix")[0], "6");
  assert.deepEqual(rank("Three completely unrelated tokens"), []);
});

test("deduplication, country filtering and deterministic sorting cap results at four", async () => {
  const candidate = (id) => song({ id, title: `SOMA Session ${id}` });
  const candidates = [candidate(102), candidate(102), candidate(104),
    candidate(103), candidate(101), candidate(105), song({ id: 1, country: "us" })];
  const makeSearch = (values) => createAppleMusicCatalog({ fetcher: async () => rows(...values) });
  const query = "Find the song SOMA";
  const a = await makeSearch(candidates)(query);
  const b = await makeSearch([...candidates].reverse())(query);
  assert.deepEqual(a, b);
  assert.deepEqual(a.items.map((item) => item.appleId), ["101", "102", "103", "104"]);
});

test("same-title Soda Stereo reissues collapse across normalized punctuation and accents, preserving requested versions", () => {
  const variants = [
    song({ id: 1, title: "Un Millón de Años Luz", artist: "Soda Stereo", album: "Dynamo" }),
    song({ id: 2, title: "Un Millon de Anos Luz!", artist: "Soda Stereo.", album: "Reissue" }),
    song({ id: 3, title: "Un Millón de Años Luz", artist: "Soda Stereo", album: "Compilation" }),
    song({ id: 4, title: "Un Millon de Anos Luz", artist: "Soda Stereo", album: "Dynamo Remastered" }),
    song({ id: 5, title: "Un Millón de Años Luz (En Vivo)", artist: "Soda Stereo" }),
    song({ id: 6, title: "Un Millón de Años Luz (Remix)", artist: "Soda Stereo" }),
    song({ id: 7, title: "Un Millón de Años Luz (Acústica)", artist: "Soda Stereo" }),
  ].map((row) => readAppleCatalogRow(row, "song", "co"));
  const rank = (query) => rankAppleCatalogResults(readAppleSearchInput(query), variants).map((card) => card.appleId);
  assert.deepEqual(rank("buscame un millon de anos luz, de soda stereo"), ["1"]);
  assert.equal(rank("Un Millón de Años Luz en vivo Soda Stereo")[0], "5");
  assert.equal(rank("Un Millón de Años Luz remix Soda Stereo")[0], "6");
  assert.equal(rank("Un Millón de Años Luz acústica Soda Stereo")[0], "7");
});

test("terse artist and title searches rank a collaboration on a label compilation and collapse its reissue", async () => {
  const search = createAppleMusicCatalog({ fetcher: async (value) => {
    const entity = new URL(value).searchParams.get("entity");
    return entity === "album" ? rows(album({ title: "VIPs Remixes" })) : rows(
      song({ id: 104, title: "VIPs Remix" }),
      song({ id: 102, title: "VIPs!", artist: "Skrillex & MUST DIE", album: "OWSLA Worldwide Broadcast Compilation" }),
      song({ id: 101, title: "VIPs", artist: "Skrillex & MUST DIE!", album: "OWSLA Worldwide Broadcast" }),
      song({ id: 103, title: "VIPs", artist: "MUST DIE!" }),
    );
  } });
  for (const query of ["Skrillex VIPs", "Skrillex - VIPs", "VIPs Skrillex"]) {
    const result = await search(query);
    assert.equal(result.items[0].appleId, "101");
    assert.equal(result.items[0].previewUrl, PREVIEW);
    assert.ok(!result.items.some(({ appleId }) => appleId === "102"));
  }

  const compilationOnly = createAppleMusicCatalog({ fetcher: async () => rows(
    song({ id: 104, title: "VIPs Remixes" }),
    song({ id: 102, title: "VIPs", artist: "Skrillex & MUST DIE!", album: "OWSLA Worldwide Broadcast Compilation" }),
  ) });
  assert.equal((await compilationOnly("song Skrillex VIPs")).items[0].appleId, "102");
});

test("an oversized upstream result still has only twelve candidates per leg", async () => {
  const search = createAppleMusicCatalog({ fetcher: async () => rows(
    ...Array.from({ length: 12 }, (_, id) => song({ id, title: "Unrelated", artist: "Other" })),
    song(),
  ) });
  assert.deepEqual(await search("song SOMA"), { status: "empty", items: [] });
});

test("partial legs survive and transient outcomes are not cached", async () => {
  let calls = 0;
  const search = createAppleMusicCatalog({ fetcher: async (url) => {
    calls++;
    return new URL(url).searchParams.get("entity") === "song" ? rows(song()) : new Response("", { status: 429 });
  } });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await search("SOMA");
    assert.equal(result.status, "ok");
    assert.equal(result.items.length, 1);
  }
  assert.equal(calls, 4);
});

test("upstream 403, 429, redirect, and timeout allow fallback while caller abort propagates", async () => {
  const url = "https://music.apple.com/co/song/soma/101";
  for (const status of [403, 429, 302]) {
    const search = createAppleMusicCatalog({ fetcher: async () => new Response("", { status }) });
    assert.deepEqual(await search(url), { status: "catalog_unavailable", items: [], fallbackUrl: url });
  }
  const followed = rows(song());
  Object.defineProperty(followed, "redirected", { value: true });
  assert.equal((await createAppleMusicCatalog({ fetcher: async () => followed })(url)).status, "catalog_unavailable");

  const deadline = new AbortController();
  const external = new AbortController();
  const waitForAbort = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const search = createAppleMusicCatalog({ fetcher: waitForAbort, timeoutSignal: () => deadline.signal });
  const pending = search("SOMA");
  deadline.abort(new DOMException("Deadline", "TimeoutError"));
  assert.equal((await pending).status, "catalog_unavailable");
  const separate = createAppleMusicCatalog({ fetcher: waitForAbort });
  const cancelled = separate(url, external.signal);
  external.abort();
  await assert.rejects(cancelled, { name: "AbortError" });
  await assert.rejects(separate(url, external.signal), { name: "AbortError" });
});

test("successful text results use a five-minute normalized cache and separate entity keys", async () => {
  let calls = 0;
  let clock = 0;
  const search = createAppleMusicCatalog({ now: () => clock, fetcher: async (url) => {
    calls++;
    return new URL(url).searchParams.get("entity") === "song" ? rows(song()) : rows(album());
  } });
  const first = await search("   SOMA   ");
  first.items[0].title = "changed by caller";
  clock = 299_999;
  assert.equal((await search("sóma")).items[0].title, "SOMA");
  assert.equal(calls, 2);
  await search("song soma");
  assert.equal(calls, 3);
  clock = 300_000;
  await search("soma");
  assert.equal(calls, 5);
});
