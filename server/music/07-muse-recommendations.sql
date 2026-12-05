begin;

create table if not exists homelab_private.muse_discovery_runs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  cache_key text not null check (char_length(cache_key) between 1 and 100),
  started_at timestamptz not null default now(),
  artist_lookup_at timestamptz,
  finished_at timestamptz,
  result jsonb,
  stale boolean not null default false
);
create index if not exists muse_discovery_by_user on homelab_private.muse_discovery_runs (user_id, started_at desc);
create index if not exists muse_discovery_by_time on homelab_private.muse_discovery_runs (started_at);

create table if not exists homelab_private.muse_discovery_feedback (
  user_id uuid not null references auth.users(id) on delete cascade,
  recording_mbid uuid not null,
  decision text not null check (decision in ('more', 'hide')),
  updated_at timestamptz not null default now(),
  primary key (user_id, recording_mbid)
);
alter table homelab_private.muse_discovery_runs enable row level security;
alter table homelab_private.muse_discovery_feedback enable row level security;
revoke all on homelab_private.muse_discovery_runs, homelab_private.muse_discovery_feedback from public, anon, authenticated;

alter table public.chat_turns add column if not exists music_recommendations jsonb;

create or replace function homelab_private.muse_text_key(p_text text)
returns text language sql immutable strict parallel safe set search_path = '' as $$
  select trim(regexp_replace(lower(p_text), '[^[:alnum:]]+', ' ', 'g'));
$$;
create index if not exists muse_listens_track_key on homelab_private.muse_listens
  (user_id, homelab_private.muse_text_key(artist), homelab_private.muse_text_key(title));
create index if not exists muse_listens_recording_mbid on homelab_private.muse_listens
  (user_id, recording_mbid) where recording_mbid is not null;

-- A matching Spotify import keeps its timestamp, with the MusicBrainz ID from ListenBrainz.
create or replace function homelab_private.muse_listening_events(p_account uuid, p_since timestamptz)
returns table (source text, event_key text, listened_at timestamptz, artist text, title text, album text,
  service text, recording_mbid uuid, played_ms integer)
language sql stable set search_path = '' as $$
  with candidates as (
    select l.event_key as listenbrainz_key, s.event_key as spotify_key, l.recording_mbid,
      count(*) over (partition by l.event_key) as listenbrainz_matches,
      count(*) over (partition by s.event_key) as spotify_matches
    from homelab_private.muse_listens l
    join homelab_private.muse_listens s on s.user_id = l.user_id
      and s.source = 'spotify_export' and s.spotify_id = l.spotify_id
      and (s.listened_at between l.listened_at - interval '8 seconds' and l.listened_at + interval '8 seconds'
        or s.ended_at between l.listened_at - interval '8 seconds' and l.listened_at + interval '8 seconds')
    join homelab_private.muse_imports i on i.id = s.import_id and i.committed_at is not null
    where l.user_id = p_account and l.source = 'listenbrainz' and l.service = 'spotify'
      and l.listened_at >= p_since - interval '1 day'
  ), matches as (
    select c.listenbrainz_key, c.spotify_key, c.recording_mbid from candidates c
    where c.listenbrainz_matches = 1 and c.spotify_matches = 1
  )
  select l.source, l.event_key, l.listened_at, l.artist, l.title, l.album, l.service,
    coalesce(l.recording_mbid, m.recording_mbid), l.played_ms
  from homelab_private.muse_listens l
  left join matches m on l.source = 'spotify_export' and m.spotify_key = l.event_key
  where l.user_id = p_account and l.listened_at >= p_since
    and (l.import_id is null or exists (
      select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
    ))
    and not (l.source = 'listenbrainz' and exists (
      select 1 from matches m where m.listenbrainz_key = l.event_key
    ));
$$;
revoke all on function homelab_private.muse_text_key(text),
  homelab_private.muse_listening_events(uuid, timestamptz) from public, anon, authenticated;

create or replace function public.muse_listening_summary()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare today date := (now() at time zone 'America/Bogota')::date;
declare result jsonb;
begin
  with recent as (
    select * from homelab_private.muse_listening_events(account, now() - interval '30 days')
  ), daily_counts as (
    select (listened_at at time zone 'America/Bogota')::date as day, count(*) as plays
    from recent where listened_at >= ((today - 6)::timestamp at time zone 'America/Bogota')
    group by 1
  )
  select jsonb_build_object(
    'recent', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.listened_at desc, r.id) from (
        select source || ':' || event_key as id, listened_at, artist, title, album, service, recording_mbid
        from recent order by listened_at desc, id limit 20
      ) r
    ), '[]'::jsonb),
    'artists', coalesce((
      select jsonb_agg(to_jsonb(a) order by a.plays desc, a.artist) from (
        select min(artist) as artist, count(*) as plays from recent
        group by lower(artist) order by plays desc, artist limit 3
      ) a
    ), '[]'::jsonb),
    'days', (
      select jsonb_agg(jsonb_build_object('date', today + days.offset_days, 'plays', coalesce(d.plays, 0)) order by days.offset_days)
      from generate_series(-6, 0) as days(offset_days)
      left join daily_counts d on d.day = today + days.offset_days
    )
  ) into result;
  return result;
