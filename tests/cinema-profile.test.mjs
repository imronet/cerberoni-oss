import assert from "node:assert/strict";
import test from "node:test";
import {
  cinemaKey, formatCinemaReason, matchesCinemaHardFilters, parseLetterboxdCsv, rankLibraryUnwatched,
  readCinemaDiscoveryRequest, readCinemaDiscoveryResult, readCinemaPooledCandidates, summarizeCinemaFallbackReply,
} from "../lib/cinema-profile.ts";

test("readCinemaDiscoveryRequest validates mode, kind, count, and hard filters", () => {
  assert.deepEqual(readCinemaDiscoveryRequest({}), { mode: "mix", kind: "all", count: 5 });
  assert.deepEqual(readCinemaDiscoveryRequest({ mode: "deep", kind: "movie", count: 3 }), { mode: "deep", kind: "movie", count: 3 });
  assert.deepEqual(
    readCinemaDiscoveryRequest({
      mode: "mix", kind: "tv", genre: "Comedia", year_from: 2026, year_to: 2026, language: "ES", min_rating: 7.2, max_runtime: 100,
    }),
    { mode: "mix", kind: "tv", count: 5, genre: "Comedia", yearFrom: 2026, yearTo: 2026, language: "es", minRating: 7.2, maxRuntime: 100 },
  );
  assert.deepEqual(
    readCinemaDiscoveryRequest({ mode: "mix", kind: "movie", year_from: 2026, year_to: 2024 }),
    { mode: "mix", kind: "movie", count: 5, yearFrom: 2024, yearTo: 2026 },
  );
  assert.deepEqual(
    readCinemaDiscoveryRequest({ mode: "mix", kind: "all", position: 2, reference: "Ignored when position is set" }),
    { mode: "mix", kind: "all", count: 5, position: 2 },
  );
  assert.equal(readCinemaDiscoveryRequest({ mode: "invalid" }), null);
  assert.equal(readCinemaDiscoveryRequest({ kind: "anime" }), null);
  assert.equal(readCinemaDiscoveryRequest({ count: 9 }), null);
  assert.equal(readCinemaDiscoveryRequest({ position: 8 }), null);
  assert.equal(readCinemaDiscoveryRequest({ year_from: 1800 }), null);
});

test("matchesCinemaHardFilters enforces year, kind, language, and rating strictly", () => {
  const query = { mode: "mix", kind: "movie", count: 5, yearFrom: 2026, yearTo: 2026, language: "en", minRating: 6.5 };
  assert.equal(matchesCinemaHardFilters({ media_type: "movie", year: "2026", rating: 7.1, original_language: "en" }, query), true);
  assert.equal(matchesCinemaHardFilters({ media_type: "movie", year: "2022", rating: 7.1, original_language: "en" }, query), false);
  assert.equal(matchesCinemaHardFilters({ media_type: "tv", year: "2026", rating: 7.1, original_language: "en" }, query), false);
  assert.equal(matchesCinemaHardFilters({ media_type: "movie", year: "2026", rating: 7.1, original_language: "fr" }, query), false);
  assert.equal(matchesCinemaHardFilters({ media_type: "movie", year: "2026", rating: 5.9, original_language: "en" }, query), false);

  const relaxedReply = summarizeCinemaFallbackReply(
    { mode: "mix", kind: "tv", count: 5, genre: "Comedia", yearFrom: 2026, yearTo: 2026 },
    { status: "ok", items: [{ key: "tv:1", media_type: "tv", tmdb_id: 1, title: "Show", year: "2025", overview: null, poster_path: null, rating: 7.5, genres: ["Comedia"], reason: "Ok" }], relaxed: ["year"] },
  );
  assert.match(relaxedReply, /amplié/i);
});

test("readCinemaDiscoveryResult sanitizes poster paths, ratings, and flags", () => {
  const parsed = readCinemaDiscoveryResult({
    status: "ok",
    engine: "curated",
    hasPool: true,
    seeded: true,
    items: [
      {
        media_type: "movie",
        tmdb_id: 27205,
        title: "Inception",
        year: "2010",
        overview: "A thief enters dreams.",
        poster_path: "/poster_2010.jpg",
        rating: 8.36,
        genres: ["Ciencia ficción", "Thriller"],
        reason: "Ritmo tenso y ciencia ficción conceptual.",
        origin: "curated",
      },
      {
        media_type: "movie",
        tmdb_id: -5,
        title: "Bad ID",
        reason: "Should be dropped",
      },
    ],
  });
  assert.ok(parsed);
  assert.equal(parsed.status, "ok");
  assert.equal(parsed.engine, "curated");
  assert.equal(parsed.hasPool, true);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].key, cinemaKey("movie", 27205));
  assert.equal(parsed.items[0].rating, 8.4);
  assert.equal(parsed.items[0].poster_path, "/poster_2010.jpg");
});

