begin;
set local search_path = '';

-- Phase 1: Persistent artist catalog cache (MBID + tags) and multi-horizon taste profile.
-- Apply after server/music/07-muse-recommendations.sql and 08-muse-curation.sql.

create table if not exists homelab_private.muse_artist_catalog (
  artist_key text primary key check (char_length(artist_key) between 1 and 250),
  display_name text not null check (char_length(display_name) between 1 and 250),
  artist_mbid uuid,
  tags text[] not null default '{}'::text[],
  resolved boolean not null default false,
  refreshed_at timestamptz not null default now()
);
create index if not exists muse_artist_catalog_refresh on homelab_private.muse_artist_catalog (refreshed_at);

alter table homelab_private.muse_artist_catalog enable row level security;
revoke all on homelab_private.muse_artist_catalog from public, anon, authenticated;

-- Compute a multi-horizon artist profile (recent 30d, core 365d, all-time classics) cached for 6h.
create or replace function homelab_private.muse_cached_seeds(p_account uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  saved homelab_private.muse_taste_snapshots%rowtype;
  raw_seeds jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_account::text, 817421061));
  select * into saved from homelab_private.muse_taste_snapshots where user_id = p_account;
  if not found or saved.refreshed_at <= now() - interval '6 hours' or jsonb_array_length(saved.seeds) < 8 then
    with committed as (
      select l.listened_at, l.artist, l.title, l.recording_mbid, l.played_ms,
        homelab_private.muse_text_key(l.artist) as artist_key
      from homelab_private.muse_listens l
      where l.user_id = p_account
        and (l.played_ms is null or l.played_ms >= 30000)
        and (l.import_id is null or exists (
          select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
        ))
    ), stats as (
      select
        artist_key,
        min(artist) as artist,
        count(*) filter (where listened_at >= now() - interval '30 days') as recent_plays,
        count(*) filter (where listened_at >= now() - interval '365 days') as year_plays,
        count(*) as all_plays,
        count(*) filter (where played_ms is null or played_ms >= 90000) as full_plays,
        max(listened_at) as last_played
      from committed
      where artist_key <> ''
      group by artist_key
    ), ranked_recent as (
      select artist_key, artist, all_plays, 'recent'::text as tier,
        row_number() over (order by recent_plays desc, full_plays desc, last_played desc, artist_key) as pos,
        3.0 * ln(1 + recent_plays) + ln(1 + year_plays) as weight
      from stats where recent_plays >= 2
      limit 8
    ), ranked_core as (
      select artist_key, artist, all_plays, 'core'::text as tier,
        row_number() over (order by 3.0 * ln(1 + recent_plays) + ln(1 + year_plays) + 0.3 * ln(1 + full_plays) desc, artist_key) as pos,
        3.0 * ln(1 + recent_plays) + ln(1 + year_plays) + 0.3 * ln(1 + full_plays) as weight
      from stats
      where year_plays >= 3
        and artist_key not in (select artist_key from ranked_recent)
      limit 10
    ), ranked_classic as (
      select artist_key, artist, all_plays, 'classic'::text as tier,
        row_number() over (order by all_plays desc, full_plays desc, artist_key) as pos,
        ln(1 + all_plays) as weight
      from stats
      where all_plays >= 15
        and artist_key not in (select artist_key from ranked_recent union select artist_key from ranked_core)
      limit 6
    ), combined as (
      select artist_key, artist, all_plays, tier, 1 as bucket, pos, weight from ranked_recent
      union all
      select artist_key, artist, all_plays, tier, 2 as bucket, pos, weight from ranked_core
      union all
      select artist_key, artist, all_plays, tier, 3 as bucket, pos, weight from ranked_classic
    )
    select coalesce((
      select jsonb_agg(jsonb_build_object(
        'artist_key', c.artist_key,
        'artist', c.artist,
        'recording', sample.recording_mbid,
        'title', sample.title,
        'tier', c.tier,
        'plays', c.all_plays
      ) order by c.bucket, c.pos, c.artist_key)
      from combined c
      left join lateral (
        select l.recording_mbid, l.title
        from committed l
        where l.artist_key = c.artist_key
        order by (l.recording_mbid is null), l.listened_at desc, l.recording_mbid
        limit 1
      ) sample on true
    ), '[]'::jsonb) into raw_seeds;

    insert into homelab_private.muse_taste_snapshots(user_id, seeds, refreshed_at)
    values (p_account, raw_seeds, now())
    on conflict (user_id) do update set seeds = excluded.seeds, refreshed_at = now();
  else
    raw_seeds := saved.seeds;
  end if;

  -- Enrich cached seeds with the latest resolved MusicBrainz artist IDs and tags.
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'artist', elem->>'artist',
      'recording', elem->>'recording',
      'title', elem->>'title',
      'tier', coalesce(elem->>'tier', 'core'),
      'plays', coalesce((elem->>'plays')::integer, 0),
      'artist_mbid', cat.artist_mbid,
      'tags', coalesce(to_jsonb(cat.tags), '[]'::jsonb)
    ) order by ord)
    from jsonb_array_elements(raw_seeds) with ordinality as rows(elem, ord)
    left join homelab_private.muse_artist_catalog cat
      on cat.artist_key = coalesce(elem->>'artist_key', homelab_private.muse_text_key(elem->>'artist'))
      and cat.resolved
  ), '[]'::jsonb);
