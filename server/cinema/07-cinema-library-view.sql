begin;
set local search_path = '';

-- WorkspaceLibrary & definitive The Cinema -> Biblioteca view:
-- 1. Optional extended TMDB metadata columns on homelab_private.cinema_title_catalog
--    (server-key protected cache writes via cinema_cache_title_detail).
-- 2. Optional per-account Jellyfin web URL on homelab_private.cinema_jellyfin_links
--    (http/https only, never exposed via NEXT_PUBLIC_).
-- 3. Per-account watched_override on homelab_private.cinema_discovery_feedback so manual
--    Like / Dislike / Watched toggles never clobber each other or get reverted by muse_sync.py,
--    and never leak watch history across accounts in The Garden.
-- 4. cinema_library_catalog() RPC + updated cinema_library_unwatched() and cinema_record_feedback().
-- Apply after server/cinema/06-jellyfin-library-sync.sql.

-- 1. Extended TMDB catalog cache columns (zero-downtime additive).
alter table homelab_private.cinema_title_catalog
  add column if not exists overview text check (overview is null or char_length(overview) <= 450),
  add column if not exists runtime_minutes integer check (runtime_minutes is null or runtime_minutes between 1 and 1000),
  add column if not exists seasons_count integer check (seasons_count is null or seasons_count between 1 and 200);

-- 2. Per-account Jellyfin Web URL setting (validated http/https only).
alter table homelab_private.cinema_jellyfin_links
  add column if not exists web_url text check (
    web_url is null or (char_length(web_url) <= 240 and web_url ~* '^https?://[^\s<>"''`\\]+$')
  );

-- 3. Independent per-account watched override (preserves Like/Dislike and survives muse_sync.py).
alter table homelab_private.cinema_discovery_feedback
  add column if not exists watched_override boolean;

alter table homelab_private.cinema_discovery_feedback
  alter column decision drop not null;

-- Helper: any authenticated Google account with Cinema or Library read access.
create or replace function homelab_private.cinema_library_account()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare account uuid := auth.uid();
begin
  if account is null or not homelab_private.google_session() or (
    not homelab_private.has_permission(account, 'seerr', 'search')
    and not homelab_private.has_permission(account, 'radarr', 'read')
    and not homelab_private.has_permission(account, 'sonarr', 'read')
  ) then
    raise exception 'No tienes permiso para ver la biblioteca de The Cinema.' using errcode = '42501';
  end if;
  return account;
end;
$$;

-- 4. Update cinema_letterboxd_settings to include jellyfin.web_url.
create or replace function public.cinema_letterboxd_settings()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  return jsonb_build_object(
    'feeds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'username', f.username,
        'role', f.role,
        'last_sync_at', f.last_sync_at,
        'sync_error', f.sync_error,
        'entries', (
          select count(*) from homelab_private.cinema_letterboxd_entries e
          where e.user_id = account and e.username = f.username
        )
      ) order by (f.role = 'self') desc, f.created_at asc)
      from homelab_private.cinema_letterboxd_feeds f
      where f.user_id = account and f.active
    ), '[]'::jsonb),
    'jellyfin', (
      select jsonb_build_object(
        'username', j.jellyfin_user,
        'web_url', j.web_url,
        'last_sync_at', j.last_sync_at,
        'next_sync_at', j.next_sync_at,
        'sync_error', j.sync_error,
        'synced_count', j.synced_count
      )
      from homelab_private.cinema_jellyfin_links j
      where j.user_id = account and j.active
    ),
    'watched_count', (select count(*) from homelab_private.cinema_watched where user_id = account)
  );
end;
$$;