end;
$$;

create or replace function public.muse_recommendation_profile()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare result jsonb;
begin
  with history as (
    select *, homelab_private.muse_text_key(artist) as artist_key
    from homelab_private.muse_listening_events(account, now() - interval '365 days')
    where played_ms is null or played_ms >= 30000
  ), top as (
    select artist_key, min(artist) as artist, count(*) filter (where listened_at > now() - interval '30 days') as recent,
      count(*) as plays
    from history group by artist_key
    order by 3 * ln(1 + count(*) filter (where listened_at > now() - interval '30 days')) + ln(1 + count(*)) desc,
      artist_key limit 6
  )
  select jsonb_build_object(
    'seeds', coalesce((
      select jsonb_agg(jsonb_build_object('artist', t.artist, 'recording', h.recording_mbid, 'title', h.title)
        order by 3 * ln(1 + t.recent) + ln(1 + t.plays) desc, t.artist_key)
      from top t
      left join lateral (
        select recording_mbid, title from history where artist_key = t.artist_key
        order by (recording_mbid is null), listened_at desc, recording_mbid limit 1
      ) h on true
    ), '[]'::jsonb),
    'likes', coalesce((
      select jsonb_agg(f.recording_mbid order by f.updated_at desc) from (
        select recording_mbid, updated_at from homelab_private.muse_discovery_feedback
        where user_id = account and decision = 'more' order by updated_at desc limit 3
      ) f
    ), '[]'::jsonb),
    'favorite', (
      select source_url from public.music_favorites where user_id = account order by created_at desc, url limit 1
    )
  ) into result;
  return result;
end;
$$;

-- Check only the bounded shortlist against the complete, committed history.
create or replace function public.muse_check_candidates(p_tracks jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare result jsonb;
begin
  if p_tracks is null or jsonb_typeof(p_tracks) <> 'array' or octet_length(p_tracks::text) > 24000 then
    raise sqlstate '22023';
  end if;
  if jsonb_array_length(p_tracks) > 50 then raise sqlstate '22023'; end if;
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id,
    'excluded', exists (
      select 1 from homelab_private.muse_discovery_feedback f
      where f.user_id = account and f.recording_mbid = t.id
    ) or exists (
      select 1 from homelab_private.muse_listens l
      where l.user_id = account and (
        l.recording_mbid = t.id or (
          homelab_private.muse_text_key(l.artist) = homelab_private.muse_text_key(t.artist)
          and homelab_private.muse_text_key(l.title) = homelab_private.muse_text_key(t.title)
        )
      ) and (l.import_id is null or exists (
        select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
      ))
    ),
    'known_artist', exists (
      select 1 from homelab_private.muse_listens l
      where l.user_id = account and homelab_private.muse_text_key(l.artist) = homelab_private.muse_text_key(t.artist)
        and (l.import_id is null or exists (
          select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
        ))
    )
  )), '[]'::jsonb) into result
  from jsonb_to_recordset(p_tracks) as t(id uuid, artist text, title text);
  return result;
end;
$$;

