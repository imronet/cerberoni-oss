import assert from "node:assert/strict";
import test from "node:test";
import {
  letterboxdRssUrl, parseLetterboxdRss, parseLetterboxdUserList, parseLetterboxdUsername,
} from "../lib/letterboxd-rss.ts";

test("parseLetterboxdUsername accepts handles and official Letterboxd URLs only", () => {
  assert.equal(parseLetterboxdUsername("CineUser_01"), "cineuser_01");
  assert.equal(parseLetterboxdUsername("@cinefilo"), "cinefilo");
  assert.equal(parseLetterboxdUsername("https://letterboxd.com/davidehrlich/"), "davidehrlich");
  assert.equal(parseLetterboxdUsername("https://www.letterboxd.com/karst/rss/"), "karst");
  assert.equal(parseLetterboxdUsername("letterboxd.com/film/dune"), null);
  assert.equal(parseLetterboxdUsername("https://evil.example.com/user/rss/"), null);
  assert.equal(parseLetterboxdUsername("a"), null);
});

test("parseLetterboxdUserList deduplicates mixed comma/newline input", () => {
  const handles = parseLetterboxdUserList(
    "@Alice, https://letterboxd.com/bob/rss/\nALICE\nletterboxd.com/charlie/films/\ninvalid.site/foo",
  );
  assert.deepEqual(handles, ["alice", "bob", "charlie"]);
  assert.equal(letterboxdRssUrl("alice"), "https://letterboxd.com/alice/rss/");
});

test("parseLetterboxdRss extracts tmdb movieId, ratings, likes, and skips non-film items", () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
  <rss version="2.0" xmlns:letterboxd="https://letterboxd.com" xmlns:tmdb="https://themoviedb.org">
    <channel>
      <item>
        <guid>letterboxd-watch-1</guid>
        <letterboxd:watchedDate>2026-11-20</letterboxd:watchedDate>
        <letterboxd:filmTitle>Dune: Part Two &amp; Beyond</letterboxd:filmTitle>
        <letterboxd:filmYear>2024</letterboxd:filmYear>
        <letterboxd:memberRating>4.5</letterboxd:memberRating>
        <letterboxd:memberLike>Yes</letterboxd:memberLike>
        <tmdb:movieId>693134</tmdb:movieId>
      </item>
      <item>
        <guid>letterboxd-list-99</guid>
        <title>My Top 10 List</title>
      </item>
      <item>
        <guid>letterboxd-watch-2</guid>
        <pubDate>Tue, 24 Nov 2026 18:00:00 +0000</pubDate>
        <letterboxd:filmTitle>The &quot;Holdovers&quot;</letterboxd:filmTitle>
        <letterboxd:filmYear>2023</letterboxd:filmYear>
        <tmdb:movieId>840430</tmdb:movieId>
      </item>
      <item>
        <guid>letterboxd-review-1</guid>
        <letterboxd:filmTitle>Dune: Part Two &amp; Beyond</letterboxd:filmTitle>
        <letterboxd:filmYear>2024</letterboxd:filmYear>
        <letterboxd:memberRating>5.0</letterboxd:memberRating>
        <tmdb:movieId>693134</tmdb:movieId>
      </item>
    </channel>
  </rss>`;

  const items = parseLetterboxdRss(xml);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    tmdb_id: 693134,
    title: "Dune: Part Two & Beyond",
    release_year: "2024",
    rating: 4.5,
    liked: true,
    watched_at: "2026-11-20T12:00:00Z",
  });
  assert.equal(items[1].tmdb_id, 840430);
  assert.equal(items[1].title, 'The "Holdovers"');
  assert.equal(items[1].rating, null);
  assert.equal(items[1].liked, false);
  assert.equal(items[1].watched_at, "2026-11-24T18:00:00.000Z");
});
