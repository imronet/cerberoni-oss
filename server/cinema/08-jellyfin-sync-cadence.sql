-- CERBERONI: Reduce automatic Jellyfin library sync cadence from 6 hours to 15 minutes
-- (matching ListenBrainz cadence; local LAN Jellyfin queries take <1 s on Pentium N3530).
-- Zero-downtime incremental migration: preserves signature and service_role-only grants.

begin;

set local search_path = '';

create or replace function public.cinema_store_jellyfin_sync(
  p_user uuid,
  p_rows jsonb,
  p_error text default null,
  p_retry_seconds integer default null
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
  stored integer := 0;
begin
  if p_user is null then raise sqlstate '22023'; end if;
  if not exists (select 1 from homelab_private.cinema_jellyfin_links where user_id = p_user and active) then
    return 0;
  end if;

  if p_error is not null and trim(p_error) <> '' then
    update homelab_private.cinema_jellyfin_links
    set sync_error = left(trim(p_error), 220),
        next_sync_at = now() + make_interval(secs => greatest(300, least(coalesce(p_retry_seconds, 1800), 86400))),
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
      next_sync_at = now() + interval '15 minutes',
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

revoke all on function
  public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer)
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer)
  to service_role;

-- Pull forward any active links still scheduled on the legacy 6-hour window.
update homelab_private.cinema_jellyfin_links
set next_sync_at = now() + interval '15 minutes',
    updated_at = now()
where active
  and next_sync_at > now() + interval '15 minutes';

commit;
