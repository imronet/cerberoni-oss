import assert from "node:assert/strict";
import test from "node:test";
import { reconcileWorkspaceTransientSlot } from "../app/use-workspace-transient-slot.ts";

const entry = "/musica:";
const handoff = "/musica:https://music.apple.com/co/album/release/42?i=17";

test("a handoff invalidates loading, completed, and error content in the same route", () => {
  for (const status of ["loading", "results", "error"]) {
    const slot = { key: entry, value: { status } };
    assert.equal(reconcileWorkspaceTransientSlot(slot, entry), slot);
    const prepared = reconcileWorkspaceTransientSlot(slot, handoff);
    assert.deepEqual(prepared, { key: handoff, value: null });
    assert.deepEqual(reconcileWorkspaceTransientSlot(prepared, entry), { key: entry, value: null });
  }
});

test("a retained workspace starts with the default slot on plain and repeated handoff entries", () => {
  const previousSearch = { key: entry, value: { status: "results" } };
  const hidden = reconcileWorkspaceTransientSlot(previousSearch, null);
  assert.deepEqual(hidden, { key: null, value: null });
  assert.deepEqual(reconcileWorkspaceTransientSlot(hidden, entry), { key: entry, value: null });
  const firstHandoff = reconcileWorkspaceTransientSlot(hidden, handoff);
  const laterSearch = { ...reconcileWorkspaceTransientSlot(firstHandoff, entry), value: { status: "results" } };
  assert.deepEqual(reconcileWorkspaceTransientSlot(laterSearch, handoff), firstHandoff);
});
