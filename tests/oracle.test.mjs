import test from "node:test";
import assert from "node:assert/strict";
import { estimateCost, freeCurator } from "../lib/oracle.ts";

test("estimateCost calculates input, cached, output, thinking, and search usage", () => {
  const previous = process.env.ORACLE_USAGE_RATES;
  try {
    process.env.ORACLE_USAGE_RATES = JSON.stringify({
      "gemini-3.5-flash-lite": { input: 0.1, output: 0.4, cached: 0.025, search: 0.035 },
    });
    const cost = estimateCost({
      purpose: "chat",
      model: "gemini-3.5-flash-lite",
      status: 200,
      usage: { model: "gemini-3.5-flash-lite", input: 1_000_000, output: 500_000, thinking: 500_000 },
      cached: 400_000,
      searches: 2,
    });
    // Non-cached input: 600k * 0.1 / 1M = 0.06
    // Cached input: 400k * 0.025 / 1M = 0.01
    // Output + thinking: 1M * 0.4 / 1M = 0.40
    // Searches: 2 * 0.035 = 0.07 -> total 0.54
    assert.ok(cost !== null);
    assert.ok(Math.abs(cost - 0.54) < 1e-9);
  } finally {
    if (previous === undefined) delete process.env.ORACLE_USAGE_RATES;
    else process.env.ORACLE_USAGE_RATES = previous;
  }
});

test("estimateCost returns null when rates are missing, invalid, or negative", () => {
  const previous = process.env.ORACLE_USAGE_RATES;
  try {
    process.env.ORACLE_USAGE_RATES = "{not-json";
    assert.equal(estimateCost({
      purpose: "chat",
      model: "gemini-3.5-flash-lite",
      status: 200,
      usage: { model: "gemini-3.5-flash-lite", input: 100, output: 50, thinking: null },
      cached: 0,
      searches: 0,
    }), null);

    process.env.ORACLE_USAGE_RATES = JSON.stringify({
      "gemini-3.5-flash-lite": { input: -0.1, output: 0.4 },
    });
    assert.equal(estimateCost({
      purpose: "chat",
      model: "gemini-3.5-flash-lite",
      status: 200,
      usage: { model: "gemini-3.5-flash-lite", input: 100, output: 50, thinking: null },
      cached: 0,
      searches: 0,
    }), null);

    process.env.ORACLE_USAGE_RATES = JSON.stringify({
      "gemini-3.5-flash-lite": { input: 0.1, output: 0.4 },
    });
    assert.equal(estimateCost({
      purpose: "chat",
      model: "gemini-3.5-flash-lite",
      status: 200,
      usage: { model: "gemini-3.5-flash-lite", input: 100, output: 50, thinking: null },
      cached: 10,
      searches: 0,
    }), null);
  } finally {
    if (previous === undefined) delete process.env.ORACLE_USAGE_RATES;
    else process.env.ORACLE_USAGE_RATES = previous;
  }
});

test("freeCurator enforces allowlisted free models and daily limit bounds", () => {
  const saved = {
    model: process.env.ORACLE_MUSE_FREE_MODEL,
    key: process.env.ORACLE_FREE_API_KEY,
    limit: process.env.ORACLE_MUSE_DAILY_LIMIT,
  };
  try {
    process.env.ORACLE_MUSE_FREE_MODEL = "gemini-3.5-flash-lite";
    process.env.ORACLE_FREE_API_KEY = "test-free-key";
    process.env.ORACLE_MUSE_DAILY_LIMIT = "10";
    assert.deepEqual(freeCurator(), {
      apiKey: "test-free-key",
      model: "gemini-3.5-flash-lite",
      dailyLimit: 10,
    });

    process.env.ORACLE_MUSE_DAILY_LIMIT = "101";
    assert.equal(freeCurator(), null);

    process.env.ORACLE_MUSE_DAILY_LIMIT = "30";
    process.env.ORACLE_MUSE_FREE_MODEL = "gemini-2.5-pro";
    assert.equal(freeCurator(), null);
  } finally {
    if (saved.model === undefined) delete process.env.ORACLE_MUSE_FREE_MODEL;
    else process.env.ORACLE_MUSE_FREE_MODEL = saved.model;
    if (saved.key === undefined) delete process.env.ORACLE_FREE_API_KEY;
    else process.env.ORACLE_FREE_API_KEY = saved.key;
    if (saved.limit === undefined) delete process.env.ORACLE_MUSE_DAILY_LIMIT;
    else process.env.ORACLE_MUSE_DAILY_LIMIT = saved.limit;
  }
});
