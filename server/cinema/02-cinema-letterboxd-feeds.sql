begin;
set local search_path = '';

-- Phase 4.5: Letterboxd RSS feeds (own account + followed circle) integrated into The Cinema.
-- Apply after server/cinema/01-cinema-discovery.sql.

create table if not exists homelab_private.cinema_letterboxd_feeds (
  user_id uuid not null references auth.users(id) on delete cascade,
  username text not null check (username ~ '^[a-z0-9_]{2,40}$'),
  role text not null check (role in ('self', 'follow')),
  active boolean not null default true,
  last_sync_at timestamptz,
  sync_error text check (sync_error is null or char_length(sync_error) <= 220),
  created_at timestamptz not null default now(),
  primary key (user_id, username)
);
create index if not exists cinema_letterboxd_feeds_active
  on homelab_private.cinema_letterboxd_feeds (user_id, role) where active;

create table if not exists homelab_private.cinema_letterboxd_entries (
  user_id uuid not null references auth.users(id) on delete cascade,
  username text not null check (username ~ '^[a-z0-9_]{2,40}$'),
  tmdb_id integer not null check (tmdb_id > 0),
  title text not null check (char_length(title) between 1 and 250),
  release_year text check (release_year is null or release_year ~ '^\d{4}$'),
  rating numeric(3,1) check (rating is null or (rating >= 0.5 and rating <= 5.0)),
  liked boolean not null default false,
  watched_at timestamptz not null default now(),
  synced_at timestamptz not null default now(),
  primary key (user_id, username, tmdb_id)
);
create index if not exists cinema_letterboxd_entries_recent
  on homelab_private.cinema_letterboxd_entries (user_id, watched_at desc);

alter table homelab_private.cinema_letterboxd_feeds enable row level security;
alter table homelab_private.cinema_letterboxd_entries enable row level security;

revoke all on homelab_private.cinema_letterboxd_feeds, homelab_private.cinema_letterboxd_entries
  from public, anon, authenticated;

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
    'watched_count', (select count(*) from homelab_private.cinema_watched where user_id = account)
  );
end;
$$;

