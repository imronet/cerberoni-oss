import test from "node:test";
import assert from "node:assert/strict";
import {
  appleArtwork,
  applePreviewUrl,
  conflictsWithLossless,
  isMusicLink,
  musicCatalogItem,
  musicFavoriteUrl,
  musicQueueCanFit,
  musicTitle,
  validMusicFormats,
} from "../lib/music.ts";
import { readDiscoveryRequest, readDiscoveryResult } from "../lib/muse-recommendations.ts";

test("lossless formats ALAC and FLAC are mutually exclusive", () => {
  assert.equal(conflictsWithLossless(["alac"], "flac"), true);
  assert.equal(conflictsWithLossless(["flac"], "alac"), true);
  assert.equal(conflictsWithLossless(["mp3", "atmos"], "flac"), false);
  assert.equal(validMusicFormats(["mp3", "flac", "atmos"]), true);
  assert.equal(validMusicFormats(["alac", "flac"]), false);
  assert.equal(validMusicFormats([]), false);
  assert.equal(validMusicFormats(["mp3", "mp3"]), false);
  assert.equal(validMusicFormats(["aac"]), false);
});

test("Apple Music links parse canonical song and album catalog identities", () => {
  const albumSong = "https://music.apple.com/co/album/example-album/123456?i=987654&l=es-MX";
  const albumOnly = "https://music.apple.com/us/album/example-album/123456";
  assert.equal(isMusicLink(albumSong), true);
  assert.equal(isMusicLink("http://music.apple.com/co/song/123"), false);
  assert.equal(isMusicLink("https://evil.example/co/song/123"), false);
  assert.deepEqual(musicCatalogItem(albumSong), { country: "co", id: "987654", song: true });
  assert.deepEqual(musicCatalogItem(albumOnly), { country: "us", id: "123456", song: false });
  assert.equal(musicFavoriteUrl(albumSong), "https://music.apple.com/co/song/987654");
  assert.equal(musicFavoriteUrl(albumOnly), "https://music.apple.com/us/album/123456");
  assert.equal(musicTitle(albumOnly), "example album");
});

test("musicQueueCanFit enforces per-account and global queue caps", () => {
  const now = "2026-11-27T00:00:00.000Z";
  assert.equal(musicQueueCanFit({ now, ready: [], active: 0, totalActive: 0 }, 1), true);
  assert.equal(musicQueueCanFit({ now, ready: [], active: 2, totalActive: 2 }, 1), false);
  assert.equal(musicQueueCanFit({ now, ready: [], active: 0, totalActive: 0 }, 5), true);
  assert.equal(musicQueueCanFit({ now, ready: [], active: 1, totalActive: 1 }, 5), false);
  assert.equal(musicQueueCanFit({ now, ready: [], active: 0, totalActive: 8 }, 3), false);
});

test("appleArtwork upgrades only verified Apple CDN thumbnails", () => {
  assert.equal(
    appleArtwork("https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/aa/bb/cc/100x100bb.jpg"),
    "https://is1-ssl.mzstatic.com/image/thumb/Music126/v4/aa/bb/cc/320x320bb.jpg",
  );
  assert.equal(appleArtwork("https://example.com/100x100bb.jpg"), null);
  assert.equal(appleArtwork(null), null);
});

test("Apple artwork supports alternate thumbnail sizes, formats, and Apple CDN subdomains", () => {
  const cdn = "https://is2.mzstatic.com/image/thumb/Music126/v4/aa/bb/cc";
  assert.equal(appleArtwork(`${cdn}/60x60bb.jpg`), `${cdn}/320x320bb.jpg`);
  assert.equal(appleArtwork(`${cdn}/100x100bb.png`), `${cdn}/320x320bb.png`);
  assert.equal(appleArtwork(`${cdn}/320x320bb.png`), `${cdn}/320x320bb.png`);
  for (const url of [
    `${cdn}/100x100bb.svg`,
    `${cdn}/100x100bb.png?redirect=1`,
    `${cdn.replace("is2", "user@is2")}/100x100bb.png`,
    `${cdn.replace(".com/", ".com.evil.example/")}/100x100bb.png`,
    `${cdn.replace(".com/", ".com:8443/")}/100x100bb.png`,
    "https://is2.mzstatic.com/image/thumb/%2e%2e/path/100x100bb.png",
  ]) assert.equal(appleArtwork(url), null, url);
});

