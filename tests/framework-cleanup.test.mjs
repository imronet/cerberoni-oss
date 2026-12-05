import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { avatarPath, displayName, profileInitials } from "../lib/account-profile.ts";
import { archiveScope, isArchiveQuery } from "../lib/archive-scope.ts";
import { appleSongPreview } from "../lib/music.ts";
import { formatRelativeRecency } from "../lib/relative-time.ts";
import { sentinelCardHints, suggestCardAccount, validCardAlias } from "../lib/treasury/card-aliases.ts";
import { SENTINEL_COLLAPSED_LIMIT, sentinelView } from "../lib/treasury/sentinel/view.ts";

test("profile and Apple preview validation keep canonical formats", () => {
  assert.equal(displayName("  Élodie Rivera "), "Élodie Rivera");
  assert.equal(displayName("  "), null);
  for (const text of ["x".repeat(65), "line\nbreak", "direction\u202E"]) assert.throws(() => displayName(text));
  assert.equal(profileInitials("Élodie"), "É");
  assert.equal(profileInitials(null, "fallback@example.test"), "F");
  const preview = "https://audio-ssl.itunes.apple.com/example.m4a";
  assert.equal(appleSongPreview("https://music.apple.com/co/album/example/42?i=10", preview), preview);
  assert.equal(appleSongPreview("https://music.apple.com/co/album/example/42", preview), null);
  assert.equal(appleSongPreview("https://music.apple.com/co/song/example/10", "https://example.test/test.m4a"), null);
});

test("Archive scopes keep reads out of Cinema requests and isolate Music", () => {
  assert.deepEqual(archiveScope("media", true), { media: ["request_media"], music: false });
  assert.deepEqual(archiveScope("music", true), { media: null, music: true });
  assert.deepEqual(archiveScope("music", false), { media: null, music: false });
  assert.deepEqual(archiveScope("queries", true).media, ["search_media", "disk_status", "library_list", "library_preview"]);
  assert.ok(archiveScope("all", true).media.includes("library_delete"));
  assert.equal(isArchiveQuery("library_delete"), false);
  assert.equal(isArchiveQuery("library_preview"), true);
});

test("Sentinel card matching requires a unique compatible account and safe hints", () => {
  const accounts = [
    { id: "one", aliases: [{ kind: "last4", value: "4321" }, { kind: "wallet_name", value: "Mi Débito" }] },
    { id: "two", aliases: [{ kind: "last4", value: "4321" }, { kind: "wallet_name", value: "Viajes" }] },
    { id: "archived", is_archived: true, aliases: [{ kind: "wallet_name", value: "Mi Debito" }] },
  ];
  assert.equal(suggestCardAccount(accounts, sentinelCardHints({ account_hint_last4: "4321" })), null);
  assert.equal(suggestCardAccount(accounts, sentinelCardHints({ account_hint_last4: "4321", wallet_card_name: "mi debito" })), "one");
  assert.equal(suggestCardAccount(accounts, [
    { kind: "wallet_name", value: "Mi débito" }, { kind: "wallet_name", value: "Viajes" },
  ]), null);
  assert.equal(validCardAlias({ kind: "product_hint", value: "1234 5678 9012 3456" }), false);
});

test("Sentinel tabs keep independent counts and page pending rows only in the expanded card", () => {
  const pending = Array.from({ length: 25 }, (_, i) => ({ id: String(i) }));
  const duplicates = [{ incoming: { id: "dupe" } }];
  const inbox = { pending, duplicates, pending_count: 40 };
  const collapsed = sentinelView(inbox, "pending", 0, false);
  assert.deepEqual(
    [collapsed.pendingCount, collapsed.duplicateCount, collapsed.pending.length, collapsed.canPage],
    [40, 1, SENTINEL_COLLAPSED_LIMIT, false],
  );
  assert.equal(sentinelView(inbox, "pending", 0, true).canPage, true);
  const expanded = sentinelView(inbox, "duplicates", 0, true);
  assert.deepEqual([expanded.pending, expanded.duplicates, expanded.canPage], [[], duplicates, false]);
});

test("formatRelativeRecency classifies fresh, idle, and stale telemetry deterministically", () => {
  const nowMs = Date.parse("2026-12-02T12:00:00Z");
  const fresh = formatRelativeRecency("2026-12-02T11:50:00Z", {
    nowMs,
    intlLocale: "es-CO",
    justNowLabel: "ahora",
  });
  assert.equal(fresh?.tone, "fresh");
  assert.ok(fresh?.relative.includes("10"));

  const justNow = formatRelativeRecency("2026-12-02T11:59:40Z", {
    nowMs,
    intlLocale: "en-US",
    justNowLabel: "just now",
  });
  assert.equal(justNow?.tone, "fresh");
  assert.equal(justNow?.relative, "just now");

  const idle = formatRelativeRecency("2026-11-29T12:00:00Z", {
    nowMs,
    intlLocale: "es-CO",
    justNowLabel: "ahora",
  });
  assert.equal(idle?.tone, "idle");

  const stale = formatRelativeRecency("2026-11-01T12:00:00Z", {
    nowMs,
    intlLocale: "en-US",
    justNowLabel: "just now",
  });
  assert.equal(stale?.tone, "stale");
  assert.equal(formatRelativeRecency(null, { nowMs, intlLocale: "es-CO", justNowLabel: "ahora" }), null);
});