end;
$$;

create or replace function public.muse_recommendation_profile()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  return jsonb_build_object(
    'seeds', homelab_private.muse_cached_seeds(account),
    'likes', coalesce((
      select jsonb_agg(f.recording_mbid order by f.updated_at desc) from (
        select recording_mbid, updated_at from homelab_private.muse_discovery_feedback
        where user_id = account and decision = 'more' order by updated_at desc limit 6
      ) f
    ), '[]'::jsonb),
    'hides', coalesce((
      select jsonb_agg(f.recording_mbid order by f.updated_at desc) from (
        select recording_mbid, updated_at from homelab_private.muse_discovery_feedback
        where user_id = account and decision = 'hide' order by updated_at desc limit 12
      ) f
    ), '[]'::jsonb),
    'favorite', (
      select source_url from public.music_favorites where user_id = account order by created_at desc, url limit 1
    ),
    'favorites', coalesce((
      select jsonb_agg(f.source_url order by f.created_at desc, f.url) from (
        select source_url, created_at, url from public.music_favorites
        where user_id = account order by created_at desc, url limit 4
      ) f
    ), '[]'::jsonb),
    'downloads', coalesce((
      select jsonb_agg(d.url order by d.latest desc) from (
        select url, max(coalesce(finished_at, created_at)) as latest
        from public.music_jobs
        where user_id = account and status = 'done'
        group by url
        order by latest desc
        limit 4
      ) d
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.muse_curator_profile(p_workout boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  return jsonb_build_object(
    'seeds', homelab_private.muse_cached_seeds(account),
    'likes', coalesce((
      select jsonb_agg(source.recording_mbid order by source.updated_at desc)
      from (
        select recording_mbid, max(updated_at) as updated_at from (
          select recording_mbid, updated_at from homelab_private.muse_discovery_feedback
          where user_id = account and decision = 'more'
          union all
          select recording_mbid, updated_at from homelab_private.muse_workout_feedback
          where p_workout and user_id = account and decision = 'more'
        ) votes group by recording_mbid order by max(updated_at) desc, recording_mbid limit 6
      ) source
    ), '[]'::jsonb),
    'hides', coalesce((
      select jsonb_agg(f.recording_mbid order by f.updated_at desc) from (
        select recording_mbid, updated_at from homelab_private.muse_discovery_feedback
        where user_id = account and decision = 'hide' order by updated_at desc limit 12
      ) f
    ), '[]'::jsonb),
    'favorite', (
      select source_url from public.music_favorites where user_id = account order by created_at desc, url limit 1
    ),
    'favorites', coalesce((
      select jsonb_agg(f.source_url order by f.created_at desc, f.url) from (
        select source_url, created_at, url from public.music_favorites
        where user_id = account order by created_at desc, url limit 4
      ) f
    ), '[]'::jsonb),
    'downloads', coalesce((
      select jsonb_agg(d.url order by d.latest desc) from (
        select url, max(coalesce(finished_at, created_at)) as latest
        from public.music_jobs
        where user_id = account and status = 'done'
        group by url
        order by latest desc
        limit 4
      ) d
    ), '[]'::jsonb)
  );
end;
$$;

-- Worker RPC: select top unresolved or stale artists across accounts for gradual enrichment.
create or replace function public.muse_catalog_due(p_limit integer default 4)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare max_rows integer := least(greatest(coalesce(p_limit, 4), 1), 6);
begin
  return coalesce((
    with active_listens as (
      select l.user_id, l.listened_at, l.artist, l.title, l.recording_mbid,
        homelab_private.muse_text_key(l.artist) as artist_key
      from homelab_private.muse_listens l
      where (l.played_ms is null or l.played_ms >= 30000)
        and (l.import_id is null or exists (
          select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
        ))
    ), per_artist as (
      select
        artist_key,
        min(artist) as artist,
        3.0 * ln(1 + count(*) filter (where listened_at >= now() - interval '30 days'))
          + ln(1 + count(*) filter (where listened_at >= now() - interval '365 days'))
          + 0.4 * ln(1 + count(*)) as priority
      from active_listens
      where artist_key <> ''
      group by artist_key
      order by priority desc, artist_key
      limit 120
    ), due as (
      select p.artist_key, p.artist, p.priority
      from per_artist p
      left join homelab_private.muse_artist_catalog c on c.artist_key = p.artist_key
      where c.artist_key is null
         or (c.resolved and c.refreshed_at < now() - interval '60 days')
         or (not c.resolved and c.refreshed_at < now() - interval '14 days')
      order by (c.artist_key is not null), p.priority desc, p.artist_key
      limit max_rows
    )
    select jsonb_agg(jsonb_build_object(
      'artist_key', d.artist_key,
      'artist', d.artist,
      'recording_mbid', sample.recording_mbid,
      'title', sample.title
    ) order by d.priority desc, d.artist_key)
    from due d
    left join lateral (
      select l.recording_mbid, l.title
      from active_listens l
      where l.artist_key = d.artist_key
      order by (l.recording_mbid is null), l.listened_at desc, l.recording_mbid
      limit 1
    ) sample on true
  ), '[]'::jsonb);
end;
$$;

-- Worker RPC: persist resolved artist MBIDs and tags (or negative cache for unresolvable artists).
create or replace function public.muse_store_artist_catalog(p_entries jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  entry jsonb;
  v_key text;
  v_name text;
  v_mbid uuid;
  v_tags text[];
  v_resolved boolean;
  stored integer := 0;
begin
  if p_entries is null or jsonb_typeof(p_entries) <> 'array' or jsonb_array_length(p_entries) > 20 then
    raise sqlstate '22023';
  end if;
  for entry in select value from jsonb_array_elements(p_entries) loop
    v_key := homelab_private.muse_text_key(coalesce(entry->>'artist_key', entry->>'artist', ''));
    v_name := left(trim(coalesce(entry->>'artist', '')), 250);
    if v_key = '' or v_name = '' then continue; end if;
    v_mbid := case when coalesce(entry->>'artist_mbid', '') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then (entry->>'artist_mbid')::uuid else null end;
    v_resolved := v_mbid is not null;
    v_tags := case when jsonb_typeof(entry->'tags') = 'array' then coalesce((
      select array_agg(tag) from (
        select distinct left(lower(trim(value)), 45) as tag
        from jsonb_array_elements_text(entry->'tags') as value
        where trim(value) <> ''
        limit 8
      ) cleaned
    ), '{}'::text[]) else '{}'::text[] end;

    insert into homelab_private.muse_artist_catalog(artist_key, display_name, artist_mbid, tags, resolved, refreshed_at)
    values (v_key, v_name, v_mbid, v_tags, v_resolved, now())
    on conflict (artist_key) do update set
      display_name = excluded.display_name,
      artist_mbid = excluded.artist_mbid,
      tags = excluded.tags,
      resolved = excluded.resolved,
      refreshed_at = now();
    stored := stored + 1;
  end loop;
  return stored;
end;
$$;

revoke all on function homelab_private.muse_cached_seeds(uuid)
  from public, anon, authenticated, service_role;

revoke all on function public.muse_recommendation_profile(), public.muse_curator_profile(boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.muse_recommendation_profile(), public.muse_curator_profile(boolean)
  to authenticated;

revoke all on function public.muse_catalog_due(integer), public.muse_store_artist_catalog(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.muse_catalog_due(integer), public.muse_store_artist_catalog(jsonb)
  to service_role;

commit;
