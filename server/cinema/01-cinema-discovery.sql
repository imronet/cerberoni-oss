begin;
set local search_path = '';

-- Phase 4: The Cinema Discovery Engine (profiles, watched/Letterboxd history, catalog cache, pool, and feedback).
-- Apply after server/auth/01-google-permissions.sql and server/cerberoni/03-oracle-monitor.sql.

create table if not exists homelab_private.cinema_title_catalog (
  media_type text not null check (media_type in ('movie', 'tv')),
  tmdb_id integer not null check (tmdb_id > 0),
  title text not null check (char_length(title) between 1 and 250),
  creator text check (creator is null or char_length(creator) <= 200),
  release_year text check (release_year is null or release_year ~ '^\d{4}$'),
  genres text[] not null default '{}'::text[],
  keywords text[] not null default '{}'::text[],
  poster_path text check (poster_path is null or char_length(poster_path) <= 120),
  vote_average numeric(4,2),
  vote_count integer check (vote_count is null or vote_count >= 0),
  refreshed_at timestamptz not null default now(),
  primary key (media_type, tmdb_id)
);
create index if not exists cinema_title_catalog_refresh on homelab_private.cinema_title_catalog (refreshed_at);

create table if not exists homelab_private.cinema_watched (
  user_id uuid not null references auth.users(id) on delete cascade,
  media_type text not null check (media_type in ('movie', 'tv')),
  tmdb_id integer not null check (tmdb_id > 0),
  title text not null check (char_length(title) between 1 and 250),
  release_year text check (release_year is null or release_year ~ '^\d{4}$'),
  rating numeric(3,1) check (rating is null or (rating >= 0.5 and rating <= 5.0)),
  source text not null check (source in ('feedback', 'letterboxd')),
  watched_at timestamptz not null default now(),
  primary key (user_id, media_type, tmdb_id)
);
create index if not exists cinema_watched_by_user on homelab_private.cinema_watched (user_id, watched_at desc);

create table if not exists homelab_private.cinema_discovery_feedback (
  user_id uuid not null references auth.users(id) on delete cascade,
  media_type text not null check (media_type in ('movie', 'tv')),
  tmdb_id integer not null check (tmdb_id > 0),
  decision text not null check (decision in ('more', 'hide', 'seen')),
  updated_at timestamptz not null default now(),
  primary key (user_id, media_type, tmdb_id)
);
create index if not exists cinema_feedback_by_user on homelab_private.cinema_discovery_feedback (user_id, updated_at desc);

create table if not exists homelab_private.cinema_discovery_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  cache_key text not null check (char_length(cache_key) between 1 and 100),
  curated boolean not null default false,
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  result jsonb,
  pool jsonb check (pool is null or jsonb_typeof(pool) = 'array'),
  stale boolean not null default false
);
create index if not exists cinema_discovery_by_user on homelab_private.cinema_discovery_runs (user_id, started_at desc);
create index if not exists cinema_discovery_by_time on homelab_private.cinema_discovery_runs (started_at);

alter table homelab_private.cinema_title_catalog enable row level security;
alter table homelab_private.cinema_watched enable row level security;
alter table homelab_private.cinema_discovery_feedback enable row level security;
alter table homelab_private.cinema_discovery_runs enable row level security;

revoke all on homelab_private.cinema_title_catalog, homelab_private.cinema_watched,
  homelab_private.cinema_discovery_feedback, homelab_private.cinema_discovery_runs
  from public, anon, authenticated;

-- Extend AI Monitor to track The Cinema curation calls alongside The Gate and The Muse.
alter table homelab_private.oracle_usage drop constraint if exists oracle_usage_operation_check;
alter table homelab_private.oracle_usage
  add constraint oracle_usage_operation_check
  check (operation in ('chat', 'muse_rerank', 'muse_curate', 'cinema_curate'));

