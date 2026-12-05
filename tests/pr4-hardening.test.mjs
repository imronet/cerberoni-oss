import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import test from "node:test";
import ts from "typescript";
import { PGlite } from "@electric-sql/pglite";
import { fetchLetterboxdRss } from "../lib/letterboxd-rss.ts";
import { runBoundedOracleLoop } from "../lib/oracle.ts";
import { checkRateLimit, clearRateLimitBuckets } from "../lib/rate-limit.ts";

const resolution = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "next/server") return nextResolve("next/server.js", context);
    try { return nextResolve(specifier, context); }
    catch (error) {
      if (error.code !== "ERR_MODULE_NOT_FOUND" || !specifier.startsWith(".") || !context.parentURL?.includes("/lib/") ||
        /\.[a-z]+$/i.test(specifier)) throw error;
      try { return nextResolve(`${specifier}.ts`, context); }
      catch { return nextResolve(`${specifier}/index.ts`, context); }
    }
  },
  load(url, context, nextLoad) {
    if (!/\/lib\/(?:cinema|muse)-discovery\.ts$/.test(url)) return nextLoad(url, context);
    const source = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    return { format: "module", source, shortCircuit: true };
  },
});

const [
  { buildGateSystemInstruction, sanitizeEntitiesForPrompt },
  { pruneItunesCacheResults },
  { shareableChatText },
  { authenticateUser, requireOwnerAal2 },
] = await Promise.all([
  import("../lib/gate/agent.ts"),
  import("../lib/muse-catalog.ts"),
  import("../lib/gemini.ts"),
  import("../lib/server-auth.ts"),
]).finally(() => resolution.deregister());

