import test from "node:test";
import assert from "node:assert/strict";
import { parseSeasons, requestPayload, resolveLatestDiskReading, sameRequest, searchResults } from "../lib/jobs.ts";

const movie = { tmdb_id: 438631, media_type: "movie", title: "Dune", year: "2021", overview: null };
const series = { ...movie, tmdb_id: 90228, media_type: "tv" };

test("movie and TV payloads follow the existing Python worker contract", () => {
  assert.deepEqual(requestPayload(movie, ""), { media_type: "movie", tmdb_id: 438631 });
  assert.deepEqual(requestPayload(series, "3, 1, 2"), { media_type: "tv", tmdb_id: 90228, seasons: [1, 2, 3] });
  assert.throws(() => requestPayload({ ...movie, tmdb_id: -1 }, "1"));
});

test("TV requests reject invalid season lists before entering the live queue", () => {
  for (const value of ["", "0", "-1", "1.5", "1,", "1, 1", "1,2,3,4", "all", "1e2", "9007199254740992"]) {
    assert.throws(() => parseSeasons(value), undefined, value);
  }
  assert.deepEqual(parseSeasons(" 2 "), [2]);
});

test("duplicate detection ignores failed requests and normalizes season order", () => {
  const payload = requestPayload(series, "1, 2");
  const job = { type: "request_media", status: "pending", payload: { ...payload, seasons: [2, 1] } };
  assert.equal(sameRequest(job, payload), true);
  assert.equal(sameRequest({ ...job, status: "failed" }, payload), false);
  assert.equal(sameRequest(job, requestPayload(series, "3")), false);
});

test("only valid media results become request buttons", () => {
  assert.deepEqual(searchResults({ result: { results: [movie, null, { ...movie, tmdb_id: null }, { ...movie, media_type: "person" }] } }), [movie]);
  assert.deepEqual(searchResults({ result: { results: {} } }), []);
});

test("resolveLatestDiskReading updates free space reactively from newer library_delete jobs", () => {
  const olderDisk = {
    id: "j-disk-1",
    type: "disk_status",
    status: "done",
    result: { free_gb: 14.3, total_gb: 97.9 },
    created_at: "2026-11-28T23:00:00Z",
    finished_at: "2026-11-28T23:00:05Z",
  };
  const newerDelete = {
    id: "j-del-1",
    type: "library_delete",
    status: "done",
    result: { free_before_gb: 14.34, free_after_gb: 19.84 },
    created_at: "2026-11-28T23:10:00Z",
    finished_at: "2026-11-28T23:10:12Z",
  };
  const pendingDisk = {
    id: "j-disk-pending",
    type: "disk_status",
    status: "running",
    result: null,
    created_at: "2026-11-28T23:12:00Z",
    finished_at: null,
  };

  // Newer library_delete overrides free space immediately while preserving total_gb, even if a disk_status is running.
  assert.deepEqual(resolveLatestDiskReading([pendingDisk, newerDelete, olderDisk]), {
    free: 19.8,
    total: 97.9,
    updated: "2026-11-28T23:10:12Z",
  });

  // Newer completed disk_status supersedes an older library_delete.
  const newerDisk = {
    id: "j-disk-2",
    type: "disk_status",
    status: "done",
    result: { free_gb: 21.2, total_gb: 97.9 },
    created_at: "2026-11-28T23:15:00Z",
    finished_at: "2026-11-28T23:15:04Z",
  };
  assert.deepEqual(resolveLatestDiskReading([newerDisk, newerDelete, olderDisk]), {
    free: 21.2,
    total: 97.9,
    updated: "2026-11-28T23:15:04Z",
  });

  // Without a completed disk_status to anchor total_gb, returns null safely.
  assert.equal(resolveLatestDiskReading([newerDelete]), null);

  // Invalid or failed library_delete results are ignored cleanly.
  assert.deepEqual(
    resolveLatestDiskReading([
      { ...newerDelete, status: "failed" },
      { ...newerDelete, id: "j-del-bad", result: { free_after_gb: -5 } },
      olderDisk,
    ]),
    { free: 14.3, total: 97.9, updated: "2026-11-28T23:00:05Z" },
  );
});