create or replace function public.admin_oracle_usage()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare report jsonb;
begin
  perform homelab_private.require_inner_sanctum();
  with grouped as (
    select case
        when u.operation = 'chat' then 'The Gate'
        when u.operation = 'cinema_curate' then 'The Cinema'
        else 'The Muse'
      end as module,
      u.operation, u.model, a.email,
      count(*) as requests, count(*) filter (where u.status not between 200 and 299) as errors,
      count(*) filter (where u.status = 429) as limited,
      count(*) filter (where u.input_tokens is null) as unreported,
      coalesce(sum(u.input_tokens), 0) as input, coalesce(sum(u.output_tokens), 0) as output,
      coalesce(sum(u.thinking_tokens), 0) as thinking, coalesce(sum(u.searches), 0) as searches,
      coalesce(sum(u.estimated_usd), 0) as cost, count(*) filter (where not u.free_tier and u.estimated_usd is null) as unrated
    from homelab_private.oracle_usage u left join auth.users a on a.id = u.user_id
    where u.recorded_at >= (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')
    group by 1, u.operation, u.model, a.email
  )
  select jsonb_build_object('configured', s.writer_digest is not null, 'budget', s.monthly_budget,
    'rows', coalesce((select jsonb_agg(to_jsonb(g) order by g.module, g.model, g.operation, g.email) from grouped g), '[]'::jsonb))
  into report from homelab_private.oracle_monitor_settings s where s.singleton;
  return report;
end;
$$;

create or replace function homelab_private.cinema_account()
returns uuid language plpgsql stable security definer set search_path = '' as $$
declare account uuid := auth.uid();
begin
  if account is null or not homelab_private.google_session()
     or not homelab_private.has_permission(account, 'seerr', 'search') then
    raise exception 'No tienes permiso para explorar The Cinema.' using errcode = '42501';
  end if;
  return account;
end;
$$;

-- Multi-horizon Cinema profile combining requests, positive feedback, and watched/rated history.
create or replace function public.cinema_recommendation_profile()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  return (
    with signals as (
      -- Explicit positive feedback ("more")
      select f.media_type, f.tmdb_id, coalesce(c.title, f.media_type || ':' || f.tmdb_id::text) as title,
        'recent'::text as tier, 100 as priority, f.updated_at as at
      from homelab_private.cinema_discovery_feedback f
      left join homelab_private.cinema_title_catalog c on c.media_type = f.media_type and c.tmdb_id = f.tmdb_id
      where f.user_id = account and f.decision = 'more'

      union all

      -- Completed or active media requests in CERBERONI
      select j.payload->>'media_type' as media_type, (j.payload->>'tmdb_id')::integer as tmdb_id,
        coalesce(nullif(trim(j.payload->>'display_title'), ''), c.title, (j.payload->>'media_type') || ':' || (j.payload->>'tmdb_id')) as title,
        case when j.created_at >= now() - interval '30 days' then 'recent'
             when j.created_at >= now() - interval '365 days' then 'core'
             else 'classic' end as tier,
        90 as priority, j.created_at as at
      from public.jobs j
      left join homelab_private.cinema_title_catalog c
        on c.media_type = j.payload->>'media_type' and c.tmdb_id = (j.payload->>'tmdb_id')::integer
      where j.user_id = account and j.type = 'request_media' and j.status in ('pending', 'running', 'done')
        and j.payload->>'media_type' in ('movie', 'tv')
        and coalesce(j.payload->>'tmdb_id', '') ~ '^[1-9]\d*$'

      union all

      -- Watched / rated titles (Letterboxd imports and "seen" titles with rating >= 3.5 or unrated recent)
      select w.media_type, w.tmdb_id, w.title,
        case when w.watched_at >= now() - interval '60 days' then 'recent'
             when coalesce(w.rating, 0) >= 4.5 then 'classic'
             else 'core' end as tier,
        case when coalesce(w.rating, 0) >= 4.5 then 95
             when coalesce(w.rating, 0) >= 4.0 then 85
             when w.rating is null then 70
             else 60 end as priority,
        w.watched_at as at
      from homelab_private.cinema_watched w
      where w.user_id = account and (w.rating is null or w.rating >= 3.5)
    ), deduped as (
      select distinct on (media_type, tmdb_id) media_type, tmdb_id, title, tier, priority, at
      from signals
      order by media_type, tmdb_id, priority desc, at desc
    ), top_seeds as (
      select d.media_type, d.tmdb_id, d.title, d.tier, d.priority, d.at,
        c.creator, c.genres, c.keywords, c.release_year
      from deduped d
      left join homelab_private.cinema_title_catalog c on c.media_type = d.media_type and c.tmdb_id = d.tmdb_id
      order by d.priority desc, d.at desc
      limit 24
    ), hides as (
      (
        select f.media_type, f.tmdb_id, c.creator, c.genres, c.keywords
        from homelab_private.cinema_discovery_feedback f
        left join homelab_private.cinema_title_catalog c on c.media_type = f.media_type and c.tmdb_id = f.tmdb_id
        where f.user_id = account and f.decision = 'hide'
        order by f.updated_at desc
        limit 12
      )

      union all

      (
        select w.media_type, w.tmdb_id, c.creator, c.genres, c.keywords
        from homelab_private.cinema_watched w
        left join homelab_private.cinema_title_catalog c on c.media_type = w.media_type and c.tmdb_id = w.tmdb_id
        where w.user_id = account and w.rating is not null and w.rating <= 2.0
        order by w.watched_at desc
        limit 8
      )
    )
    select jsonb_build_object(
      'seeds', coalesce((
        select jsonb_agg(jsonb_build_object(
          'media_type', s.media_type,
          'tmdb_id', s.tmdb_id,
          'title', s.title,
          'tier', s.tier,
          'creator', s.creator,
          'release_year', s.release_year,
          'genres', coalesce(to_jsonb(s.genres), '[]'::jsonb),
          'keywords', coalesce(to_jsonb(s.keywords), '[]'::jsonb)
        ) order by s.priority desc, s.at desc)
        from top_seeds s
      ), '[]'::jsonb),
      'hides', coalesce((
        select jsonb_agg(jsonb_build_object(
          'media_type', h.media_type,
          'tmdb_id', h.tmdb_id,
          'creator', h.creator,
          'genres', coalesce(to_jsonb(h.genres), '[]'::jsonb),
          'keywords', coalesce(to_jsonb(h.keywords), '[]'::jsonb)
        ))
        from hides h
      ), '[]'::jsonb),
      'watched_count', (select count(*) from homelab_private.cinema_watched where user_id = account)
    )
  );
end;
$$;

create or replace function public.cinema_check_candidates(p_items jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) > 60
     or octet_length(p_items::text) > 24000 then
    raise sqlstate '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'key', t.media_type || ':' || t.tmdb_id::text,
      'excluded', exists (
        select 1 from homelab_private.cinema_discovery_feedback f
        where f.user_id = account and f.media_type = t.media_type and f.tmdb_id = t.tmdb_id
      ) or exists (
        select 1 from homelab_private.cinema_watched w
        where w.user_id = account and w.media_type = t.media_type and w.tmdb_id = t.tmdb_id
      ) or exists (
        select 1 from public.jobs j
        where j.user_id = account and j.type = 'request_media' and j.status in ('pending', 'running', 'done')
          and j.payload->>'media_type' = t.media_type
          and j.payload->>'tmdb_id' = t.tmdb_id::text
      )
    ))
    from jsonb_to_recordset(p_items) as t(media_type text, tmdb_id integer)
    where t.media_type in ('movie', 'tv') and t.tmdb_id > 0
  ), '[]'::jsonb);