test("readCinemaPooledCandidates enforces max size and rejects invalid entries", () => {
  const raw = Array.from({ length: 20 }, (_, i) => ({
    media_type: "tv",
    tmdb_id: 100 + i,
    title: `Series ${i}`,
    year: "2024",
    poster_path: "javascript:alert(1)",
    reason: "Drama envolvente.",
    creator: "Creator Name",
  }));
  const pool = readCinemaPooledCandidates(raw);
  assert.equal(pool.length, 15);
  assert.equal(pool[0].poster_path, null);
  assert.equal(pool[0].creator, "Creator Name");
});

test("formatCinemaReason builds natural Spanish explanations across modes", () => {
  const withSeed = formatCinemaReason({
    mode: "mix",
    seedTitle: "Dune",
    seedTier: "recent",
    sharedFacet: "Ciencia ficción",
    seeded: true,
  });
  assert.match(withSeed, /Dune/);
  assert.match(withSeed, /Ciencia ficción/);

  const deepReason = formatCinemaReason({
    mode: "deep",
    sharedFacet: "thriller",
    rating: 8.1,
    seeded: true,
  });
  assert.match(deepReason, /8\.1\/10/);

  const coldStart = formatCinemaReason({
    mode: "mix",
    rating: 7.9,
    seeded: false,
  });
  assert.match(coldStart, /Selección inicial/);
});

test("parseLetterboxdCsv parses watched.csv and ratings.csv with quoted titles and BOM", () => {
  const csv = [
    "\uFEFFDate,Name,Year,Letterboxd URI,Rating",
    '2025-02-14,"Everything Everywhere, All at Once",2022,https://boxd.it/1,4.5',
    '2025-02-15,"Everything Everywhere, All at Once",2022,https://boxd.it/1,5',
    '2025-03-01,"The ""Godfather""",1972,https://boxd.it/2,5',
    "2025-03-02,Arrival,2016,https://boxd.it/3,",
  ].join("\r\n");

  const rows = parseLetterboxdCsv(csv);
  assert.equal(rows.length, 3);
  assert.deepEqual(rows[0], {
    title: "Everything Everywhere, All at Once",
    year: "2022",
    rating: 4.5,
    watchedAt: "2025-02-14T12:00:00Z",
  });
  assert.equal(rows[1].title, 'The "Godfather"');
  assert.equal(rows[1].rating, 5);
  assert.equal(rows[2].rating, null);

  assert.throws(() => parseLetterboxdCsv("Title,Director\nDune,Villeneuve"), /Letterboxd/);
});

test("From your library mode validates requests, preserves in_library flag, and ranks unwatched Jellyfin titles by Cinema DNA + recency", () => {
  assert.deepEqual(readCinemaDiscoveryRequest({ mode: "library", kind: "movie", count: 4 }), {
    mode: "library",
    kind: "movie",
    count: 4,
  });

  const parsed = readCinemaDiscoveryResult({
    status: "ok",
    engine: "quick",
    items: [{
      media_type: "movie",
      tmdb_id: 335984,
      title: "Blade Runner 2049",
      year: "2017",
      poster_path: "/poster.jpg",
      rating: 7.6,
      genres: ["Sci-Fi"],
      reason: "En tu Jellyfin sin ver · afin a «Sci-Fi».",
      in_library: true,
    }],
  });
  assert.ok(parsed);
  assert.equal(parsed.items[0].in_library, true);

  const ranked = rankLibraryUnwatched(
    [
      {
        jellyfin_item_id: "m-1",
        media_type: "movie",
        tmdb_id: 100,
        title: "Old Romance",
        year: "2015",
        genres: ["Romance"],
        date_added: "2025-01-01T00:00:00Z",
        poster_path: null,
        creator: null,
        keywords: [],
        vote_average: 6.1,
        vote_count: 100,
      },
      {
        jellyfin_item_id: "m-2",
        media_type: "movie",
        tmdb_id: 200,
        title: "Sci-Fi Gem",
        year: "2017",
        genres: ["Sci-Fi", "Mystery"],
        date_added: "2026-11-26T00:00:00Z",
        poster_path: "/scifi.jpg",
        creator: "Denis Villeneuve",
        keywords: [],
        vote_average: 8.1,
        vote_count: 2000,
      },
      {
        jellyfin_item_id: "s-1",
        media_type: "tv",
        tmdb_id: 300,
        title: "TV Drama",
        year: "2024",
        genres: ["Drama"],
        date_added: "2026-11-27T00:00:00Z",
        poster_path: null,
        creator: null,
        keywords: [],
        vote_average: 7.8,
        vote_count: 500,
      },
    ],
    {
      seeds: [{ media_type: "movie", tmdb_id: 1, title: "Arrival", genres: ["Sci-Fi", "Mystery"] }],
      hides: [{ media_type: "movie", tmdb_id: 2, genres: ["Romance"] }],
      watched_count: 1,
    },
    { mode: "library", kind: "movie", count: 5 },
    { nowMs: Date.parse("2026-11-28T00:00:00Z") },
  );

  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].tmdb_id, 200);
  assert.equal(ranked[0].in_library, true);
  assert.match(ranked[0].reason, /Jellyfin sin ver/i);
});