-- 5. Save/clear per-account Jellyfin web URL in The Cinema settings.
create or replace function public.cinema_save_jellyfin_web_url(p_url text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  clean text := nullif(rtrim(trim(coalesce(p_url, '')), '/'), '');
begin
  if clean is not null and (
    char_length(clean) > 240
    or clean !~* '^https?://[^\s<>"''`\\]+$'
    or clean ~ '[\x00-\x1f\x7f?#]'
  ) then
    raise exception 'URL web de Jellyfin inválida' using errcode = '22023';
  end if;

  update homelab_private.cinema_jellyfin_links
  set web_url = clean, updated_at = now()
  where user_id = account and active;
  if not found then
    raise exception 'Vincula primero tu usuario de Jellyfin' using errcode = '42501';
  end if;

  return public.cinema_letterboxd_settings();
end;
$$;

-- 6. Server-only TMDB detail & poster cache writer (prevents arbitrary client catalog poisoning).
create or replace function public.cinema_cache_title_detail(p_key text, p_entries jsonb)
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
  v_overview text;
  v_runtime integer;
  v_seasons integer;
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

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' or jsonb_array_length(p_entries) > 24 then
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
    v_overview := nullif(left(trim(regexp_replace(coalesce(entry->>'overview', ''), '[\x00-\x1f\x7f]', '', 'g')), 400), '');
    v_runtime := case
      when jsonb_typeof(entry->'runtime_minutes') = 'number'
        and (entry->>'runtime_minutes')::integer between 1 and 1000
      then (entry->>'runtime_minutes')::integer else null end;
    v_seasons := case
      when jsonb_typeof(entry->'seasons_count') = 'number'
        and (entry->>'seasons_count')::integer between 1 and 200
      then (entry->>'seasons_count')::integer else null end;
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

    insert into homelab_private.cinema_title_catalog (
      media_type, tmdb_id, title, creator, release_year, genres, keywords,
      poster_path, overview, runtime_minutes, seasons_count, vote_average, vote_count, refreshed_at
    )
    values (
      v_type, v_id, v_title, v_creator, v_year, v_genres, v_keywords,
      v_poster, v_overview, v_runtime, v_seasons, v_avg, v_count, now()
    )
    on conflict (media_type, tmdb_id) do update set
      title = excluded.title,
      creator = coalesce(excluded.creator, homelab_private.cinema_title_catalog.creator),
      release_year = coalesce(excluded.release_year, homelab_private.cinema_title_catalog.release_year),
      genres = case when cardinality(excluded.genres) > 0 then excluded.genres else homelab_private.cinema_title_catalog.genres end,
      keywords = case when cardinality(excluded.keywords) > 0 then excluded.keywords else homelab_private.cinema_title_catalog.keywords end,
      poster_path = coalesce(excluded.poster_path, homelab_private.cinema_title_catalog.poster_path),
      overview = coalesce(excluded.overview, homelab_private.cinema_title_catalog.overview),
      runtime_minutes = coalesce(excluded.runtime_minutes, homelab_private.cinema_title_catalog.runtime_minutes),
      seasons_count = coalesce(excluded.seasons_count, homelab_private.cinema_title_catalog.seasons_count),
      vote_average = coalesce(excluded.vote_average, homelab_private.cinema_title_catalog.vote_average),
      vote_count = coalesce(excluded.vote_count, homelab_private.cinema_title_catalog.vote_count),
      refreshed_at = now();
    stored := stored + 1;
  end loop;

  return stored;
end;
$$;

-- 7. Full Biblioteca catalog RPC (per-account isolated watched/feedback, shared fallback without leaking owner watch history).
create or replace function public.cinema_library_catalog()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_library_account();
  has_own_sync boolean;
  account_web_url text;
  items_json jsonb;
begin
  select exists (
    select 1 from homelab_private.jellyfin_library_items where user_id = account
  ) into has_own_sync;

  select j.web_url into account_web_url
  from homelab_private.cinema_jellyfin_links j
  where j.user_id = account and j.active;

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
    'synced', jsonb_array_length(items_json) > 0,
    'items', items_json
  );
end;
$$;

