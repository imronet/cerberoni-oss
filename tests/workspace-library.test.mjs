import assert from "node:assert/strict";
import test from "node:test";
import {
  buildJellyfinDetailsUrl,
  computeInlineRowSlot,
  filterAndSortLibraryItems,
  filterArchiveEntries,
  matchArrLibraryItem,
  validateJellyfinWebBaseUrl,
} from "../lib/workspace-library.ts";

test("computeInlineRowSlot anchors inline expansion cleanly beneath the selected row across varying column counts", () => {
  // 14 items in a 6-column 1440p grid:
  // Row 0: 0..5, Row 1: 6..11, Row 2 (partial): 12..13
  assert.deepEqual(computeInlineRowSlot(0, 14, 6), {
    rowIndex: 0,
    columnIndex: 0,
    insertAfterIndex: 5,
    caretPercent: 8.33,
  });
  assert.deepEqual(computeInlineRowSlot(7, 14, 6), {
    rowIndex: 1,
    columnIndex: 1,
    insertAfterIndex: 11,
    caretPercent: 25,
  });
  // Partial last row clamps insertAfterIndex to totalItems - 1.
  assert.deepEqual(computeInlineRowSlot(12, 14, 6), {
    rowIndex: 2,
    columnIndex: 0,
    insertAfterIndex: 13,
    caretPercent: 8.33,
  });

  // Resize from 6 columns to 5 columns (1080p) and 4 columns keeps the exact same selected item anchored cleanly.
  assert.deepEqual(computeInlineRowSlot(7, 14, 5), {
    rowIndex: 1,
    columnIndex: 2,
    insertAfterIndex: 9,
    caretPercent: 50,
  });
  assert.deepEqual(computeInlineRowSlot(7, 14, 4), {
    rowIndex: 1,
    columnIndex: 3,
    insertAfterIndex: 7,
    caretPercent: 87.5,
  });

  // Out-of-bounds and invalid inputs return null safely.
  assert.equal(computeInlineRowSlot(-1, 10, 5), null);
  assert.equal(computeInlineRowSlot(10, 10, 5), null);
  assert.equal(computeInlineRowSlot(0, 0, 5), null);
  assert.equal(computeInlineRowSlot(0, 10, 0), null);
});

test("filterAndSortLibraryItems handles Recent, A-Z, Unwatched, and accent-insensitive composer query", () => {
  const sample = [
    { title: "Zootopia", year: "2016", date_added: "2026-11-20T10:00:00Z", is_watched: true },
    { title: "Árbol de la vida", year: "2011", date_added: "2026-11-26T10:00:00Z", is_watched: false },
    { title: "Blade Runner 2049", year: "2017", date_added: "2026-11-28T10:00:00Z", is_watched: false },
    { title: "Arrival", year: "2016", date_added: null, is_watched: true },
  ];

  assert.deepEqual(
    filterAndSortLibraryItems(sample, { sort: "recent" }).map((i) => i.title),
    ["Blade Runner 2049", "Árbol de la vida", "Zootopia", "Arrival"],
  );
  assert.deepEqual(
    filterAndSortLibraryItems(sample, { sort: "alpha" }).map((i) => i.title),
    ["Árbol de la vida", "Arrival", "Blade Runner 2049", "Zootopia"],
  );
  assert.deepEqual(
    filterAndSortLibraryItems(sample, { sort: "unwatched" }).map((i) => i.title),
    ["Blade Runner 2049", "Árbol de la vida"],
  );
  assert.deepEqual(
    filterAndSortLibraryItems(sample, { sort: "recent", query: "arbol" }).map((i) => i.title),
    ["Árbol de la vida"],
  );
  assert.deepEqual(
    filterAndSortLibraryItems(sample, { sort: "recent", query: "2016" }).map((i) => i.title),
    ["Zootopia", "Arrival"],
  );
});

