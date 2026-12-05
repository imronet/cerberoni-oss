begin;
set local search_path = '';

-- Phase 5: The Gate Cinema recommendations + Jellyfin watched history sync (movies and TV series).
-- Apply after server/cinema/03-cinema-watching-summary.sql.

-- 1. Extend chat_turns and AI Monitor for The Gate <-> The Cinema.
alter table public.chat_turns add column if not exists cinema_recommendations jsonb;

alter table homelab_private.oracle_usage drop constraint if exists oracle_usage_operation_check;
alter table homelab_private.oracle_usage
  add constraint oracle_usage_operation_check
  check (operation in ('chat', 'muse_rerank', 'muse_curate', 'cinema_curate', 'cinema_rerank'));

create or replace function public.admin_oracle_usage()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare report jsonb;
begin
  perform homelab_private.require_inner_sanctum();
  with grouped as (
    select case
        when u.operation = 'chat' then 'The Gate'
        when u.operation in ('cinema_curate', 'cinema_rerank') then 'The Cinema'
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

create or replace function public.cinema_save_chat_recommendation(p_turn_id uuid, p_result jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  if p_turn_id is null or p_result is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise sqlstate '42501';
  end if;
  if jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
     or jsonb_array_length(p_result->'items') > 5 or octet_length(p_result::text) > 20000 then
    raise sqlstate '22023';
  end if;
  update public.chat_turns set
    cinema_recommendations = p_result,
    reply = case
      when jsonb_array_length(p_result->'items') > 0 and p_result->>'approximate' = 'true'
        then 'Estas opciones se acercan a lo que pediste según tu perfil y el catálogo de The Cinema.'
      when jsonb_array_length(p_result->'items') > 0
        then 'Esto encontré en The Cinema.'
      when p_result->>'status' = 'unknown_reference'
        then 'No pude identificar ese título de referencia. Prueba con su nombre completo o pídeme otro género.'
      else 'No encontré títulos nuevos con esos criterios. Prueba con una búsqueda más amplia.'
    end
  where id = p_turn_id and user_id = account and reply is null;
  if not found then raise sqlstate '42501'; end if;
end;
$$;

-- Allow feedback on recommendations shown either in The Cinema card OR in The Gate chat turns.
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
  if not exists (select 1 from homelab_private.cinema_discovery_runs where user_id = account and result @> candidate)
     and not exists (select 1 from public.chat_turns where user_id = account and cinema_recommendations @> candidate) then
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

-- 2. Jellyfin watched-history sync (movies + TV series) via existing The Beast sync timer.
alter table homelab_private.cinema_watched drop constraint if exists cinema_watched_source_check;
alter table homelab_private.cinema_watched
  add constraint cinema_watched_source_check
  check (source in ('feedback', 'letterboxd', 'jellyfin'));

create table if not exists homelab_private.cinema_jellyfin_links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  jellyfin_user text not null check (char_length(trim(jellyfin_user)) between 1 and 80),
  active boolean not null default true,
  last_sync_at timestamptz,
  next_sync_at timestamptz not null default now(),
  sync_error text check (sync_error is null or char_length(sync_error) <= 220),
  synced_count integer not null default 0 check (synced_count >= 0),
  updated_at timestamptz not null default now()
);
create index if not exists cinema_jellyfin_links_due
  on homelab_private.cinema_jellyfin_links (next_sync_at) where active;

alter table homelab_private.cinema_jellyfin_links enable row level security;
revoke all on homelab_private.cinema_jellyfin_links from public, anon, authenticated;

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

create or replace function public.cinema_link_jellyfin(p_username text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  clean text := trim(coalesce(p_username, ''));
begin
  if clean = '' or char_length(clean) > 80 or clean ~ '[\x00-\x1f\x7f]' then
    raise sqlstate '22023';
  end if;
  insert into homelab_private.cinema_jellyfin_links(user_id, jellyfin_user, active, next_sync_at, sync_error, updated_at)
  values (account, clean, true, now(), null, now())
  on conflict (user_id) do update set
    jellyfin_user = excluded.jellyfin_user,
    active = true,
    next_sync_at = now(),
    sync_error = null,
    updated_at = now();
  return public.cinema_letterboxd_settings();
end;
$$;

create or replace function public.cinema_unlink_jellyfin()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  update homelab_private.cinema_jellyfin_links
  set active = false, sync_error = null, updated_at = now()
  where user_id = account and active;
  return public.cinema_letterboxd_settings();
end;
$$;

create or replace function public.cinema_request_jellyfin_sync()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  link homelab_private.cinema_jellyfin_links%rowtype;
begin
  select * into link from homelab_private.cinema_jellyfin_links where user_id = account and active;
  if not found then raise sqlstate '42501'; end if;
  if link.last_sync_at is not null and link.last_sync_at > now() - interval '5 minutes' then
    raise sqlstate 'PT429' using message = 'Ya se sincronizó Jellyfin hace un momento.';
  end if;
  update homelab_private.cinema_jellyfin_links
  set next_sync_at = now(), sync_error = null, updated_at = now()
  where user_id = account and active;
  return public.cinema_letterboxd_settings();
end;
$$;

-- Worker RPCs (service_role only) called by server/music/muse_sync.py on The Beast.
create or replace function public.cinema_jellyfin_sync_due()
returns table (user_id uuid, jellyfin_user text)
language sql stable security definer set search_path = '' as $$
  select j.user_id, j.jellyfin_user
  from homelab_private.cinema_jellyfin_links j
  where j.active and j.next_sync_at <= now()
    and homelab_private.has_permission(j.user_id, 'seerr', 'search')
  order by j.next_sync_at asc
  limit 10;
$$;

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
      next_sync_at = now() + interval '6 hours',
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
  public.admin_oracle_usage(),
  public.cinema_save_chat_recommendation(uuid, jsonb),
  public.cinema_record_feedback(text, integer, text),
  public.cinema_letterboxd_settings(),
  public.cinema_link_jellyfin(text),
  public.cinema_unlink_jellyfin(),
  public.cinema_request_jellyfin_sync()
  from public, anon, authenticated, service_role;

grant execute on function
  public.admin_oracle_usage(),
  public.cinema_save_chat_recommendation(uuid, jsonb),
  public.cinema_record_feedback(text, integer, text),
  public.cinema_letterboxd_settings(),
  public.cinema_link_jellyfin(text),
  public.cinema_unlink_jellyfin(),
  public.cinema_request_jellyfin_sync()
  to authenticated;

revoke all on function
  public.cinema_jellyfin_sync_due(),
  public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer)
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_jellyfin_sync_due(),
  public.cinema_store_jellyfin_sync(uuid, jsonb, text, integer)
  to service_role;

commit;
