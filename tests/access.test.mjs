import test from "node:test";
import assert from "node:assert/strict";
import { can, canSubmit, readAccess } from "../lib/access.ts";

const guest = {
  allowed: true,
  email: "guest@example.com",
  is_admin: false,
  permissions: [
    { app: "seerr", operation: "search" },
    { app: "radarr", operation: "read" },
  ],
};

test("readAccess accepts valid RPC payloads and rejects malformed shapes", () => {
  assert.deepEqual(readAccess(guest), guest);
  assert.throws(() => readAccess(null));
  assert.throws(() => readAccess({ ...guest, allowed: "yes" }));
  assert.throws(() => readAccess({ ...guest, permissions: [{ app: "unknown", operation: "read" }] }));
  assert.throws(() => readAccess({ ...guest, permissions: [{ app: "seerr", operation: "drop" }] }));
});

test("can and canSubmit enforce allowed flag and operation requirements", () => {
  assert.equal(can(guest, "seerr", "search"), true);
  assert.equal(can(guest, "seerr", "request"), false);
  assert.equal(can({ ...guest, allowed: false }, "seerr", "search"), false);

  assert.equal(canSubmit(guest, "search_media", { query: "Dune" }), true);
  assert.equal(canSubmit(guest, "request_media", { media_type: "movie" }), false);
  assert.equal(canSubmit(guest, "library_list", { media_type: "movie" }), true);
  assert.equal(canSubmit(guest, "library_delete", { media_type: "movie" }), false);

  const deleter = {
    ...guest,
    permissions: [
      { app: "radarr", operation: "read" },
      { app: "radarr", operation: "delete" },
    ],
  };
  assert.equal(canSubmit(deleter, "library_preview", { media_type: "movie" }), true);
  assert.equal(canSubmit(deleter, "library_delete", { media_type: "movie" }), true);
  assert.equal(canSubmit(deleter, "library_delete", { media_type: "tv" }), false);
});