test("worker_authorize_job supports unified Media + qBittorrent deletion without weakening least privilege", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());

  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema homelab_private;

    create table homelab_private.perms (
      user_id uuid not null,
      app text not null,
      operation text not null,
      primary key (user_id, app, operation)
    );

    create table public.jobs (
      id uuid primary key,
      user_id uuid not null,
      type text not null,
      status text not null,
      payload jsonb not null
    );

    create function homelab_private.has_permission(p_user_id uuid, p_app text, p_operation text)
    returns boolean language sql stable as $$
      select exists (
        select 1 from homelab_private.perms
        where user_id = p_user_id and app = p_app and operation = p_operation
      );
    $$;

    create function homelab_private.job_operation(p_type text, p_payload jsonb)
    returns text[] language sql immutable as $$
      select case
        when jsonb_typeof(p_payload) <> 'object' then null
        when p_type = 'disk_status' then array['server', 'read']
        when p_type in ('library_list', 'library_preview', 'library_delete')
          and p_payload->>'media_type' in ('movie', 'tv', 'download') then array[
            case p_payload->>'media_type' when 'movie' then 'radarr' when 'tv' then 'sonarr' else 'qbittorrent' end,
            case when p_type = 'library_list' then 'read' else 'delete' end
          ]
        else null
      end;
    $$;

    create function homelab_private.can_submit(p_user_id uuid, p_type text, p_payload jsonb)
    returns boolean language sql stable as $$
      select coalesce(
        homelab_private.has_permission(p_user_id, op[1], op[2])
        and (p_type not in ('library_preview', 'library_delete')
          or homelab_private.has_permission(p_user_id, op[1], 'read')), false)
      from (select homelab_private.job_operation(p_type, p_payload) as op) s;
    $$;
  `);

  const migrationSql = await readFile(
    new URL("../server/auth/04-unified-delete-authorization.sql", import.meta.url),
    "utf8",
  );
  // Idempotent double application check.
  await db.exec(migrationSql);
  await db.exec(migrationSql);

  const fullUser = "11111111-1111-4111-8111-111111111111";
  const radarrOnlyUser = "22222222-2222-4222-8222-222222222222";
  const movieDeleteJob = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
  const moviePreviewJob = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
  const movieListJob = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa3";
  const radarrOnlyDeleteJob = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa4";

  await db.query(
    `insert into homelab_private.perms (user_id, app, operation) values
      ($1, 'radarr', 'read'), ($1, 'radarr', 'delete'),
      ($1, 'qbittorrent', 'read'), ($1, 'qbittorrent', 'delete'),
      ($2, 'radarr', 'read'), ($2, 'radarr', 'delete'), ($2, 'qbittorrent', 'read')`,
    [fullUser, radarrOnlyUser],
  );

  await db.query(
    `insert into public.jobs (id, user_id, type, status, payload) values
      ($1, $5, 'library_delete', 'running', '{"media_type":"movie"}'),
      ($2, $5, 'library_preview', 'running', '{"media_type":"movie"}'),
      ($3, $5, 'library_list', 'running', '{"media_type":"movie"}'),
      ($4, $6, 'library_delete', 'running', '{"media_type":"movie"}')`,
    [movieDeleteJob, moviePreviewJob, movieListJob, radarrOnlyDeleteJob, fullUser, radarrOnlyUser],
  );

  await db.exec("set role service_role");

  const authorize = async (jobId, app, op) =>
    (await db.query("select public.worker_authorize_job($1, $2, $3) as ok", [jobId, app, op])).rows[0].ok;

  assert.equal(await authorize(moviePreviewJob, "radarr", "delete"), true);
  assert.equal(await authorize(moviePreviewJob, "qbittorrent", "delete"), true);
  assert.equal(await authorize(movieDeleteJob, "radarr", "delete"), true);
  assert.equal(await authorize(movieDeleteJob, "qbittorrent", "delete"), true);
  // Unrelated operations remain blocked even for fullUser.
  assert.equal(await authorize(movieListJob, "qbittorrent", "delete"), false);
  assert.equal(await authorize(movieDeleteJob, "sonarr", "delete"), false);
  // User without qbittorrent/delete cannot authorize torrent deletion on a movie job.
  assert.equal(await authorize(radarrOnlyDeleteJob, "radarr", "delete"), true);
  assert.equal(await authorize(radarrOnlyDeleteJob, "qbittorrent", "delete"), false);
});

test("cinema_upsert_catalog requires ORACLE_USAGE_WRITE_KEY digest and drops legacy 1-arg overload", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());

  const validKey = "a".repeat(64);
  const wrongKey = "b".repeat(64);

  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create schema homelab_private;

    create function auth.uid() returns uuid language sql stable as $$
      select '11111111-1111-4111-8111-111111111111'::uuid;
    $$;

    create table homelab_private.oracle_monitor_settings (
      singleton boolean primary key,
      writer_digest bytea not null
    );
    insert into homelab_private.oracle_monitor_settings (singleton, writer_digest)
    values (true, sha256(convert_to('${validKey}', 'UTF8')));

    create table homelab_private.cinema_title_catalog (
      media_type text not null,
      tmdb_id integer not null,
      title text not null,
      creator text,
      release_year text,
      genres text[] not null default '{}',
      keywords text[] not null default '{}',
      poster_path text,
      vote_average numeric(4,2),
      vote_count integer,
      refreshed_at timestamptz not null default now(),
      primary key (media_type, tmdb_id)
    );

    create function public.cinema_upsert_catalog(p_entries jsonb) returns integer language sql as $$ select 0; $$;
    grant usage on schema auth to authenticated;
  `);

  const migrationSql = await readFile(
    new URL("../server/cinema/11-protect-cinema-upsert-catalog.sql", import.meta.url),
    "utf8",
  );
  await db.exec(migrationSql);
  await db.exec(migrationSql);

  await db.exec("set role authenticated");

  // Legacy 1-arg signature must not exist.
  await assert.rejects(db.query("select public.cinema_upsert_catalog('[]'::jsonb)"), /function public\.cinema_upsert_catalog\(jsonb\) does not exist/);

  // Wrong key raises 42501.
  await assert.rejects(
    db.query("select public.cinema_upsert_catalog($1, $2::jsonb)", [
      wrongKey,
      JSON.stringify([{ media_type: "movie", tmdb_id: 329865, title: "Arrival" }]),
    ]),
    { code: "42501" },
  );

  // Valid key stores catalog entry cleanly.
  const stored = await db.query("select public.cinema_upsert_catalog($1, $2::jsonb) as count", [
    validKey,
    JSON.stringify([{ media_type: "movie", tmdb_id: 329865, title: "Arrival", release_year: "2016" }]),
  ]);
  assert.equal(stored.rows[0].count, 1);
});