test("profile RPCs and private avatar Storage policies isolate accounts", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create schema homelab_private;
    create schema storage;
    create table homelab_private.accounts(email text primary key, enabled boolean);
    create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
    create table storage.objects(bucket_id text, name text, primary key(bucket_id, name));
    alter table storage.objects enable row level security;
    grant usage on schema storage, auth to authenticated, anon;
    grant select, insert, update, delete on storage.objects to authenticated;
    create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid')::uuid$$;
    create function auth.role() returns text language sql stable as $$select 'authenticated'::text$$;
    create function homelab_private.google_session() returns boolean language sql stable as $$select true$$;
    create function homelab_private.account_email(uuid) returns text language sql stable as
      $$select email from homelab_private.accounts where enabled and email = $1::text$$;
    create policy preexisting_broad_policy on storage.objects to authenticated using (true) with check (true);
  `);
  const sql = await readFile(new URL("../server/auth/03-account-profile.sql", import.meta.url), "utf8");
  await db.exec(sql);
  await db.exec(sql);
  const one = "a3333333-3333-4333-8333-333333333331";
  const two = "a3333333-3333-4333-8333-333333333332";
  const disabled = "a3333333-3333-4333-8333-333333333333";
  await db.query("insert into homelab_private.accounts values ($1, true), ($2, true), ($3, false)", [one, two, disabled]);
  const [bucket] = (await db.query("select public, file_size_limit, allowed_mime_types from storage.buckets where id = 'avatars'")).rows;
  assert.deepEqual(bucket, { public: false, file_size_limit: 131072, allowed_mime_types: ["image/webp"] });
  await db.exec("set role authenticated");
  const choose = (id) => db.query("select set_config('app.uid', $1, false)", [id]);
  await choose(one);
  await assert.rejects(db.query("insert into storage.objects values ('avatars', $1)", [avatarPath(two)]), { code: "42501" });
  await db.query("insert into storage.objects values ('avatars', $1)", [avatarPath(one)]);
  await assert.rejects(db.query("select public.save_my_account_profile($1, true)", ["x".repeat(65)]), { code: "22023" });
  const update = await db.query("select public.save_my_account_profile('  Élodie  ', true) as p");
  assert.deepEqual(update.rows[0].p, { display_name: "Élodie", avatar_url: avatarPath(one) });
  await choose(two);
  assert.deepEqual((await db.query("select * from storage.objects where bucket_id = 'avatars'")).rows, []);
  assert.deepEqual((await db.query("select public.my_account_profile() as p")).rows[0].p, { display_name: null, avatar_url: null });
  await choose(disabled);
  await assert.rejects(db.query("select public.save_my_account_profile('Name', false)"), { code: "42501" });
});

test("Archive projection filters a user's reads before the page limit and omits confirmation payloads", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema auth;
    create schema homelab_private;
    create function auth.uid() returns uuid language sql stable as $$select current_setting('app.uid')::uuid$$;
    create function homelab_private.google_session() returns boolean language sql stable as $$select true$$;
    create function homelab_private.account_email(uuid) returns text language sql stable as $$select $1::text$$;
    create function homelab_private.has_permission(uuid, text, text) returns boolean language sql stable as $$select true$$;
    create function homelab_private.current_user_can_download_music() returns boolean language sql stable as $$select true$$;
    create table public.jobs(id int, user_id uuid, type text, status text, created_at timestamptz, finished_at timestamptz,
      error text, payload jsonb, result jsonb);
    create table public.music_jobs(id uuid, user_id uuid, finished_at timestamptz, started_at timestamptz);
    create table homelab_private.muse_profiles(user_id uuid, last_sync_at timestamptz);
    create table homelab_private.cinema_jellyfin_links(user_id uuid, last_sync_at timestamptz, active boolean);
    create table homelab_private.telegram_deliveries(job_id uuid, available_at timestamptz, status text);
    grant usage on schema auth to authenticated;
    grant select on public.jobs to authenticated;
    alter table public.jobs enable row level security;
    create policy own_jobs on public.jobs for select to authenticated using (user_id = auth.uid());
  `);
  await db.exec(await readFile(new URL("../server/cerberoni/05-archive-and-gate-telemetry.sql", import.meta.url), "utf8"));
  const user = "a3333333-3333-4333-8333-333333333331";
  await db.query(`insert into public.jobs
    select n, $1::uuid, 'request_media', 'done', now() + make_interval(secs => n), null::timestamptz, null, '{}'::jsonb, '{}'::jsonb
    from generate_series(1, 15) n
    union all
    select 16, $1::uuid, 'library_preview', 'done', now(), null, null, '{"confirmation":"fixture"}', '{"title":"Library title"}'
    union all
    select 17, 'a3333333-3333-4333-8333-333333333332', 'disk_status', 'done', now(), null, null, '{}', '{"free_gb":300}'
  `, [user]);
  await db.query("select set_config('app.uid', $1, false)", [user]);
  await db.exec("set role authenticated");
  const { rows } = await db.query(`select type, payload, result from public.archive_media_jobs
    where type = any($1) order by created_at desc limit 12`, [archiveScope("queries", true).media]);
  assert.deepEqual(rows, [{ type: "library_preview", payload: {}, result: { title: "Library title" } }]);
  assert.equal((await db.query("select public.gate_beast_activity() as telemetry")).rows[0].telemetry.disk, null);
});