-- 8. Update cinema_library_unwatched to honor per-account watched_override precedence cleanly.
create or replace function public.cinema_library_unwatched(
  p_kind text default 'all',
  p_limit integer default 60
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  safe_limit integer := greatest(1, least(coalesce(p_limit, 60), 120));
  has_own_sync boolean;
  synced_total integer := 0;
  unwatched_total integer := 0;
  items_json jsonb := '[]'::jsonb;
begin
  if p_kind is null or p_kind not in ('all', 'movie', 'tv') then
    raise sqlstate '22023';
  end if;

  select exists (
    select 1 from homelab_private.jellyfin_library_items where user_id = account
  ) into has_own_sync;

  with source_items as (
    select
      l.jellyfin_item_id, l.media_type, l.tmdb_id, l.title, l.year, l.genres, l.date_added,
      l.is_watched as source_watched
    from homelab_private.jellyfin_library_items l
    where has_own_sync and l.user_id = account
      and (p_kind = 'all' or l.media_type = p_kind)

    union all

    select
      s.jellyfin_item_id, s.media_type, s.tmdb_id, s.title, s.year, s.genres, s.date_added,
      false as source_watched
    from (
      select distinct on (l.media_type, l.tmdb_id)
        l.jellyfin_item_id, l.media_type, l.tmdb_id, l.title, l.year, l.genres, l.date_added
      from homelab_private.jellyfin_library_items l
      where not has_own_sync and (p_kind = 'all' or l.media_type = p_kind)
      order by l.media_type, l.tmdb_id, l.synced_at desc
    ) s
  ),
  evaluated as (
    select
      src.*,
      c.title as cat_title,
      c.release_year as cat_year,
      c.genres as cat_genres,
      c.poster_path,
      c.creator,
      c.keywords,
      c.vote_average,
      c.vote_count,
      coalesce(f.watched_override, (w.tmdb_id is not null or src.source_watched)) as effective_watched,
      f.decision as fb_decision
    from source_items src
    left join homelab_private.cinema_title_catalog c
      on c.media_type = src.media_type and c.tmdb_id = src.tmdb_id
    left join homelab_private.cinema_watched w
      on w.user_id = account and w.media_type = src.media_type and w.tmdb_id = src.tmdb_id
    left join homelab_private.cinema_discovery_feedback f
      on f.user_id = account and f.media_type = src.media_type and f.tmdb_id = src.tmdb_id
  )
  select
    count(*),
    count(*) filter (where not effective_watched and coalesce(fb_decision, '') <> 'hide'),
    coalesce((
      select jsonb_agg(jsonb_build_object(
        'jellyfin_item_id', r.jellyfin_item_id,
        'media_type', r.media_type,
        'tmdb_id', r.tmdb_id,
        'title', coalesce(r.cat_title, r.title),
        'year', coalesce(r.cat_year, r.year),
        'genres', case when cardinality(r.cat_genres) > 0 then to_jsonb(r.cat_genres) else to_jsonb(r.genres) end,
        'date_added', r.date_added,
        'poster_path', r.poster_path,
        'creator', r.creator,
        'keywords', coalesce(to_jsonb(r.keywords), '[]'::jsonb),
        'vote_average', r.vote_average,
        'vote_count', r.vote_count
      ))
      from (
        select * from evaluated
        where not effective_watched and coalesce(fb_decision, '') <> 'hide'
        order by date_added desc nulls last, coalesce(cat_title, title) asc
        limit safe_limit
      ) r
    ), '[]'::jsonb)
  into synced_total, unwatched_total, items_json
  from evaluated;

  return jsonb_build_object(
    'synced_total', synced_total,
    'unwatched_total', unwatched_total,
    'items', items_json
  );
end;
$$;

-- 9. Extend cinema_record_feedback for Biblioteca items without clobbering jellyfin_library_items.
-- Supports 'more' | 'hide' | 'seen' | 'unseen' | 'clear'.
create or replace function public.cinema_record_feedback(p_media_type text, p_tmdb_id integer, p_decision text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_library_account();
  candidate jsonb := jsonb_build_object('items', jsonb_build_array(jsonb_build_object('media_type', p_media_type, 'tmdb_id', p_tmdb_id)));
  title_name text;
  title_year text;
begin
  if p_media_type not in ('movie', 'tv') or p_tmdb_id is null or p_tmdb_id <= 0
     or p_decision not in ('more', 'hide', 'seen', 'unseen', 'clear') then
    raise sqlstate '22023';
  end if;

  perform pg_advisory_xact_lock(817421070);
  if not exists (select 1 from homelab_private.cinema_discovery_runs where user_id = account and result @> candidate)
     and not exists (select 1 from public.chat_turns where user_id = account and cinema_recommendations @> candidate)
     and not exists (select 1 from homelab_private.jellyfin_library_items where media_type = p_media_type and tmdb_id = p_tmdb_id) then
    raise sqlstate '42501';
  end if;

  if p_decision in ('more', 'hide') then
    insert into homelab_private.cinema_discovery_feedback(user_id, media_type, tmdb_id, decision, updated_at)
    values (account, p_media_type, p_tmdb_id, p_decision, now())
    on conflict (user_id, media_type, tmdb_id) do update set
      decision = excluded.decision,
      updated_at = now();
  elsif p_decision = 'clear' then
    update homelab_private.cinema_discovery_feedback
    set decision = null, updated_at = now()
    where user_id = account and media_type = p_media_type and tmdb_id = p_tmdb_id;
    delete from homelab_private.cinema_discovery_feedback
    where user_id = account and media_type = p_media_type and tmdb_id = p_tmdb_id
      and decision is null and watched_override is null;
  elsif p_decision = 'seen' then
    insert into homelab_private.cinema_discovery_feedback(user_id, media_type, tmdb_id, decision, watched_override, updated_at)
    values (account, p_media_type, p_tmdb_id, 'seen', true, now())
    on conflict (user_id, media_type, tmdb_id) do update set
      decision = case
        when homelab_private.cinema_discovery_feedback.decision in ('more', 'hide')
          then homelab_private.cinema_discovery_feedback.decision
        else 'seen'
      end,
      watched_override = true,
      updated_at = now();

    select coalesce(c.title, l.title), coalesce(c.release_year, l.year)
      into title_name, title_year
    from (select 1) d
    left join homelab_private.cinema_title_catalog c
      on c.media_type = p_media_type and c.tmdb_id = p_tmdb_id
    left join lateral (
      select title, year from homelab_private.jellyfin_library_items
      where media_type = p_media_type and tmdb_id = p_tmdb_id
      order by (user_id = account) desc, synced_at desc
      limit 1
    ) l on true;

    insert into homelab_private.cinema_watched(user_id, media_type, tmdb_id, title, release_year, source)
    values (account, p_media_type, p_tmdb_id, coalesce(title_name, p_media_type || ':' || p_tmdb_id::text), title_year, 'feedback')
    on conflict (user_id, media_type, tmdb_id) do update set watched_at = now();
  elsif p_decision = 'unseen' then
    insert into homelab_private.cinema_discovery_feedback(user_id, media_type, tmdb_id, decision, watched_override, updated_at)
    values (account, p_media_type, p_tmdb_id, null, false, now())
    on conflict (user_id, media_type, tmdb_id) do update set
      decision = case
        when homelab_private.cinema_discovery_feedback.decision = 'seen' then null
        else homelab_private.cinema_discovery_feedback.decision
      end,
      watched_override = false,
      updated_at = now();

    delete from homelab_private.cinema_watched
    where user_id = account and media_type = p_media_type and tmdb_id = p_tmdb_id and source = 'feedback';
  end if;

  update homelab_private.cinema_discovery_runs set stale = true where user_id = account and not stale;
end;
$$;

revoke all on function homelab_private.cinema_library_account()
  from public, anon, authenticated, service_role;

revoke all on function
  public.cinema_letterboxd_settings(),
  public.cinema_save_jellyfin_web_url(text),
  public.cinema_cache_title_detail(text, jsonb),
  public.cinema_library_catalog(),
  public.cinema_library_unwatched(text, integer),
  public.cinema_record_feedback(text, integer, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_letterboxd_settings(),
  public.cinema_save_jellyfin_web_url(text),
  public.cinema_cache_title_detail(text, jsonb),
  public.cinema_library_catalog(),
  public.cinema_library_unwatched(text, integer),
  public.cinema_record_feedback(text, integer, text)
  to authenticated;

commit;