test("Jellyfin deep-link builder validates http/https strictly and rejects unsafe or missing URLs", () => {
  assert.equal(
    buildJellyfinDetailsUrl("https://jellyfin.example.ts.net/", "abc123_DEF-456"),
    "https://jellyfin.example.ts.net/web/index.html#!/details?id=abc123_DEF-456",
  );
  assert.equal(
    buildJellyfinDetailsUrl("http://100.64.0.10:8096/jellyfin/", "9f8e7d6c5b"),
    "http://100.64.0.10:8096/jellyfin/web/index.html#!/details?id=9f8e7d6c5b",
  );
  assert.equal(buildJellyfinDetailsUrl(null, "abc123"), null);
  assert.equal(buildJellyfinDetailsUrl("", "abc123"), null);
  assert.equal(buildJellyfinDetailsUrl("javascript:alert(1)", "abc123"), null);
  assert.equal(buildJellyfinDetailsUrl("data:text/html,hi", "abc123"), null);
  assert.equal(validateJellyfinWebBaseUrl("https://user:pass@jellyfin.local"), null);
  assert.equal(validateJellyfinWebBaseUrl("https://jellyfin.local?foo=bar"), null);
  assert.equal(buildJellyfinDetailsUrl("https://jellyfin.example.ts.net", "bad/id?x=1"), null);
});

test("matchArrLibraryItem prefers exact tmdb_id and falls back cleanly to normalized title + year", () => {
  const arrItems = [
    { id: 10, media_type: "movie", title: "Dune", year: 1984, tmdb_id: 841 },
    { id: 11, media_type: "movie", title: "Dune", year: 2021 },
    { id: 12, media_type: "movie", title: "Arrival", year: 2016, tmdb_id: 329865 },
  ];

  // Exact tmdb_id match wins immediately.
  assert.equal(
    matchArrLibraryItem({ media_type: "movie", tmdb_id: 329865, title: "La Llegada", year: "2016" }, arrItems)?.id,
    12,
  );
  // Zero-downtime fallback when agent-worker has not yet been rebuilt with tmdb_id.
  assert.equal(
    matchArrLibraryItem({ media_type: "movie", tmdb_id: 438631, title: "Dune", year: "2021" }, arrItems)?.id,
    11,
  );
  // Localized Spanish TMDB title matches Radarr English title via Jellyfin source_title.
  assert.equal(
    matchArrLibraryItem(
      { media_type: "movie", tmdb_id: 372058, title: "Tu nombre", source_title: "Your Name.", year: "2016" },
      [{ id: 15, media_type: "movie", title: "Your Name.", year: 2016 }],
    )?.id,
    15,
  );
  // Does not mis-match ambiguous remakes when year differs.
  assert.equal(
    matchArrLibraryItem({ media_type: "movie", tmdb_id: 999999, title: "Dune", year: "2026" }, arrItems),
    null,
  );
});

test("filterArchiveEntries filters by module source and accent-insensitive query preserving chronological order", () => {
  const entries = [
    { id: "1", source: "music", searchText: "Rosalía — LUX FLAC Completado 28 de noviembre" },
    { id: "2", source: "media", searchText: "Borrado: Your Name. Completado 28 de noviembre" },
    { id: "3", source: "media", searchText: "Pedido: Dune 2021 Falló 27 de noviembre" },
    { id: "4", source: "music", searchText: "Daft Punk — Discovery MP3 En curso 27 de noviembre" },
  ];

  assert.deepEqual(
    filterArchiveEntries(entries, { source: "all" }).map((e) => e.id),
    ["1", "2", "3", "4"],
  );
  assert.deepEqual(
    filterArchiveEntries(entries, { source: "music" }).map((e) => e.id),
    ["1", "4"],
  );
  assert.deepEqual(
    filterArchiveEntries(entries, { source: "media" }).map((e) => e.id),
    ["2", "3"],
  );
  assert.deepEqual(
    filterArchiveEntries(entries, { source: "all", query: "rosalia" }).map((e) => e.id),
    ["1"],
  );
  assert.deepEqual(
    filterArchiveEntries(entries, { source: "media", query: "fallo" }).map((e) => e.id),
    ["3"],
  );
  assert.deepEqual(
    filterArchiveEntries(entries, { source: "music", query: "dune" }).map((e) => e.id),
    [],
  );
});