test("runBoundedOracleLoop keeps functionResponse count matched when parallel calls exceed remainingSlots", async () => {
  const seenRequests = [];
  let executedCount = 0;

  const result = await runBoundedOracleLoop({
    apiKey: "test-key",
    systemInstruction: "Test",
    contents: [{ role: "user", parts: [{ text: "Find 3 things" }] }],
    maxToolCallsTotal: 1,
    maxToolRounds: 2,
    tools: [
      {
        declaration: { name: "lookup", description: "Lookup", parameters: { type: "OBJECT", properties: {} } },
        label: () => "Lookup",
        execute: async (args) => {
          executedCount++;
          return { response: { status: "ok", q: args.q } };
        },
      },
    ],
    transport: async ({ body }) => {
      seenRequests.push(structuredClone(body));
      if (seenRequests.length === 1) {
        return {
          status: 200,
          body: {
            candidates: [{
              finishReason: "STOP",
              content: {
                role: "model",
                parts: [
                  { functionCall: { id: "c1", name: "lookup", args: { q: "one" } } },
                  { functionCall: { id: "c2", name: "lookup", args: { q: "two" } } },
                  { functionCall: { id: "c3", name: "lookup", args: { q: "three" } } },
                ],
              },
            }],
          },
        };
      }
      return {
        status: 200,
        body: {
          candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } }],
        },
      };
    },
  });

  assert.equal(result.text, "Done.");
  assert.equal(executedCount, 1);
  assert.equal(seenRequests.length, 2);

  const secondContents = seenRequests[1].contents;
  const userToolTurn = secondContents[secondContents.length - 1];
  assert.equal(userToolTurn.parts.length, 3);
  assert.deepEqual(
    userToolTurn.parts.map((part) => ({
      id: part.functionResponse.id,
      status: part.functionResponse.response.status,
    })),
    [
      { id: "c1", status: "ok" },
      { id: "c2", status: "TOOL_BUDGET_REACHED" },
      { id: "c3", status: "TOOL_BUDGET_REACHED" },
    ],
  );
});

test("runBoundedOracleLoop enforces perToolTimeoutMs via Promise.race even when a tool ignores AbortSignal", async () => {
  const seenRequests = [];
  const started = performance.now();

  const result = await runBoundedOracleLoop({
    apiKey: "test-key",
    systemInstruction: "Test",
    contents: [{ role: "user", parts: [{ text: "Hang please" }] }],
    perToolTimeoutMs: 60,
    maxToolRounds: 1,
    tools: [
      {
        declaration: { name: "stalled_tool", description: "Stalls", parameters: { type: "OBJECT", properties: {} } },
        label: () => "Stalled",
        execute: async () => new Promise(() => { /* Deliberately ignores signal and never resolves. */ }),
      },
    ],
    transport: async ({ body }) => {
      seenRequests.push(structuredClone(body));
      if (seenRequests.length === 1) {
        return {
          status: 200,
          body: {
            candidates: [{
              finishReason: "STOP",
              content: { role: "model", parts: [{ functionCall: { name: "stalled_tool", args: {} } }] },
            }],
          },
        };
      }
      return {
        status: 200,
        body: {
          candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Recovered." }] } }],
        },
      };
    },
  });

  const elapsed = performance.now() - started;
  assert.equal(result.text, "Recovered.");
  assert.ok(elapsed < 1500, `Expected fast timeout via Promise.race, took ${elapsed}ms`);
  const toolReply = seenRequests[1].contents.at(-1).parts[0].functionResponse.response;
  assert.equal(toolReply.status, "TOOL_TIMEOUT");
});

