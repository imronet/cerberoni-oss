-- Apply after server/cinema/07-cinema-library-view.sql and server/cerberoni/03-oracle-monitor.sql.
-- Protects public.cinema_upsert_catalog with ORACLE_USAGE_WRITE_KEY (matching cinema_cache_title_detail)
-- so arbitrary authenticated clients cannot poison homelab_private.cinema_title_catalog.
begin;
set local search_path = '';

drop function if exists public.cinema_upsert_catalog(jsonb);

create or replace function public.cinema_upsert_catalog(p_key text, p_entries jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  entry jsonb;
  v_type text;
  v_id integer;
  v_title text;
  v_creator text;
  v_year text;
  v_genres text[];
  v_keywords text[];
  v_poster text;
  v_avg numeric(4,2);
  v_count integer;
  stored integer := 0;
begin
  if auth.uid() is null or p_key is null or char_length(p_key) <> 64 or not exists (
    select 1 from homelab_private.oracle_monitor_settings
    where singleton and writer_digest = sha256(convert_to(p_key, 'UTF8'))
  ) then
    raise sqlstate '42501';
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' or jsonb_array_length(p_entries) > 40 then
    raise sqlstate '22023';
  end if;

  for entry in select value from jsonb_array_elements(p_entries) loop
    v_type := entry->>'media_type';
    v_id := case when coalesce(entry->>'tmdb_id', '') ~ '^[1-9]\d*$' then (entry->>'tmdb_id')::integer else null end;
    v_title := left(trim(coalesce(entry->>'title', '')), 250);
    if v_type not in ('movie', 'tv') or v_id is null or v_title = '' then continue; end if;
    v_creator := nullif(left(trim(coalesce(entry->>'creator', '')), 200), '');
    v_year := case when coalesce(entry->>'release_year', '') ~ '^\d{4}$' then entry->>'release_year' else null end;
    v_poster := case when coalesce(entry->>'poster_path', '') ~ '^/[a-zA-Z0-9_-]+\.(jpe?g|png|webp)$' then entry->>'poster_path' else null end;
    v_avg := case when jsonb_typeof(entry->'vote_average') = 'number' then greatest(0, least(10, (entry->>'vote_average')::numeric)) else null end;
    v_count := case when jsonb_typeof(entry->'vote_count') = 'number' then greatest(0, (entry->>'vote_count')::integer) else null end;
    v_genres := case when jsonb_typeof(entry->'genres') = 'array' then coalesce((
      select array_agg(tag) from (
        select distinct left(trim(value), 45) as tag
        from jsonb_array_elements_text(entry->'genres') as value
        where trim(value) <> '' limit 6
      ) g
    ), '{}'::text[]) else '{}'::text[] end;
    v_keywords := case when jsonb_typeof(entry->'keywords') = 'array' then coalesce((
      select array_agg(tag) from (
        select distinct left(lower(trim(value)), 45) as tag
        from jsonb_array_elements_text(entry->'keywords') as value
        where trim(value) <> '' limit 8
      ) k
    ), '{}'::text[]) else '{}'::text[] end;

    insert into homelab_private.cinema_title_catalog
      (media_type, tmdb_id, title, creator, release_year, genres, keywords, poster_path, vote_average, vote_count, refreshed_at)
    values (v_type, v_id, v_title, v_creator, v_year, v_genres, v_keywords, v_poster, v_avg, v_count, now())
    on conflict (media_type, tmdb_id) do update set
      title = excluded.title,
      creator = coalesce(excluded.creator, homelab_private.cinema_title_catalog.creator),
      release_year = coalesce(excluded.release_year, homelab_private.cinema_title_catalog.release_year),
      genres = case when cardinality(excluded.genres) > 0 then excluded.genres else homelab_private.cinema_title_catalog.genres end,
      keywords = case when cardinality(excluded.keywords) > 0 then excluded.keywords else homelab_private.cinema_title_catalog.keywords end,
      poster_path = coalesce(excluded.poster_path, homelab_private.cinema_title_catalog.poster_path),
      vote_average = coalesce(excluded.vote_average, homelab_private.cinema_title_catalog.vote_average),
      vote_count = coalesce(excluded.vote_count, homelab_private.cinema_title_catalog.vote_count),
      refreshed_at = now();
    stored := stored + 1;
  end loop;
  return stored;
end;
$$;

revoke all on function public.cinema_upsert_catalog(text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.cinema_upsert_catalog(text, jsonb) to authenticated;

commit;
