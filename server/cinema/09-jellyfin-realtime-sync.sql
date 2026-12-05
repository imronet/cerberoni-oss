-- CERBERONI: Near-real-time local Jellyfin sync (1-minute cadence with SHA-256 fingerprint
-- no-op fast path, 15-second manual sync cooldown, and last_sync_at in cinema_library_catalog).
-- Apply after server/cinema/07-cinema-library-view.sql and 08-jellyfin-sync-cadence.sql.

begin;
set local search_path = '';

-- 1. Store deterministic SHA-256 fingerprint of the last synced Jellyfin snapshot to skip unchanged DB writes.
alter table homelab_private.cinema_jellyfin_links
  add column if not exists library_fingerprint text check (
    library_fingerprint is null or char_length(library_fingerprint) <= 64
  );

-- 2. Lower manual Jellyfin sync cooldown from 5 minutes to 15 seconds (anti-double-click only)
--    and clear library_fingerprint so a manual refresh forces a full snapshot write.
create or replace function public.cinema_request_jellyfin_sync()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  link homelab_private.cinema_jellyfin_links%rowtype;
begin
  select * into link from homelab_private.cinema_jellyfin_links where user_id = account and active;
  if not found then raise sqlstate '42501'; end if;
  if link.last_sync_at is not null and link.last_sync_at > now() - interval '15 seconds' then
    raise sqlstate 'PT429' using message = 'Ya se sincronizó Jellyfin hace un momento.';
  end if;
  update homelab_private.cinema_jellyfin_links
  set next_sync_at = now(),
      library_fingerprint = null,
      sync_error = null,
      updated_at = now()
  where user_id = account and active;
  return public.cinema_letterboxd_settings();
end;
$$;

-- 3. Return library_fingerprint alongside due Jellyfin sync accounts (additive column, service_role only).
drop function if exists public.cinema_jellyfin_sync_due();
create or replace function public.cinema_jellyfin_sync_due()
returns table (user_id uuid, jellyfin_user text, library_fingerprint text)
language sql stable security definer set search_path = '' as $$
  select j.user_id, j.jellyfin_user, j.library_fingerprint
  from homelab_private.cinema_jellyfin_links j
  where j.active and j.next_sync_at <= now()
    and homelab_private.has_permission(j.user_id, 'seerr', 'search')
  order by j.next_sync_at asc
  limit 10;
$$;

-- 4. Update cinema_store_jellyfin_sync to 1-minute cadence and persist library_fingerprint.
drop function if exists public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer);
create or replace function public.cinema_store_jellyfin_sync(
  p_user uuid,
  p_rows jsonb,
  p_error text default null,
  p_retry_seconds integer default null,
  p_fingerprint text default null
)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  entry jsonb;
  v_type text;
  v_id integer;
  v_title text;
  v_year text;
  v_rating numeric(3,1);
  v_watched timestamptz;
  v_genres text[];
  v_fp text := nullif(left(trim(coalesce(p_fingerprint, '')), 64), '');
  stored integer := 0;
begin
  if p_user is null then raise sqlstate '22023'; end if;
  if not exists (select 1 from homelab_private.cinema_jellyfin_links where user_id = p_user and active) then
    return 0;
  end if;

  if p_error is not null and trim(p_error) <> '' then
    update homelab_private.cinema_jellyfin_links
    set sync_error = left(trim(p_error), 220),
        next_sync_at = now() + make_interval(secs => greatest(60, least(coalesce(p_retry_seconds, 300), 86400))),
        updated_at = now()
    where user_id = p_user and active;
    return 0;
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 300 then
    raise sqlstate '22023';
  end if;

  for entry in select value from jsonb_array_elements(p_rows) loop
    v_type := entry->>'media_type';
    v_id := case when coalesce(entry->>'tmdb_id', '') ~ '^[1-9]\d*$' then (entry->>'tmdb_id')::integer else null end;
    v_title := left(trim(coalesce(entry->>'title', '')), 250);
    if v_type not in ('movie', 'tv') or v_id is null or v_title = '' then continue; end if;
    v_year := case when coalesce(entry->>'release_year', '') ~ '^\d{4}$' then entry->>'release_year' else null end;
    v_rating := case when coalesce((entry->>'is_favorite')::boolean, false) then 4.5 else null end;
    v_watched := case when coalesce(entry->>'watched_at', '') ~ '^\d{4}-\d{2}-\d{2}'
      then (entry->>'watched_at')::timestamptz else now() end;
    v_genres := case when jsonb_typeof(entry->'genres') = 'array' then coalesce((
      select array_agg(tag) from (
        select distinct left(trim(value), 45) as tag
        from jsonb_array_elements_text(entry->'genres') as value
        where trim(value) <> '' limit 6
      ) g
    ), '{}'::text[]) else '{}'::text[] end;

    insert into homelab_private.cinema_watched(user_id, media_type, tmdb_id, title, release_year, rating, source, watched_at)
    values (p_user, v_type, v_id, v_title, v_year, v_rating, 'jellyfin', v_watched)
    on conflict (user_id, media_type, tmdb_id) do update set
      rating = coalesce(homelab_private.cinema_watched.rating, excluded.rating),
      watched_at = greatest(excluded.watched_at, homelab_private.cinema_watched.watched_at);

    insert into homelab_private.cinema_title_catalog(media_type, tmdb_id, title, release_year, genres, refreshed_at)
    values (v_type, v_id, v_title, v_year, v_genres, now())
    on conflict (media_type, tmdb_id) do update set
      title = coalesce(homelab_private.cinema_title_catalog.title, excluded.title),
      release_year = coalesce(homelab_private.cinema_title_catalog.release_year, excluded.release_year),
      genres = case when cardinality(homelab_private.cinema_title_catalog.genres) > 0
                    then homelab_private.cinema_title_catalog.genres else excluded.genres end;

    stored := stored + 1;
  end loop;

  update homelab_private.cinema_jellyfin_links
  set last_sync_at = now(),
      next_sync_at = now() + interval '1 minute',
      library_fingerprint = coalesce(v_fp, library_fingerprint),
      sync_error = null,
      synced_count = stored,
      updated_at = now()
  where user_id = p_user and active;

  if stored > 0 then
    update homelab_private.cinema_discovery_runs set stale = true where user_id = p_user and not stale;
  end if;
  return stored;
