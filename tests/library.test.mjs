import test from "node:test";
import assert from "node:assert/strict";
import { formatBytes, readLibraryPage, readDeletePreview } from "../lib/library.ts";

test("library results validate before displaying deletion controls", () => {
  const result = { page: 1, pages: 1, total: 1, media_type: "movie", query: "", items: [
    { id: 7, media_type: "movie", title: "Example", size_bytes: 1024 ** 3, seasons: [], year: 2026 },
  ] };
  assert.equal(readLibraryPage(result), result);
  assert.equal(readLibraryPage({ ...result, items: [{ ...result.items[0], id: -1 }] }), null);
  assert.equal(readLibraryPage({ ...result, items: [{ ...result.items[0], media_type: "tv" }] }), null);
});

test("deletion requires a complete signed preview result", () => {
  const result = { title: "Example", media_type: "tv", scope: "seasons", seasons: [1], size_bytes: 100,
    file_count: 1, expires: 2000, confirmation: "test-token", notice: "Hardlinks may remain." };
  assert.equal(readDeletePreview(result), result);
  assert.equal(readDeletePreview({ ...result, confirmation: "" }), null);
  assert.equal(readDeletePreview({ ...result, file_count: 0 }), null);
  assert.equal(readDeletePreview({ ...result, seasons: [-1] }), null);
});

test("download entries require exact torrent hashes and preview includes every file", () => {
  const page = { page: 1, pages: 1, total: 1, media_type: "download", query: "", items: [
    { id: "a".repeat(40), media_type: "download", title: "Season pack", size_bytes: 100, seasons: [], year: null },
  ] };
  assert.equal(readLibraryPage(page), page);
  assert.equal(readLibraryPage({ ...page, items: [{ ...page.items[0], id: "all" }] }), null);
  const preview = { title: "Season pack", media_type: "download", scope: "all", seasons: [], size_bytes: 100,
    file_count: 1, expires: 2000, confirmation: "test-token", notice: "Full torrent.", file_details: [{ name: "episode.mkv", size_bytes: 100 }] };
  assert.equal(readDeletePreview(preview), preview);
  assert.equal(readDeletePreview({ ...preview, file_count: 2 }), null);
  assert.equal(readDeletePreview({ ...preview, scope: "seasons" }), null);
});

test("library file sizes distinguish MB and GB", () => {
  assert.equal(formatBytes(1024 ** 3), "1 GB");
  assert.equal(formatBytes(512 * 1024 ** 2), "512 MB");
  assert.equal(formatBytes(Number.NaN), "Sin dato");
});

test("unified deletion preview validates matched_torrents, shared_pack flags, and dual confirmation tokens", () => {
  const valid = {
    title: "Arrival",
    media_type: "movie",
    scope: "all",
    seasons: [],
    size_bytes: 5_000_000_000,
    file_count: 1,
    expires: 2000,
    confirmation: "token-library-only",
    confirmation_with_torrents: "token-library-and-torrents",
    can_delete_torrents: true,
    reclaimed_library_only_bytes: 0,
    reclaimed_with_torrents_bytes: 5_000_000_000,
    matched_torrents: [
      {
        hash: "a".repeat(40),
        name: "Arrival.2016.1080p",
        size_bytes: 5_000_000_000,
        state: "stalledUP",
        match_source: "api",
        shared_pack: false,
        safe_to_delete: true,
      },
      {
        hash: "b".repeat(40),
        name: "Multi.Pack.S01-S02",
        size_bytes: 12_000_000_000,
        state: "seeding",
        match_source: "api+inode",
        shared_pack: true,
        safe_to_delete: false,
      },
    ],
    notice: "Torrents detectados.",
  };

  assert.equal(readDeletePreview(valid), valid);
  // Reject malformed hash, invalid match_source, or empty confirmation_with_torrents.
  assert.equal(readDeletePreview({
    ...valid,
    matched_torrents: [{ ...valid.matched_torrents[0], hash: "not-a-hash" }],
  }), null);
  assert.equal(readDeletePreview({
    ...valid,
    matched_torrents: [{ ...valid.matched_torrents[0], match_source: "fuzzy_title" }],
  }), null);
  assert.equal(readDeletePreview({ ...valid, confirmation_with_torrents: "" }), null);
});
