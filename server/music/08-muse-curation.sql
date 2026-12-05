begin;

alter table homelab_private.muse_discovery_runs add column if not exists curated boolean not null default false;

create table if not exists homelab_private.muse_taste_snapshots (
  user_id uuid primary key references auth.users(id) on delete cascade,
  seeds jsonb not null check (jsonb_typeof(seeds) = 'array'),
  refreshed_at timestamptz not null default now()
);
alter table homelab_private.muse_taste_snapshots enable row level security;
revoke all on homelab_private.muse_taste_snapshots from public, anon, authenticated;

create table if not exists homelab_private.muse_workout_feedback (
  user_id uuid not null references auth.users(id) on delete cascade,
  recording_mbid uuid not null,
  decision text not null check (decision in ('more', 'hide')),
  updated_at timestamptz not null default now(),
  primary key (user_id, recording_mbid)
);
alter table homelab_private.muse_workout_feedback enable row level security;
revoke all on homelab_private.muse_workout_feedback from public, anon, authenticated;

-- Refresh history in batches, while reading recent votes and the favorite at request time.
create or replace function public.muse_curator_profile(p_workout boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare saved homelab_private.muse_taste_snapshots%rowtype;
declare current_seeds jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended(account::text, 817421061));
  select * into saved from homelab_private.muse_taste_snapshots where user_id = account;
  if not found or saved.refreshed_at <= now() - interval '6 hours' then
    current_seeds := public.muse_recommendation_profile()->'seeds';
    insert into homelab_private.muse_taste_snapshots(user_id, seeds)
    values (account, current_seeds)
    on conflict (user_id) do update set seeds = excluded.seeds, refreshed_at = now();
  else
    current_seeds := saved.seeds;
  end if;
  return jsonb_build_object('seeds', current_seeds, 'likes', coalesce((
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
  ), '[]'::jsonb), 'favorite', (
    select source_url from public.music_favorites where user_id = account order by created_at desc, url limit 1
  ));
end;
$$;

create or replace function public.muse_start_curated(p_key text, p_refresh boolean, p_daily_limit integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare started jsonb;
begin
  perform homelab_private.require_admin();
  if p_key is null or p_key !~ '^[0-9a-f]{64}$' or p_daily_limit is null or p_daily_limit not between 1 and 20 then
    raise sqlstate '22023';
  end if;
  -- The existing reservation holds the catalog lock until this transaction finishes.
  started := public.muse_start_recommendation('curated-' || p_key, p_refresh);
  if started ? 'id' and (
    select count(*) filter (where started_at > now() - interval '1 minute') >= 1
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

create or replace function public.muse_workout_feedback(p_recordings uuid[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  if p_recordings is null or cardinality(p_recordings) > 50 then raise sqlstate '22023'; end if;
  return coalesce((
    select jsonb_object_agg(recording_mbid::text, decision)
    from homelab_private.muse_workout_feedback
    where user_id = account and recording_mbid = any(p_recordings)
  ), '{}'::jsonb);
end;
$$;

create or replace function public.muse_record_workout_feedback(p_recording uuid, p_decision text)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare candidate jsonb := jsonb_build_object('feedbackContext', 'workout',
  'items', jsonb_build_array(jsonb_build_object('id', p_recording)));
begin
  if p_recording is null or p_decision is null or p_decision not in ('more', 'hide') then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(817421060);
  if not exists (select 1 from homelab_private.muse_discovery_runs where user_id = account and result @> candidate)
     and not exists (select 1 from public.chat_turns where user_id = account and music_recommendations @> candidate) then
    raise sqlstate '42501';
  end if;
  insert into homelab_private.muse_workout_feedback(user_id, recording_mbid, decision)
  values (account, p_recording, p_decision)
  on conflict (user_id, recording_mbid) do update set decision = excluded.decision, updated_at = now();
  update homelab_private.muse_discovery_runs set stale = true
  where user_id = account and result->>'feedbackContext' = 'workout' and not stale;
end;
$$;

revoke all on function public.muse_start_curated(text, boolean, integer), public.muse_curator_profile(boolean), public.muse_workout_feedback(uuid[]),
  public.muse_record_workout_feedback(uuid, text) from public, anon, authenticated;
grant execute on function public.muse_start_curated(text, boolean, integer), public.muse_curator_profile(boolean), public.muse_workout_feedback(uuid[]),
  public.muse_record_workout_feedback(uuid, text) to authenticated;

commit;
