create or replace function public.muse_listening_summary()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare today date := (now() at time zone 'America/Bogota')::date;
declare result jsonb;
begin
  -- Keep the imported timestamp and reuse the recording ID from a unique Spotify match.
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
    where l.user_id = account and l.source = 'listenbrainz' and l.service = 'spotify'
      and l.listened_at >= now() - interval '31 days'
  ), matches as (
    select listenbrainz_key, spotify_key, recording_mbid from candidates
    where listenbrainz_matches = 1 and spotify_matches = 1
  ), recent as (
    select l.source, l.event_key, l.listened_at, l.artist, l.title, l.album, l.service,
      coalesce(l.recording_mbid, m.recording_mbid) as recording_mbid
    from homelab_private.muse_listens l
    left join matches m on l.source = 'spotify_export' and m.spotify_key = l.event_key
    where l.user_id = account and l.listened_at >= now() - interval '30 days'
      and (l.import_id is null or exists (
        select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
      ))
      and not (l.source = 'listenbrainz' and exists (
        select 1 from matches m where m.listenbrainz_key = l.event_key
      ))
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