const previewUrl = "https://audio-ssl.itunes.apple.com/itunes-assets/example.m4a";

test("audio previews require HTTPS and the exact Apple audio host", () => {
  assert.equal(applePreviewUrl(previewUrl), previewUrl);
  const defaultPort = previewUrl.replace(".com/", ".com:443/");
  assert.equal(applePreviewUrl(defaultPort), defaultPort);
  for (const url of [
    previewUrl.replace("https:", "http:"),
    previewUrl.replace(".com/", ".com:8443/"),
    previewUrl.replace("//", "//user:pw@"),
    previewUrl.replace(".com/", ".com.evil.example/"),
    previewUrl.replace("audio-ssl.", "test.audio-ssl."),
    previewUrl.replace(".com/", ".com\\@evil.example/"),
    previewUrl + "\n", null,
  ]) assert.equal(applePreviewUrl(url), null, String(url));
});

const recommendation = {
  title: "Song", artist: "Artist", album: "Release", reason: "Suggested track",
  appleUrl: "https://music.apple.com/co/album/release/89?i=123",
};

test("legacy Discover payloads still support five Colombian songs in Quick and Curated", () => {
  assert.equal(readDiscoveryRequest({ mode: "mix" }).count, 5);
  assert.equal(readDiscoveryRequest({ mode: "mix", count: 6 }), null);
  const items = Array.from({ length: 5 }, (_, index) => ({
    ...recommendation, id: `00000000-0000-0000-0000-00000000000${index}`,
    ...(index === 1 ? { previewUrl } : {}),
    ...(index === 2 ? { previewUrl: "https://untrusted.example/test.m4a" } : {}),
    ...(index === 3 ? { appleUrl: recommendation.appleUrl.replace("/co/", "/gb/"), previewUrl } : {}),
    ...(index === 4 ? { appleUrl: "https://music.apple.com/co/album/release/89", previewUrl } : {}),
  }));
  for (const engine of ["quick", "curated"]) {
    const result = readDiscoveryResult({ status: "ok", engine, items });
    assert.equal(result.engine, engine);
    assert.equal(result.items.length, 5);
    assert.equal(result.items[0].appleUrl, recommendation.appleUrl);
    assert.deepEqual(result.items.map((item) => item.previewUrl), [undefined, previewUrl, undefined, undefined, undefined]);
    assert.deepEqual(result.items.slice(3).map((item) => item.appleUrl), [null, null]);
  }
});

test("persisted catalog results keep verified storefronts, albums and track previews", () => {
  const items = [
    { ...recommendation, id: "gb:album:89", catalogKind: "album", reason: "", appleUrl: "https://music.apple.com/gb/album/release/89",
      artwork: "https://is2.mzstatic.com/image/thumb/Music126/v4/aa/bb/cc/60x60bb.png", previewUrl },
    { ...recommendation, id: "us:song:123", catalogKind: "track", reason: "", appleUrl: "https://music.apple.com/us/album/release/89?i=123", previewUrl },
    { ...recommendation, id: "co:song:999", catalogKind: "track", previewUrl },
  ];
  assert.deepEqual(readDiscoveryResult({ status: "ok", items }).items, []);
  const result = readDiscoveryResult({ status: "ok", items }, { allowCatalog: true });
  assert.equal(result.items[0].artwork, "https://is2.mzstatic.com/image/thumb/Music126/v4/aa/bb/cc/320x320bb.png");
  assert.deepEqual(result.items.map((item) => [item.id, item.catalogKind, item.appleUrl, item.previewUrl]), [
    ["gb:album:89", "album", items[0].appleUrl, undefined],
    ["us:song:123", "track", items[1].appleUrl, previewUrl],
  ]);
});
