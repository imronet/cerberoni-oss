import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { EN_MESSAGES } from "../lib/i18n/en.ts";
import { ES_MESSAGES } from "../lib/i18n/es.ts";
import { SEMVER_PATTERN, VERSION_STAMP, VERSIONS } from "../lib/version.ts";

function flattenKeys(node, prefix = "") {
  const out = {};
  for (const [key, value] of Object.entries(node)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value !== null && typeof value === "object") {
      Object.assign(out, flattenKeys(value, path));
    } else {
      out[path] = value;
    }
  }
  return out;
}

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u2600-\u27BF\uFE0F]/u;
const MOJIBAKE_RE = /[A-Za-z\u00C0-\u017F]\?[A-Za-z\u00C0-\u017F]|(?:^|\s)\?[a-z\u00E0-\u00FC]|\s\?\s|\uFFFD/;
const URL_RE = /(?:https?|postgresql?):\/\/[^\s"'`]+/g;

function hasSpanishMojibake(line) {
  if (/\?['"`]|[a-zA-Z0-9_]+\?\s*:/.test(line)) return false;
  const withoutUrls = line.replace(URL_RE, "");
  return MOJIBAKE_RE.test(withoutUrls);
}

test("ES and EN dictionaries maintain 100% key parity, non-empty strings, matching placeholders, zero emojis, and zero UTF-8 mojibake", () => {
  const es = flattenKeys(ES_MESSAGES);
  const en = flattenKeys(EN_MESSAGES);

  const esKeys = Object.keys(es).sort();
  const enKeys = Object.keys(en).sort();
  assert.deepEqual(enKeys, esKeys);

  for (const key of esKeys) {
    assert.equal(typeof es[key], "string", `ES key ${key} must be string`);
    assert.equal(typeof en[key], "string", `EN key ${key} must be string`);
    assert.ok(es[key].trim().length > 0, `ES key ${key} must be non-empty`);
    assert.ok(en[key].trim().length > 0, `EN key ${key} must be non-empty`);
    assert.equal(EMOJI_RE.test(es[key]), false, `ES key ${key} contains emoji`);
    assert.equal(EMOJI_RE.test(en[key]), false, `EN key ${key} contains emoji`);
    assert.equal(MOJIBAKE_RE.test(es[key]), false, `ES key ${key} contains UTF-8 mojibake: ${es[key]}`);
    assert.equal(MOJIBAKE_RE.test(en[key]), false, `EN key ${key} contains UTF-8 mojibake: ${en[key]}`);

    const esVars = [...es[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    const enVars = [...en[key].matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    assert.deepEqual(enVars, esVars, `Placeholder mismatch in ${key}`);
  }
});

test("SemVer versions are valid and frontend version stays synchronized with package.json", () => {
  const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.match(VERSIONS.frontend, SEMVER_PATTERN);
  assert.match(VERSIONS.backend, SEMVER_PATTERN);
  assert.equal(VERSIONS.frontend, pkg.version);
  assert.equal(VERSION_STAMP, `FE v${VERSIONS.frontend} · BE v${VERSIONS.backend}`);
});

test("technical artifacts contain zero emojis and Spanish docs contain zero UTF-8 mojibake", () => {
  assert.equal(hasSpanishMojibake("Espa?ol"), true);
  assert.equal(hasSpanishMojibake("informaci?n"), true);
  assert.equal(
    hasSpanishMojibake('TREASURY_PG_URI="postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=require"'),
    false,
  );
  assert.equal(
    hasSpanishMojibake('TREASURY_PG_URI="postgresql://postgres.<ref>:<password>@host:5432/postgres?sslmode=require" con ?error'),
    true,
  );

  const root = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
  const skipDirs = new Set(["node_modules", ".next", ".git", ".venv-ci", "__pycache__", "dist", "build"]);
  const codeExts = new Set([".ts", ".tsx", ".js", ".mjs", ".py", ".sql", ".md", ".sh", ".css", ".yml", ".yaml"]);

  function walk(dir, out = []) {
    if (!fs.existsSync(dir)) return out;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, out);
      else if (codeExts.has(path.extname(entry.name).toLowerCase())) out.push(full);
    }
    return out;
  }

  const targets = [
    ...walk(path.join(root, "app")),
    ...walk(path.join(root, "lib")),
    ...walk(path.join(root, "server")),
    ...walk(path.join(root, "workers")),
    ...walk(path.join(root, "docs")),
    ...walk(path.join(root, "scripts")),
    ...walk(path.join(root, "tests")),
    path.join(root, "README.md"),
    path.join(root, "README.en.md"),
  ];

  for (const file of targets) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, "utf8");
    const rel = path.relative(root, file);
    assert.equal(EMOJI_RE.test(text), false, `Emoji found in ${rel}`);
    if (rel === "README.md" || (rel.startsWith(`docs${path.sep}`) && !rel.startsWith(`docs${path.sep}en${path.sep}`) && rel.endsWith(".md"))) {
      for (const line of text.split(/\r?\n/)) {
        assert.equal(hasSpanishMojibake(line), false, `UTF-8 mojibake in ${rel}: ${line.slice(0, 80)}`);
      }
    }
  }
});