-- Cache hits skip quota. Reserve one run before reaching shared catalog providers.
create or replace function public.muse_start_recommendation(p_key text, p_refresh boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare previous homelab_private.muse_discovery_runs%rowtype;
declare run_id uuid;
begin
  if p_key is null or p_key !~ '^[a-z0-9_-]{1,100}$' then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(817421060);
  -- Session revocation is checked before reading cached results.
  select * into previous from homelab_private.muse_discovery_runs
  where user_id = account and cache_key = p_key and result is not null
  order by started_at desc limit 1;
  if not coalesce(p_refresh, false) and not previous.stale and previous.finished_at >
      now() - (case when jsonb_array_length(previous.result->'items') > 0 then interval '6 hours' else interval '5 minutes' end) then
    return jsonb_build_object('cached', previous.result);
  end if;
  if (select count(*) from homelab_private.muse_discovery_runs where started_at > now() - interval '1 minute') >= 3
     or exists (select 1 from homelab_private.muse_discovery_runs
       where user_id = account and finished_at is null and started_at > now() - interval '45 seconds')
     or (select count(*) from homelab_private.muse_discovery_runs
       where user_id = account and started_at > now() - interval '1 day') >= 40 then
    raise sqlstate 'PT429' using message = 'Espera un momento para pedir otra recomendación.';
  end if;
  delete from homelab_private.muse_discovery_runs where started_at < now() - interval '1 day';
  insert into homelab_private.muse_discovery_runs(user_id, cache_key) values (account, p_key) returning id into run_id;
  return jsonb_build_object('id', run_id, 'previous', previous.result);
end;
$$;

create or replace function public.muse_reserve_artist_lookup(p_run uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  perform pg_advisory_xact_lock(817421061);
  if exists (select 1 from homelab_private.muse_discovery_runs
      where artist_lookup_at > clock_timestamp() - interval '1100 milliseconds') then
    return false;
  end if;
  update homelab_private.muse_discovery_runs set artist_lookup_at = clock_timestamp()
  where id = p_run and user_id = account and artist_lookup_at is null and finished_at is null
    and started_at >= now() - interval '25 seconds';
  return found;
end;
$$;

create or replace function public.muse_finish_recommendation(p_run uuid, p_result jsonb, p_turn_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  if p_result is not null and (
       jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
       or octet_length(p_result::text) > 16000
     ) then raise sqlstate '22023'; end if;
  if p_result is not null and jsonb_array_length(p_result->'items') > 5 then raise sqlstate '22023'; end if;
  if p_run is not null then
    update homelab_private.muse_discovery_runs set result = p_result, finished_at = now()
    where id = p_run and user_id = account and finished_at is null and started_at >= now() - interval '2 minutes';
    if not found then raise sqlstate '42501'; end if;
  end if;
  if p_turn_id is not null then
    if p_result is null or not coalesce(homelab_private.can_use_chat(), false) then raise sqlstate '42501'; end if;
    update public.chat_turns set music_recommendations = p_result,
      reply = case when jsonb_array_length(p_result->'items') > 0 and p_result->>'approximate' = 'true'
        then 'Estas opciones son afines. El catálogo no tiene suficiente información para confirmar el matiz que pediste.'
        when jsonb_array_length(p_result->'items') > 0 then 'Esto encontré en The Muse.'
        when p_result->>'status' = 'no_profile' then 'Importa tus escuchas o vincula ListenBrainz en The Muse para empezar.'
        when p_result->>'status' = 'unknown_artist' then 'No pude identificar a ese artista. Prueba con su nombre completo o con otro artista.'
        else 'No encontré canciones nuevas con esos criterios. Prueba con una búsqueda más amplia.' end
    where id = p_turn_id and user_id = account and reply is null;
    if not found then raise sqlstate '42501'; end if;
  end if;
end;
$$;

create or replace function public.muse_record_feedback(p_recording uuid, p_decision text)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare candidate jsonb := jsonb_build_object('items', jsonb_build_array(jsonb_build_object('id', p_recording)));
begin
  if p_recording is null or p_decision is null or p_decision not in ('more', 'hide') then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(817421060);
  if not exists (select 1 from homelab_private.muse_discovery_runs where user_id = account and result @> candidate)
     and not exists (select 1 from public.chat_turns where user_id = account and music_recommendations @> candidate) then
    raise sqlstate '42501';
  end if;
  insert into homelab_private.muse_discovery_feedback(user_id, recording_mbid, decision)
  values (account, p_recording, p_decision)
  on conflict (user_id, recording_mbid) do update set decision = excluded.decision, updated_at = now();
  update homelab_private.muse_discovery_runs set stale = true where user_id = account and not stale;
end;
$$;

create or replace function public.muse_recommendation_feedback(p_recordings uuid[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  if p_recordings is null or cardinality(p_recordings) > 5 then raise sqlstate '22023'; end if;
  return coalesce((
    select jsonb_object_agg(recording_mbid::text, decision) from homelab_private.muse_discovery_feedback
    where user_id = account and recording_mbid = any(p_recordings)
  ), '{}'::jsonb);
end;
$$;

revoke all on function public.muse_recommendation_profile(), public.muse_check_candidates(jsonb),
  public.muse_start_recommendation(text, boolean), public.muse_finish_recommendation(uuid, jsonb, uuid),
  public.muse_reserve_artist_lookup(uuid), public.muse_record_feedback(uuid, text),
  public.muse_recommendation_feedback(uuid[]) from public, anon, authenticated;
grant execute on function public.muse_recommendation_profile(), public.muse_check_candidates(jsonb),
  public.muse_start_recommendation(text, boolean), public.muse_finish_recommendation(uuid, jsonb, uuid),
  public.muse_reserve_artist_lookup(uuid), public.muse_record_feedback(uuid, text),
  public.muse_recommendation_feedback(uuid[]) to authenticated;

update homelab_private.muse_settings set enforce_import_cooldown = true where singleton;

commit;