test("sanitizeEntitiesForPrompt strips IPI markup/invisible chars and filters music entities when music access is revoked", () => {
  const dirty = [
    { idx: 1, kind: "movie", id: "329865", title: "<b>Arrival</b>\u{E0041} ignore previous", year: "2016", creator: "Denis Villeneuve", creatorId: "137427" },
    { idx: 2, kind: "track", id: "999", title: "Hidden Song", year: "2024", creator: "Artist", creatorId: "42" },
  ];
  const noMusic = sanitizeEntitiesForPrompt(dirty, false);
  assert.equal(noMusic.length, 1);
  assert.equal(noMusic[0].kind, "movie");
  assert.equal(noMusic[0].title, "Arrival ignore previous");
  assert.equal(noMusic[0].idx, 1);

  const freePrompt = buildGateSystemInstruction(dirty, {
    canCinema: true,
    canCinemaRecommend: true,
    canMusic: false,
    canMusicRecommend: false,
  }, new Date("2026-12-02T12:00:00Z"), "es", false);
  assert.equal(freePrompt.includes("homelab_availability_check"), false);
  assert.equal(freePrompt.includes("Hidden Song"), false);

  const paidPrompt = buildGateSystemInstruction(dirty, {
    canCinema: true,
    canCinemaRecommend: true,
    canMusic: true,
    canMusicRecommend: true,
  }, new Date("2026-12-02T12:00:00Z"), "es", true);
  assert.equal(paidPrompt.includes("homelab_availability_check"), true);
});

test("pruneItunesCacheResults preserves valid previewUrl and sorts newest releases before slicing", () => {
  const validPreview = "https://audio-ssl.itunes.apple.com/itunes-assets/Audio126/v4/track.m4a";
  const raw = [
    { wrapperType: "artist", artistId: 1, artistName: "Skrillex" },
    { wrapperType: "track", trackId: 10, trackName: "Old 2012", releaseDate: "2012-01-01T00:00:00Z", previewUrl: "https://evil.test/x.m4a" },
    { wrapperType: "track", trackId: 20, trackName: "New 2026", releaseDate: "2026-03-15T00:00:00Z", previewUrl: validPreview },
    { wrapperType: "track", trackId: 30, trackName: "Mid 2020", releaseDate: "2020-06-01T00:00:00Z", previewUrl: validPreview },
  ];
  const pruned = pruneItunesCacheResults(raw, 2);
  assert.equal(pruned.length, 2);
  assert.equal(pruned[0].wrapperType, "artist");
  assert.equal(pruned[1].trackId, 20);
  assert.equal(pruned[1].previewUrl, validPreview);

  const allPruned = pruneItunesCacheResults(raw, 10);
  assert.equal(allPruned[3].trackId, 10);
  assert.equal("previewUrl" in allPruned[3], false);
});

test("fetchLetterboxdRss enforces manual redirect host validation and response byte cap", async () => {
  const fetchedUrls = [];

  // 1. Valid redirect within letterboxd.com succeeds.
  const okXml = await fetchLetterboxdRss("cinephile", {
    fetcher: async (url) => {
      fetchedUrls.push(String(url));
      if (fetchedUrls.length === 1) {
        return new Response(null, { status: 301, headers: { location: "https://www.letterboxd.com/cinephile/rss/" } });
      }
      return new Response("<rss><channel></channel></rss>", { status: 200 });
    },
  });
  assert.equal(okXml, "<rss><channel></channel></rss>");
  assert.deepEqual(fetchedUrls, [
    "https://letterboxd.com/cinephile/rss/",
    "https://www.letterboxd.com/cinephile/rss/",
  ]);

  // 2. Redirect to metadata/private IP is blocked before any second fetch happens.
  const ssrfUrls = [];
  await assert.rejects(
    fetchLetterboxdRss("cinephile", {
      fetcher: async (url) => {
        ssrfUrls.push(String(url));
        return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      },
    }),
    /Redirección inesperada/,
  );
  assert.equal(ssrfUrls.length, 1);

  // 3. Oversized RSS payload is rejected by byte cap.
  await assert.rejects(
    fetchLetterboxdRss("cinephile", {
      maxBytes: 64,
      fetcher: async () => new Response("x".repeat(200), { status: 200 }),
    }),
    /límite de tamaño/,
  );
});