end;
$$;

create or replace function public.cinema_start_recommendation(p_key text, p_refresh boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
declare previous homelab_private.cinema_discovery_runs%rowtype;
declare run_id uuid;
begin
  if p_key is null or p_key !~ '^[a-z0-9_-]{1,100}$' then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(817421070);
  select * into previous from homelab_private.cinema_discovery_runs
  where user_id = account and cache_key = p_key and result is not null
  order by started_at desc limit 1;

  if not coalesce(p_refresh, false) and not previous.stale and previous.finished_at >
      now() - (case when jsonb_array_length(previous.result->'items') > 0 then interval '6 hours' else interval '5 minutes' end) then
    return jsonb_build_object('cached', previous.result);
  end if;

  if coalesce(p_refresh, false) and previous.id is not null and not previous.stale
     and previous.finished_at > now() - interval '6 hours'
     and previous.pool is not null and jsonb_array_length(previous.pool) > 0 then
    return jsonb_build_object('pool', previous.pool, 'pool_run', previous.id, 'previous', previous.result);
  end if;

  if (select count(*) from homelab_private.cinema_discovery_runs where started_at > now() - interval '1 minute') >= 4
     or exists (select 1 from homelab_private.cinema_discovery_runs
       where user_id = account and finished_at is null and started_at > now() - interval '45 seconds')
     or (select count(*) from homelab_private.cinema_discovery_runs
       where user_id = account and started_at > now() - interval '1 day') >= 50 then
    raise sqlstate 'PT429' using message = 'Espera un momento para pedir otra recomendación.';
  end if;

  insert into homelab_private.cinema_discovery_runs(user_id, cache_key) values (account, p_key) returning id into run_id;
  return jsonb_build_object('id', run_id, 'previous', previous.result);
end;
$$;

create or replace function public.cinema_start_curated(p_key text, p_refresh boolean, p_daily_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare started jsonb;
begin
  perform homelab_private.require_admin();
  if p_key is null or p_key !~ '^[0-9a-f]{64}$' or p_daily_limit is null or p_daily_limit not between 1 and 100 then
    raise sqlstate '22023';
  end if;
  started := public.cinema_start_recommendation('curated-' || p_key, p_refresh);
  if started ? 'id' and (
    select count(*) filter (where started_at > now() - interval '1 minute') >= 3
      or count(*) >= p_daily_limit
    from homelab_private.cinema_discovery_runs
    where curated and started_at > now() - interval '1 day'
  ) then
    raise sqlstate 'PT428' using message = 'Límite de curaduría';
  end if;
  if started ? 'id' then
    update homelab_private.cinema_discovery_runs set curated = true where id = (started->>'id')::uuid;
  end if;
  return started;
end;
$$;

create or replace function public.cinema_finish_recommendation(p_run uuid, p_result jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  if p_result is not null and (
       jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
       or jsonb_array_length(p_result->'items') > 5 or octet_length(p_result::text) > 20000
     ) then raise sqlstate '22023'; end if;
  update homelab_private.cinema_discovery_runs set result = p_result, finished_at = now()
  where id = p_run and user_id = account and finished_at is null and started_at >= now() - interval '2 minutes';
  if not found then raise sqlstate '42501'; end if;
end;
$$;

create or replace function public.cinema_save_pool(p_run uuid, p_pool jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  if p_run is null or p_pool is null or jsonb_typeof(p_pool) <> 'array'
     or jsonb_array_length(p_pool) > 15 or octet_length(p_pool::text) > 36000 then
    raise sqlstate '22023';
  end if;
  update homelab_private.cinema_discovery_runs
  set pool = p_pool
  where id = p_run and user_id = account and finished_at is not null
    and started_at >= now() - interval '2 minutes';
end;
$$;

create or replace function public.cinema_advance_pool(p_run uuid, p_result jsonb, p_pool jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  if p_run is null or p_pool is null or jsonb_typeof(p_pool) <> 'array'
     or jsonb_array_length(p_pool) > 15 or octet_length(p_pool::text) > 36000 then
    raise sqlstate '22023';
  end if;
  if p_result is not null and (
       jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
       or jsonb_array_length(p_result->'items') > 5 or octet_length(p_result::text) > 20000
     ) then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(817421070);
  update homelab_private.cinema_discovery_runs
  set result = coalesce(p_result, result), pool = p_pool
  where id = p_run and user_id = account and not stale
    and finished_at > now() - interval '6 hours';
end;
$$;

create or replace function public.cinema_discovery_status(p_daily_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
declare quick_at timestamptz;
begin
  if p_daily_limit is null or p_daily_limit not between 1 and 100 then raise sqlstate '22023'; end if;
  select greatest(
    (select started_at + interval '1 minute' from homelab_private.cinema_discovery_runs
      where started_at > now() - interval '1 minute' order by started_at desc offset 3 limit 1),
    (select started_at + interval '45 seconds' from homelab_private.cinema_discovery_runs
      where user_id = account and finished_at is null and started_at > now() - interval '45 seconds' order by started_at desc limit 1),
    (select started_at + interval '1 day' from homelab_private.cinema_discovery_runs
      where user_id = account and started_at > now() - interval '1 day' order by started_at desc offset 49 limit 1)
  ) into quick_at;
  return jsonb_build_object('now', now(), 'quick', quick_at, 'curated', greatest(quick_at,
    (select started_at + interval '1 minute' from homelab_private.cinema_discovery_runs
      where curated and started_at > now() - interval '1 minute' order by started_at desc offset 2 limit 1),
    (select started_at + interval '1 day' from homelab_private.cinema_discovery_runs
      where curated and started_at > now() - interval '1 day' order by started_at desc offset (p_daily_limit - 1) limit 1)
  ));
end;
$$;

create or replace function public.cinema_record_feedback(p_media_type text, p_tmdb_id integer, p_decision text)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
declare candidate jsonb := jsonb_build_object('items', jsonb_build_array(jsonb_build_object('media_type', p_media_type, 'tmdb_id', p_tmdb_id)));
declare title_name text;
declare title_year text;
begin
  if p_media_type not in ('movie', 'tv') or p_tmdb_id is null or p_tmdb_id <= 0
     or p_decision not in ('more', 'hide', 'seen') then
    raise sqlstate '22023';
  end if;
  perform pg_advisory_xact_lock(817421070);
  if not exists (select 1 from homelab_private.cinema_discovery_runs where user_id = account and result @> candidate) then
    raise sqlstate '42501';
  end if;
  insert into homelab_private.cinema_discovery_feedback(user_id, media_type, tmdb_id, decision)
  values (account, p_media_type, p_tmdb_id, p_decision)
  on conflict (user_id, media_type, tmdb_id) do update set decision = excluded.decision, updated_at = now();

  if p_decision = 'seen' then
    select title, release_year into title_name, title_year
    from homelab_private.cinema_title_catalog
    where media_type = p_media_type and tmdb_id = p_tmdb_id;
    insert into homelab_private.cinema_watched(user_id, media_type, tmdb_id, title, release_year, source)
    values (account, p_media_type, p_tmdb_id, coalesce(title_name, p_media_type || ':' || p_tmdb_id::text), title_year, 'feedback')
    on conflict (user_id, media_type, tmdb_id) do update set watched_at = now();
  end if;

  update homelab_private.cinema_discovery_runs set stale = true where user_id = account and not stale;
end;
$$;

create or replace function public.cinema_recommendation_feedback(p_keys text[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  if p_keys is null or cardinality(p_keys) > 10 then raise sqlstate '22023'; end if;
  return coalesce((
    select jsonb_object_agg(media_type || ':' || tmdb_id::text, decision)
    from homelab_private.cinema_discovery_feedback
    where user_id = account and (media_type || ':' || tmdb_id::text) = any(p_keys)
  ), '{}'::jsonb);
end;
$$;

create or replace function public.cinema_upsert_catalog(p_entries jsonb)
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
  perform homelab_private.cinema_account();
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

create or replace function public.cinema_import_watched(p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  entry jsonb;
  v_type text;
  v_id integer;
  v_title text;
  v_year text;
  v_rating numeric(3,1);
  v_watched timestamptz;
  stored integer := 0;
begin
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 100 then
    raise sqlstate '22023';
  end if;
  for entry in select value from jsonb_array_elements(p_rows) loop
    v_type := coalesce(entry->>'media_type', 'movie');
    v_id := case when coalesce(entry->>'tmdb_id', '') ~ '^[1-9]\d*$' then (entry->>'tmdb_id')::integer else null end;
    v_title := left(trim(coalesce(entry->>'title', '')), 250);
    if v_type not in ('movie', 'tv') or v_id is null or v_title = '' then continue; end if;
    v_year := case when coalesce(entry->>'release_year', '') ~ '^\d{4}$' then entry->>'release_year' else null end;
    v_rating := case when jsonb_typeof(entry->'rating') = 'number'
      and (entry->>'rating')::numeric between 0.5 and 5.0
      then round((entry->>'rating')::numeric * 2) / 2 else null end;
    v_watched := case when coalesce(entry->>'watched_at', '') ~ '^\d{4}-\d{2}-\d{2}'
      then (entry->>'watched_at')::timestamptz else now() end;

    insert into homelab_private.cinema_watched(user_id, media_type, tmdb_id, title, release_year, rating, source, watched_at)
    values (account, v_type, v_id, v_title, v_year, v_rating, 'letterboxd', v_watched)
    on conflict (user_id, media_type, tmdb_id) do update set
      rating = coalesce(excluded.rating, homelab_private.cinema_watched.rating),
      watched_at = greatest(excluded.watched_at, homelab_private.cinema_watched.watched_at);
    stored := stored + 1;
  end loop;
  if stored > 0 then
    update homelab_private.cinema_discovery_runs set stale = true where user_id = account and not stale;
  end if;
  return stored;
end;
$$;

revoke all on function homelab_private.cinema_account()
  from public, anon, authenticated, service_role;

revoke all on function
  public.admin_oracle_usage(),
  public.cinema_recommendation_profile(),
  public.cinema_check_candidates(jsonb),
  public.cinema_start_recommendation(text, boolean),
  public.cinema_start_curated(text, boolean, integer),
  public.cinema_finish_recommendation(uuid, jsonb),
  public.cinema_save_pool(uuid, jsonb),
  public.cinema_advance_pool(uuid, jsonb, jsonb),
  public.cinema_discovery_status(integer),
  public.cinema_record_feedback(text, integer, text),
  public.cinema_recommendation_feedback(text[]),
  public.cinema_upsert_catalog(jsonb),
  public.cinema_import_watched(jsonb)
  from public, anon, authenticated, service_role;

grant execute on function
  public.admin_oracle_usage(),
  public.cinema_recommendation_profile(),
  public.cinema_check_candidates(jsonb),
  public.cinema_start_recommendation(text, boolean),
  public.cinema_start_curated(text, boolean, integer),
  public.cinema_finish_recommendation(uuid, jsonb),
  public.cinema_save_pool(uuid, jsonb),
  public.cinema_advance_pool(uuid, jsonb, jsonb),
  public.cinema_discovery_status(integer),
  public.cinema_record_feedback(text, integer, text),
  public.cinema_recommendation_feedback(text[]),
  public.cinema_upsert_catalog(jsonb),
  public.cinema_import_watched(jsonb)
  to authenticated;

commit;