create or replace function public.cinema_upsert_letterboxd_feeds(p_usernames text[], p_role text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  raw_name text;
  clean_name text;
  active_count integer;
begin
  if p_role not in ('self', 'follow') or p_usernames is null
     or cardinality(p_usernames) = 0 or cardinality(p_usernames) > 20 then
    raise sqlstate '22023';
  end if;
  if p_role = 'self' and cardinality(p_usernames) > 1 then
    raise sqlstate '22023';
  end if;

  if p_role = 'self' then
    update homelab_private.cinema_letterboxd_feeds
    set active = false
    where user_id = account and role = 'self' and active;
  end if;

  foreach raw_name in array p_usernames loop
    clean_name := lower(trim(coalesce(raw_name, '')));
    if clean_name !~ '^[a-z0-9_]{2,40}$' then continue; end if;

    select count(*) into active_count
    from homelab_private.cinema_letterboxd_feeds
    where user_id = account and active and username <> clean_name;
    if active_count >= 20 then
      raise sqlstate 'PT429' using message = 'Máximo 20 cuentas activas de Letterboxd por perfil.';
    end if;

    insert into homelab_private.cinema_letterboxd_feeds(user_id, username, role, active, sync_error)
    values (account, clean_name, p_role, true, null)
    on conflict (user_id, username) do update set
      role = excluded.role,
      active = true,
      sync_error = null;
  end loop;

  update homelab_private.cinema_discovery_runs set stale = true where user_id = account and not stale;
  return public.cinema_letterboxd_settings();
end;
$$;

create or replace function public.cinema_remove_letterboxd_feed(p_username text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  clean_name text := lower(trim(coalesce(p_username, '')));
begin
  if clean_name !~ '^[a-z0-9_]{2,40}$' then raise sqlstate '22023'; end if;
  update homelab_private.cinema_letterboxd_feeds
  set active = false
  where user_id = account and username = clean_name and active;
  update homelab_private.cinema_discovery_runs set stale = true where user_id = account and not stale;
  return public.cinema_letterboxd_settings();
end;
$$;

create or replace function public.cinema_save_letterboxd_sync(p_username text, p_entries jsonb, p_error text default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  clean_name text := lower(trim(coalesce(p_username, '')));
  feed_role text;
  entry jsonb;
  v_id integer;
  v_title text;
  v_year text;
  v_rating numeric(3,1);
  v_liked boolean;
  v_watched timestamptz;
  stored integer := 0;
begin
  if clean_name !~ '^[a-z0-9_]{2,40}$' then raise sqlstate '22023'; end if;
  select role into feed_role
  from homelab_private.cinema_letterboxd_feeds
  where user_id = account and username = clean_name and active;
  if feed_role is null then raise sqlstate '42501'; end if;

  if p_error is not null and trim(p_error) <> '' then
    update homelab_private.cinema_letterboxd_feeds
    set last_sync_at = now(), sync_error = left(trim(p_error), 220)
    where user_id = account and username = clean_name;
    return 0;
  end if;

  if p_entries is null or jsonb_typeof(p_entries) <> 'array' or jsonb_array_length(p_entries) > 60 then
    raise sqlstate '22023';
  end if;

  for entry in select value from jsonb_array_elements(p_entries) loop
    v_id := case when coalesce(entry->>'tmdb_id', '') ~ '^[1-9]\d*$' then (entry->>'tmdb_id')::integer else null end;
    v_title := left(trim(coalesce(entry->>'title', '')), 250);
    if v_id is null or v_title = '' then continue; end if;
    v_year := case when coalesce(entry->>'release_year', '') ~ '^\d{4}$' then entry->>'release_year' else null end;
    v_rating := case when jsonb_typeof(entry->'rating') = 'number'
      and (entry->>'rating')::numeric between 0.5 and 5.0
      then round((entry->>'rating')::numeric * 2) / 2 else null end;
    v_liked := coalesce((entry->>'liked')::boolean, false);
    v_watched := case when coalesce(entry->>'watched_at', '') ~ '^\d{4}-\d{2}-\d{2}'
      then (entry->>'watched_at')::timestamptz else now() end;

    insert into homelab_private.cinema_letterboxd_entries
      (user_id, username, tmdb_id, title, release_year, rating, liked, watched_at, synced_at)
    values (account, clean_name, v_id, v_title, v_year, v_rating, v_liked, v_watched, now())
    on conflict (user_id, username, tmdb_id) do update set
      title = excluded.title,
      release_year = coalesce(excluded.release_year, homelab_private.cinema_letterboxd_entries.release_year),
      rating = coalesce(excluded.rating, homelab_private.cinema_letterboxd_entries.rating),
      liked = excluded.liked or homelab_private.cinema_letterboxd_entries.liked,
      watched_at = greatest(excluded.watched_at, homelab_private.cinema_letterboxd_entries.watched_at),
      synced_at = now();

    if feed_role = 'self' then
      insert into homelab_private.cinema_watched(user_id, media_type, tmdb_id, title, release_year, rating, source, watched_at)
      values (account, 'movie', v_id, v_title, v_year, v_rating, 'letterboxd', v_watched)
      on conflict (user_id, media_type, tmdb_id) do update set
        rating = coalesce(excluded.rating, homelab_private.cinema_watched.rating),
        watched_at = greatest(excluded.watched_at, homelab_private.cinema_watched.watched_at);
    end if;

    stored := stored + 1;
  end loop;

  update homelab_private.cinema_letterboxd_feeds
  set last_sync_at = now(), sync_error = null
  where user_id = account and username = clean_name;

  if stored > 0 then
    update homelab_private.cinema_discovery_runs set stale = true where user_id = account and not stale;
  end if;
  return stored;
end;
$$;

create or replace function public.cinema_letterboxd_circle_feed(p_limit integer default 20)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  lim integer := greatest(1, least(coalesce(p_limit, 20), 40));
begin
  return jsonb_build_object(
    'feeds', coalesce((
      select jsonb_agg(jsonb_build_object(
        'username', f.username, 'role', f.role, 'last_sync_at', f.last_sync_at, 'sync_error', f.sync_error
      ) order by (f.role = 'self') desc, f.created_at asc)
      from homelab_private.cinema_letterboxd_feeds f
      where f.user_id = account and f.active
    ), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(row_json order by watched_at desc) from (
        select e.watched_at, jsonb_build_object(
          'username', e.username,
          'role', f.role,
          'tmdb_id', e.tmdb_id,
          'title', coalesce(c.title, e.title),
          'year', coalesce(c.release_year, e.release_year),
          'rating', e.rating,
          'liked', e.liked,
          'watched_at', e.watched_at,
          'poster_path', c.poster_path,
          'vote_average', c.vote_average
        ) as row_json
        from homelab_private.cinema_letterboxd_entries e
        join homelab_private.cinema_letterboxd_feeds f
          on f.user_id = e.user_id and f.username = e.username and f.active
        left join homelab_private.cinema_title_catalog c
          on c.media_type = 'movie' and c.tmdb_id = e.tmdb_id
        where e.user_id = account
        order by e.watched_at desc
        limit lim
      ) recent
    ), '[]'::jsonb)
  );
end;
$$;

-- Extend cinema_recommendation_profile() to include circle_picks from followed Letterboxd users.
create or replace function public.cinema_recommendation_profile()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.cinema_account();
begin
  return (
    with signals as (
      select f.media_type, f.tmdb_id, coalesce(c.title, f.media_type || ':' || f.tmdb_id::text) as title,
        'recent'::text as tier, 100 as priority, f.updated_at as at
      from homelab_private.cinema_discovery_feedback f
      left join homelab_private.cinema_title_catalog c on c.media_type = f.media_type and c.tmdb_id = f.tmdb_id
      where f.user_id = account and f.decision = 'more'

      union all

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
    ), circle_ranked as (
      select distinct on (e.tmdb_id)
        e.tmdb_id, coalesce(c.title, e.title) as title, coalesce(c.release_year, e.release_year) as release_year,
        e.username, e.rating, e.liked, e.watched_at,
        c.creator, c.genres, c.keywords, c.poster_path, c.vote_average, c.vote_count,
        (select count(distinct e2.username) from homelab_private.cinema_letterboxd_entries e2
         join homelab_private.cinema_letterboxd_feeds f2
           on f2.user_id = e2.user_id and f2.username = e2.username and f2.active and f2.role = 'follow'
         where e2.user_id = account and e2.tmdb_id = e.tmdb_id) as friend_count
      from homelab_private.cinema_letterboxd_entries e
      join homelab_private.cinema_letterboxd_feeds f
        on f.user_id = e.user_id and f.username = e.username and f.active and f.role = 'follow'
      left join homelab_private.cinema_title_catalog c
        on c.media_type = 'movie' and c.tmdb_id = e.tmdb_id
      where e.user_id = account
        and (e.rating is null or e.rating >= 3.5 or e.liked)
        and not exists (
          select 1 from homelab_private.cinema_watched w
          where w.user_id = account and w.media_type = 'movie' and w.tmdb_id = e.tmdb_id
        )
        and not exists (
          select 1 from homelab_private.cinema_discovery_feedback df
          where df.user_id = account and df.media_type = 'movie' and df.tmdb_id = e.tmdb_id
        )
      order by e.tmdb_id, coalesce(e.rating, 3.5) desc, e.liked desc, e.watched_at desc
    ), top_circle as (
      select * from circle_ranked
      order by friend_count desc, coalesce(rating, 3.5) desc, liked desc, watched_at desc
      limit 16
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
      'circle_picks', coalesce((
        select jsonb_agg(jsonb_build_object(
          'tmdb_id', p.tmdb_id,
          'title', p.title,
          'release_year', p.release_year,
          'username', p.username,
          'rating', p.rating,
          'liked', p.liked,
          'friend_count', p.friend_count,
          'creator', p.creator,
          'genres', coalesce(to_jsonb(p.genres), '[]'::jsonb),
          'keywords', coalesce(to_jsonb(p.keywords), '[]'::jsonb),
          'poster_path', p.poster_path,
          'vote_average', p.vote_average,
          'vote_count', p.vote_count
        ) order by p.friend_count desc, coalesce(p.rating, 3.5) desc, p.watched_at desc)
        from top_circle p
      ), '[]'::jsonb),
      'watched_count', (select count(*) from homelab_private.cinema_watched where user_id = account)
    )
  );
end;
$$;

revoke all on function
  public.cinema_letterboxd_settings(),
  public.cinema_upsert_letterboxd_feeds(text[], text),
  public.cinema_remove_letterboxd_feed(text),
  public.cinema_save_letterboxd_sync(text, jsonb, text),
  public.cinema_letterboxd_circle_feed(integer),
  public.cinema_recommendation_profile()
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_letterboxd_settings(),
  public.cinema_upsert_letterboxd_feeds(text[], text),
  public.cinema_remove_letterboxd_feed(text),
  public.cinema_save_letterboxd_sync(text, jsonb, text),
  public.cinema_letterboxd_circle_feed(integer),
  public.cinema_recommendation_profile()
  to authenticated;

commit;