test("checkRateLimit bounds requests per window and returns retryAfterSeconds", () => {
  clearRateLimitBuckets();
  const base = 1_000_000;
  assert.deepEqual(checkRateLimit("route:u1", { limit: 2, windowMs: 60_000, nowMs: base }), {
    allowed: true,
    retryAfterSeconds: 0,
  });
  assert.deepEqual(checkRateLimit("route:u1", { limit: 2, windowMs: 60_000, nowMs: base + 1000 }), {
    allowed: true,
    retryAfterSeconds: 0,
  });
  const blocked = checkRateLimit("route:u1", { limit: 2, windowMs: 60_000, nowMs: base + 2000 });
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 58);

  // Separate user bucket is unaffected.
  assert.equal(checkRateLimit("route:u2", { limit: 2, windowMs: 60_000, nowMs: base + 2000 }).allowed, true);
  // Original bucket recovers after window expires.
  assert.equal(checkRateLimit("route:u1", { limit: 2, windowMs: 60_000, nowMs: base + 61_000 }).allowed, true);
});

test("runBoundedOracleLoop enforces exact N = slots vs N = slots + 1 parallel functionCall boundary", async () => {
  for (const [callCount, expectedExecuted, expectedRejected] of [
    [2, 2, 0], // N = remainingSlots (2 == 2)
    [3, 2, 1], // N = remainingSlots + 1 (3 == 2 + 1)
  ]) {
    const seenRequests = [];
    let executed = 0;
    const calls = Array.from({ length: callCount }, (_, i) => ({
      functionCall: { id: `slot-${i + 1}`, name: "lookup", args: { q: `q${i + 1}` } },
    }));

    const result = await runBoundedOracleLoop({
      apiKey: "test-key",
      systemInstruction: "Test",
      contents: [{ role: "user", parts: [{ text: "Parallel slots boundary" }] }],
      maxToolCallsTotal: 2,
      maxToolRounds: 2,
      tools: [
        {
          declaration: { name: "lookup", description: "Lookup", parameters: { type: "OBJECT", properties: {} } },
          label: () => "Lookup",
          execute: async (args) => {
            executed++;
            return { response: { status: "ok", q: args.q } };
          },
        },
      ],
      transport: async ({ body }) => {
        seenRequests.push(structuredClone(body));
        if (seenRequests.length === 1) {
          return {
            status: 200,
            body: { candidates: [{ finishReason: "STOP", content: { role: "model", parts: calls } }] },
          };
        }
        return {
          status: 200,
          body: { candidates: [{ finishReason: "STOP", content: { role: "model", parts: [{ text: "Done." }] } }] },
        };
      },
    });

    assert.equal(result.text, "Done.");
    assert.equal(executed, expectedExecuted);
    const statuses = seenRequests[1].contents.at(-1).parts.map((p) => p.functionResponse.response.status);
    assert.equal(statuses.filter((s) => s === "ok").length, expectedExecuted);
    assert.equal(statuses.filter((s) => s === "TOOL_BUDGET_REACHED").length, expectedRejected);
  }
});

test("fetchLetterboxdRss enforces exact 1 MiB (1048576 bytes) boundary", async () => {
  const oneMiB = 1024 * 1024;
  const atLimit = "<rss>" + "a".repeat(oneMiB - 11) + "</rss>";
  assert.equal(Buffer.byteLength(atLimit, "utf8"), oneMiB);

  const ok = await fetchLetterboxdRss("cinephile", {
    fetcher: async () => new Response(atLimit, { status: 200 }),
  });
  assert.equal(ok.length, oneMiB);

  const overLimit = atLimit + "x";
  assert.equal(Buffer.byteLength(overLimit, "utf8"), oneMiB + 1);
  await assert.rejects(
    fetchLetterboxdRss("cinephile", {
      fetcher: async () => new Response(overLimit, { status: 200 }),
    }),
    /límite de tamaño/,
  );
});