end;
$$;

-- 5. Fast-path touch RPC when Jellyfin snapshot fingerprint is unchanged (zero catalog/watched writes).
create or replace function public.cinema_touch_jellyfin_sync(
  p_user uuid,
  p_fingerprint text
)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_fp text := nullif(left(trim(coalesce(p_fingerprint, '')), 64), '');
begin
  if p_user is null or v_fp is null then raise sqlstate '22023'; end if;
  update homelab_private.cinema_jellyfin_links
  set last_sync_at = now(),
      next_sync_at = now() + interval '1 minute',
      library_fingerprint = v_fp,
      sync_error = null,
      updated_at = now()
  where user_id = p_user and active;
  return found;
end;
$$;

-- 6. Include last_sync_at in cinema_library_catalog() so Biblioteca can observe live sync completion.
create or replace function public.cinema_library_catalog()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_library_account();
  has_own_sync boolean;
  account_web_url text;
  effective_last_sync timestamptz;
  items_json jsonb;
begin
  select exists (
    select 1 from homelab_private.jellyfin_library_items where user_id = account
  ) into has_own_sync;

  select j.web_url, j.last_sync_at into account_web_url, effective_last_sync
  from homelab_private.cinema_jellyfin_links j
  where j.user_id = account and j.active;

  if effective_last_sync is null then
    select max(j.last_sync_at) into effective_last_sync
    from homelab_private.cinema_jellyfin_links j
    where j.active;
  end if;

  with source_items as (
    select
      l.jellyfin_item_id, l.media_type, l.tmdb_id, l.title, l.year, l.genres, l.date_added,
      l.is_watched as source_watched
    from homelab_private.jellyfin_library_items l
    where has_own_sync and l.user_id = account

    union all

    select
      s.jellyfin_item_id, s.media_type, s.tmdb_id, s.title, s.year, s.genres, s.date_added,
      false as source_watched
    from (
      select distinct on (l.media_type, l.tmdb_id)
        l.jellyfin_item_id, l.media_type, l.tmdb_id, l.title, l.year, l.genres, l.date_added
      from homelab_private.jellyfin_library_items l
      where not has_own_sync
      order by l.media_type, l.tmdb_id, l.synced_at desc
    ) s
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'jellyfin_item_id', src.jellyfin_item_id,
    'media_type', src.media_type,
    'tmdb_id', src.tmdb_id,
    'title', coalesce(c.title, src.title),
    'source_title', src.title,
    'year', coalesce(c.release_year, src.year),
    'genres', case when cardinality(c.genres) > 0 then to_jsonb(c.genres) else to_jsonb(src.genres) end,
    'date_added', src.date_added,
    'poster_path', c.poster_path,
    'overview', c.overview,
    'runtime_minutes', c.runtime_minutes,
    'seasons_count', c.seasons_count,
    'creator', c.creator,
    'rating', c.vote_average,
    'is_watched', coalesce(f.watched_override, (w.tmdb_id is not null or src.source_watched)),
    'feedback', case when f.decision in ('more', 'hide') then f.decision else null end
  ) order by src.date_added desc nulls last, coalesce(c.title, src.title) asc), '[]'::jsonb)
  into items_json
  from source_items src
  left join homelab_private.cinema_title_catalog c
    on c.media_type = src.media_type and c.tmdb_id = src.tmdb_id
  left join homelab_private.cinema_watched w
    on w.user_id = account and w.media_type = src.media_type and w.tmdb_id = src.tmdb_id
  left join homelab_private.cinema_discovery_feedback f
    on f.user_id = account and f.media_type = src.media_type and f.tmdb_id = src.tmdb_id;

  return jsonb_build_object(
    'jellyfin_web_url', account_web_url,
    'last_sync_at', effective_last_sync,
    'synced', jsonb_array_length(items_json) > 0,
    'items', items_json
  );
end;
$$;

-- 7. Permissions (least privilege).
revoke all on function
  public.cinema_request_jellyfin_sync(),
  public.cinema_library_catalog()
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_request_jellyfin_sync(),
  public.cinema_library_catalog()
  to authenticated;

revoke all on function
  public.cinema_jellyfin_sync_due(),
  public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer, text),
  public.cinema_touch_jellyfin_sync(uuid, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_jellyfin_sync_due(),
  public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer, text),
  public.cinema_touch_jellyfin_sync(uuid, text)
  to service_role;

-- Pull forward any active links still scheduled on the previous 15-minute window.
update homelab_private.cinema_jellyfin_links
set next_sync_at = now() + interval '1 minute',
    updated_at = now()
where active
  and next_sync_at > now() + interval '1 minute';

commit;
