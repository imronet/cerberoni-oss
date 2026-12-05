import test from "node:test";
import assert from "node:assert/strict";
import {
  buildFacetProfile,
  buildRerankPayload,
  normalizeDiscoveryKey,
  parseRerankSelections,
  scoreFacetAlignment,
  selectStratifiedSeeds,
  spreadAcrossCreators,
  takeValidPoolPage,
} from "../lib/discovery/core.ts";

test("selectStratifiedSeeds balances recent, core, and classic tiers and rotates away from excluded creators", () => {
  const candidates = [
    { id: "r1", name: "Recent One", tier: "recent" },
    { id: "r2", name: "Recent Two", tier: "recent" },
    { id: "c1", name: "Core One", tier: "core" },
    { id: "c2", name: "Core Two", tier: "core" },
    { id: "k1", name: "Classic One", tier: "classic" },
    { id: "k2", name: "Classic Two", tier: "classic" },
  ];

  const first = selectStratifiedSeeds(candidates, 4, new Set(), () => 0);
  assert.deepEqual(first.selected.map((seed) => seed.id), ["r1", "c1", "k1", "r2"]);
  assert.deepEqual(first.reserve.map((seed) => seed.id), ["c2", "k2"]);

  const rotated = selectStratifiedSeeds(candidates, 4, new Set(["recent one", "core one", "classic one"]), () => 0);
  assert.deepEqual(rotated.selected.map((seed) => seed.id), ["r2", "c2", "k2", "r1"]);
});

test("buildFacetProfile and scoreFacetAlignment reward positive facets and penalize hidden facets and creators", () => {
  const facets = buildFacetProfile(
    [["sci-fi", "neo-noir", "thriller"], ["sci-fi", "mystery"], ["thriller"]],
    [{ creator: "Disliked Director", facets: ["slasher", "thriller"] }],
  );

  assert.equal(facets.topTags[0], "sci-fi");
  assert.ok(!facets.topTags.includes("slasher"));

  const good = scoreFacetAlignment(
    { creator: "Denis Villeneuve", facets: ["Sci-Fi", "Mystery"] },
    facets,
  );
  assert.ok(good.bonus > 1.5);
  assert.equal(good.penalty, 0);
  assert.equal(good.sharedFacet, "Sci-Fi");

  const hidden = scoreFacetAlignment(
    { creator: "Disliked Director", facets: ["slasher"] },
    facets,
  );
  assert.equal(hidden.bonus, 0);
  assert.ok(hidden.penalty >= 4);
});

test("spreadAcrossCreators promotes distinct creators before repeats", () => {
  const items = [
    { id: "1", creator: "A" },
    { id: "2", creator: "A" },
    { id: "3", creator: "B" },
    { id: "4", creator: "C" },
  ];
  assert.deepEqual(spreadAcrossCreators(items, (item) => item.creator).map((item) => item.id), ["1", "3", "4", "2"]);
});

test("buildRerankPayload and parseRerankSelections keep Retrieve-First payloads compact and validated", () => {
  const candidates = [
    { id: "11111111-1111-4111-8111-111111111111", creator: "Air", title: "Voyager", subtitle: "Moon", facets: ["electronic", "ambient", "downtempo", "french", "extra"], known: false },
    { id: "22222222-2222-4222-8222-222222222222", creator: "Portishead", title: "Roads", subtitle: null, facets: ["trip hop"], known: true },
  ];
  const payload = buildRerankPayload(candidates);
  assert.deepEqual(payload, [
    { n: 1, creator: "Air", title: "Voyager", subtitle: "Moon", tags: ["electronic", "ambient", "downtempo", "french"] },
    { n: 2, creator: "Portishead", title: "Roads", tags: ["trip hop"] },
  ]);
  assert.equal("known" in payload[1], false);

  const parsed = parseRerankSelections([
    { n: 2, reason: "Atmosfera oscura con pulso trip hop." },
    { n: 2, reason: "Duplicado debe ignorarse." },
    { n: 99, reason: "Fuera de rango." },
    { n: 1, reason: "Visita https://evil.example" },
    { n: 1, reason: "Sintetizadores suaves y vibra downtempo." },
  ], candidates);

  assert.deepEqual(parsed, [
    { id: "22222222-2222-4222-8222-222222222222", reason: "Atmosfera oscura con pulso trip hop." },
    { id: "11111111-1111-4111-8111-111111111111", reason: "Sintetizadores suaves y vibra downtempo." },
  ]);
});

test("takeValidPoolPage filters invalid items and deduplicates across pages", () => {
  const pool = [
    { id: "1", creator: "One", title: "A" },
    { id: "2", creator: "Two", title: "B" },
    { id: "3", creator: "Three", title: "C" },
  ];
  const { page, remaining } = takeValidPoolPage(
    pool,
    new Set(["1", "3"]),
    1,
    (item) => `${normalizeDiscoveryKey(item.creator)}:${normalizeDiscoveryKey(item.title)}`,
  );
  assert.deepEqual(page.map((item) => item.id), ["1"]);
  assert.deepEqual(remaining.map((item) => item.id), ["3"]);
});