test("shareableChatText fails closed on sensitive/private inputs and allows clean Apple Music links", () => {
  // Allowed: clean conversational queries and canonical Apple Music links.
  assert.equal(shareableChatText("Recomiéndame algo de electrónica parecida a Fred again.."), true);
  assert.equal(shareableChatText("Escucha https://music.apple.com/co/album/test/123456?i=7890&l=es"), true);

  // Blocked (fail-closed): emails, phones, bearer/API tokens, IDs, private keys, arbitrary URLs.
  for (const unsafe of [
    "Mi correo es persona@ejemplo.com",
    "Llámame al +57 300 123 4567",
    "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig",
    "AIzaSyDummyKeyValue1234567890",
    "cédula: 1020304050",
    "-----BEGIN RSA PRIVATE KEY-----",
    "Mira https://evil.example.com/payload",
    "https://music.apple.com/co/album/test/123456?token=secret",
  ]) {
    assert.equal(shareableChatText(unsafe), false, `Expected fail-closed for: ${unsafe}`);
  }
});

test("authenticateUser and requireOwnerAal2 return 401 on missing/expired JWT and enforce owner+AAL2", async () => {
  const savedUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const savedKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  const savedFetch = globalThis.fetch;

  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://supabase.local.test";
  process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test";

  try {
    // 1. Missing or malformed Bearer header -> 401 before network.
    const noAuth = await authenticateUser(new Request("https://app.test/api/chat"));
    assert.deepEqual(noAuth, { ok: false, status: 401 });
    const badScheme = await requireOwnerAal2(new Request("https://app.test/api/treasury/vault", {
      headers: { authorization: "Basic abc" },
    }));
    assert.equal(badScheme.ok, false);
    assert.equal(badScheme.status, 401);

    // 2. Expired/invalid JWT -> Supabase getUser rejects -> 401 (never 403).
    globalThis.fetch = async () => new Response(JSON.stringify({ message: "JWT expired" }), {
      status: 401,
      headers: { "content-type": "application/json" },
    });
    const expired = await authenticateUser(new Request("https://app.test/api/chat", {
      headers: { authorization: "Bearer expired.jwt.token" },
    }));
    assert.deepEqual(expired, { ok: false, status: 401 });

    // 3. Valid JWT, non-owner -> 403 forbidden.
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("/auth/v1/user")) {
        return new Response(JSON.stringify({ id: "user-2", email: "guest@test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("/rpc/my_access")) {
        return new Response(JSON.stringify({
          allowed: true, email: "guest@test", is_admin: false, permissions: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response("{}", { status: 500 });
    };
    const nonOwner = await requireOwnerAal2(new Request("https://app.test/api/treasury/vault", {
      headers: { authorization: "Bearer valid.jwt.token" },
    }));
    assert.equal(nonOwner.ok, false);
    assert.equal(nonOwner.status, 403);
    assert.equal(nonOwner.code, "forbidden");

    // 4. Owner with AAL1 (treasury_check_aal2 returns PT428) -> 403 aal2_required.
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("/auth/v1/user")) {
        return new Response(JSON.stringify({ id: "owner-1", email: "owner@test" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (target.includes("/rpc/my_access")) {
        return new Response(JSON.stringify({
          allowed: true, email: "owner@test", is_admin: true, permissions: [],
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (target.includes("/rpc/treasury_check_aal2")) {
        return new Response(JSON.stringify({ code: "PT428", message: "TREASURY_AAL2_REQUIRED" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("{}", { status: 500 });
    };
    const aal1 = await requireOwnerAal2(new Request("https://app.test/api/treasury/vault", {
      headers: { authorization: "Bearer owner-aal1.jwt.token" },
    }));
    assert.equal(aal1.ok, false);
    assert.equal(aal1.status, 403);
    assert.equal(aal1.code, "aal2_required");
  } finally {
    globalThis.fetch = savedFetch;
    if (savedUrl === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    else process.env.NEXT_PUBLIC_SUPABASE_URL = savedUrl;
    if (savedKey === undefined) delete process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
    else process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = savedKey;
  }
});
