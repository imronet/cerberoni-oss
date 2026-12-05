begin;
set local search_path = '';

-- Phase 3: Raise Curated guardrails for Retrieve-First + multi-mode usage, and speed up muse_catalog_due.
-- Apply after server/music/09-muse-queue-actions.sql, 10-muse-taste-catalog.sql, and 11-muse-pool-and-curated-v2.sql.

create index if not exists muse_listens_user_recent on homelab_private.muse_listens (user_id, listened_at desc);

-- Allow up to 3 curated runs per minute and configurable daily limits up to 100.
create or replace function public.muse_start_curated(p_key text, p_refresh boolean, p_daily_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare started jsonb;
begin
  perform homelab_private.require_admin();
  if p_key is null or p_key !~ '^[0-9a-f]{64}$' or p_daily_limit is null or p_daily_limit not between 1 and 100 then
    raise sqlstate '22023';
  end if;
  started := public.muse_start_recommendation('curated-' || p_key, p_refresh);
  if started ? 'id' and (
    select count(*) filter (where started_at > now() - interval '1 minute') >= 3
      or count(*) >= p_daily_limit
    from homelab_private.muse_discovery_runs
    where curated and started_at > now() - interval '1 day'
  ) then
    raise sqlstate 'PT428' using message = 'Límite de curaduría';
  end if;
  if started ? 'id' then
    update homelab_private.muse_discovery_runs set curated = true where id = (started->>'id')::uuid;
  end if;
  return started;
end;
$$;

create or replace function public.muse_discovery_status(p_daily_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare quick_at timestamptz;
begin
  if p_daily_limit is null or p_daily_limit not between 1 and 100 then raise sqlstate '22023'; end if;
  select greatest(
    (select started_at + interval '1 minute' from homelab_private.muse_discovery_runs
      where started_at > now() - interval '1 minute' order by started_at desc offset 2 limit 1),
    (select started_at + interval '45 seconds' from homelab_private.muse_discovery_runs
      where user_id = account and finished_at is null and started_at > now() - interval '45 seconds' order by started_at desc limit 1),
    (select started_at + interval '1 day' from homelab_private.muse_discovery_runs
      where user_id = account and started_at > now() - interval '1 day' order by started_at desc offset 39 limit 1)
  ) into quick_at;
  return jsonb_build_object('now', now(), 'quick', quick_at, 'curated', greatest(quick_at,
    (select started_at + interval '1 minute' from homelab_private.muse_discovery_runs
      where curated and started_at > now() - interval '1 minute' order by started_at desc offset 2 limit 1),
    (select started_at + interval '1 day' from homelab_private.muse_discovery_runs
      where curated and started_at > now() - interval '1 day' order by started_at desc offset (p_daily_limit - 1) limit 1)
  ));
end;
$$;

-- Prioritize unresolved snapshot artists first (<10ms), then expand from recent 365-day listens.
create or replace function public.muse_catalog_due(p_limit integer default 4)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  max_rows integer := least(greatest(coalesce(p_limit, 4), 1), 6);
  from_snapshots jsonb;
begin
  with snap as (
    select distinct on (artist_key)
      coalesce(elem->>'artist_key', homelab_private.muse_text_key(elem->>'artist')) as artist_key,
      elem->>'artist' as artist,
      elem->>'recording' as recording_mbid,
      elem->>'title' as title,
      ord
    from homelab_private.muse_taste_snapshots s,
      jsonb_array_elements(s.seeds) with ordinality as rows(elem, ord)
    where coalesce(elem->>'artist', '') <> ''
    order by artist_key, ord
  ), due_snap as (
    select s.artist_key, s.artist, s.recording_mbid, s.title, s.ord
    from snap s
    left join homelab_private.muse_artist_catalog c on c.artist_key = s.artist_key
    where s.artist_key <> ''
      and (c.artist_key is null
        or (c.resolved and c.refreshed_at < now() - interval '60 days')
        or (not c.resolved and c.refreshed_at < now() - interval '14 days'))
    order by (c.artist_key is not null), s.ord, s.artist_key
    limit max_rows
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'artist_key', d.artist_key,
    'artist', d.artist,
    'recording_mbid', d.recording_mbid,
    'title', d.title
  ) order by d.ord, d.artist_key), '[]'::jsonb)
  into from_snapshots
  from due_snap d;

  if jsonb_array_length(from_snapshots) > 0 then
    return from_snapshots;
  end if;

  return coalesce((
    with recent_listens as (
      select l.listened_at, l.artist, l.title, l.recording_mbid,
        homelab_private.muse_text_key(l.artist) as artist_key
      from homelab_private.muse_listens l
      where l.listened_at >= now() - interval '365 days'
        and (l.played_ms is null or l.played_ms >= 30000)
        and (l.import_id is null or exists (
          select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
        ))
    ), per_artist as (
      select
        artist_key,
        min(artist) as artist,
        3.0 * ln(1 + count(*) filter (where listened_at >= now() - interval '30 days'))
          + ln(1 + count(*)) as priority
      from recent_listens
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
      from recent_listens l
      where l.artist_key = d.artist_key
      order by (l.recording_mbid is null), l.listened_at desc, l.recording_mbid
      limit 1
    ) sample on true
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.muse_start_curated(text, boolean, integer),
  public.muse_discovery_status(integer), public.muse_catalog_due(integer)
  from public, anon, authenticated, service_role;
grant execute on function public.muse_start_curated(text, boolean, integer),
  public.muse_discovery_status(integer) to authenticated;
grant execute on function public.muse_catalog_due(integer) to service_role;

commit;
