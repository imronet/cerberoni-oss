import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PGlite } from "@electric-sql/pglite";

const migration = (path) => readFile(new URL("../server/" + path, import.meta.url), "utf8");

test("Jellyfin publishes a fingerprint only after the atomic final batch", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    create role anon;
    create role authenticated;
    create role service_role;
    create schema homelab_private;
    create table homelab_private.cinema_jellyfin_links(
      user_id uuid primary key, active boolean, library_fingerprint text,
      last_sync_at timestamptz, next_sync_at timestamptz, sync_error text, updated_at timestamptz
    );
    create table homelab_private.catalog_test (final boolean);
    create function public.cinema_sync_jellyfin_library(uuid, jsonb, uuid, boolean)
    returns jsonb language sql as $$
      insert into homelab_private.catalog_test values ($4) returning '{}'::jsonb
    $$;
    create function public.cinema_store_jellyfin_sync(
      p_user uuid, p_rows jsonb, p_error text default null,
      p_retry_seconds integer default null, p_fingerprint text default null
    ) returns integer language plpgsql as $$
    begin
      if jsonb_typeof(p_rows) <> 'array' then raise sqlstate '22023'; end if;
      update homelab_private.cinema_jellyfin_links set library_fingerprint = p_fingerprint where user_id = p_user;
      return jsonb_array_length(p_rows);
    end $$;
  `);
  await db.exec(await migration("cinema/10-jellyfin-sync-finalization.sql"));
  const id = "12345678-0000-4000-8000-000000000001";
  const previous = "a".repeat(64);
  const next = "b".repeat(64);
  const fingerprint = async () => (await db.query("select library_fingerprint from homelab_private.cinema_jellyfin_links")).rows[0].library_fingerprint;
  await db.query("insert into homelab_private.cinema_jellyfin_links values ($1, true, $2)", [id, previous]);
  await db.query("select public.cinema_stage_jellyfin_sync($1, '[]', $1)", [id]);
  assert.equal(await fingerprint(), null);
  const touch = await db.query("select public.cinema_touch_jellyfin_sync($1, $2) as ok", [id, previous]);
  assert.equal(touch.rows[0].ok, false);
  await assert.rejects(db.query("select public.cinema_finalize_jellyfin_sync($1, '[]', $1, '{}', $2)", [id, next]), { code: "22023" });
  assert.equal(await fingerprint(), null);
  assert.deepEqual((await db.query("select final from homelab_private.catalog_test")).rows, [{ final: false }]);
  await db.query("select public.cinema_finalize_jellyfin_sync($1, '[]', $1, '[]', $2)", [id, next]);
  assert.equal(await fingerprint(), next);
});

test("cleanup checks live references and keeps the equivalent index on repeat runs", async (t) => {
  const db = await PGlite.create();
  t.after(() => db.close());
  await db.exec(`
    create schema homelab_private;
    create table homelab_private.muse_listens(user_id uuid, listened_at timestamptz);
    create index muse_listens_recent on homelab_private.muse_listens (user_id, listened_at desc);
    create index muse_listens_user_recent on homelab_private.muse_listens (user_id, listened_at desc);
    create function public.cinema_letterboxd_circle_feed(integer) returns integer language sql as $$select 0$$;
    create function homelab_private.try_start_workspace_job() returns boolean language sql as $$select true$$;
    create function public.stale_workflow() returns boolean language sql as $$select homelab_private.try_start_workspace_job()$$;
  `);
  const sql = await migration("security/07-redundant-index-and-wrappers.sql");
  await assert.rejects(db.exec(sql), /still references/);
  await db.exec("rollback; drop function public.stale_workflow();");
  await db.exec(sql);
  await db.exec(sql);
  const { rows } = await db.query(`
    select to_regclass('homelab_private.muse_listens_recent') is not null as retained,
           to_regclass('homelab_private.muse_listens_user_recent') is null as duplicate_gone,
           to_regprocedure('public.cinema_letterboxd_circle_feed(integer)') is null as circle_gone,
           to_regprocedure('homelab_private.try_start_workspace_job()') is null as wrapper_gone
  `);
  assert.deepEqual(rows[0], { retained: true, duplicate_gone: true, circle_gone: true, wrapper_gone: true });
});
