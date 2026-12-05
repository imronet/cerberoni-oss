begin;

create table if not exists homelab_private.muse_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  listenbrainz_user text check (char_length(listenbrainz_user) between 1 and 128),
  connection_id uuid,
  sync_through bigint,
  last_sync_at timestamptz,
  next_sync_at timestamptz,
  sync_error text,
  last_manual_sync_at timestamptz,
  last_import_id uuid,
  last_import_at timestamptz,
  last_import_count integer
);

create table if not exists homelab_private.muse_imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null default (now() + interval '1 day'),
  committed_at timestamptz,
  discarded_at timestamptz,
  received_rows boolean not null default false,
  staged_count integer not null default 0 check (staged_count between 0 and 500000)
);
create unique index if not exists muse_one_draft on homelab_private.muse_imports (user_id)
  where committed_at is null and discarded_at is null;

create table if not exists homelab_private.muse_listens (
  user_id uuid not null references auth.users(id) on delete cascade,
  source text not null check (source in ('spotify_export', 'listenbrainz')),
  import_id uuid references homelab_private.muse_imports(id) on delete cascade
    check ((source = 'spotify_export') = (import_id is not null)),
  event_key text not null,
  listened_at timestamptz not null,
  ended_at timestamptz,
  artist text not null check (char_length(artist) between 1 and 250),
  title text not null check (char_length(title) between 1 and 250),
  album text check (char_length(album) <= 250),
  service text check (service in ('spotify', 'apple_music', 'other')),
  spotify_id text check (spotify_id ~ '^[A-Za-z0-9]{22}$'),
  recording_mbid uuid,
  played_ms integer check (played_ms between 1 and 86400000),
  primary key (user_id, source, event_key)
);
create index if not exists muse_listens_recent on homelab_private.muse_listens (user_id, listened_at desc);
create index if not exists muse_listens_spotify_time on homelab_private.muse_listens (user_id, spotify_id, listened_at)
  where source = 'spotify_export';
create index if not exists muse_listens_spotify_end on homelab_private.muse_listens (user_id, spotify_id, ended_at)
  where source = 'spotify_export';
create index if not exists muse_listens_import on homelab_private.muse_listens (import_id) where import_id is not null;
-- Only the owner-run functions below access these tables. Client roles have no policies.
alter table homelab_private.muse_profiles enable row level security;
alter table homelab_private.muse_imports enable row level security;
alter table homelab_private.muse_listens enable row level security;
revoke all on homelab_private.muse_profiles, homelab_private.muse_listens, homelab_private.muse_imports
  from public, anon, authenticated;

-- Turn this on at the recommendation rollout without replacing the upload flow.
create table if not exists homelab_private.muse_settings (
  singleton boolean primary key default true check (singleton),
  enforce_import_cooldown boolean not null default false
);
alter table homelab_private.muse_settings enable row level security;
revoke all on homelab_private.muse_settings from public, anon, authenticated;
insert into homelab_private.muse_settings default values on conflict do nothing;

create or replace function homelab_private.muse_account()
returns uuid language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(homelab_private.current_user_can_download_music(), false) then
    raise sqlstate '42501' using message = 'Tu cuenta no tiene acceso a The Muse.';
  end if;
  return auth.uid();
end;
$$;
revoke all on function homelab_private.muse_account() from public, anon, authenticated;

create or replace function homelab_private.muse_import_unlock(p_last timestamptz)
returns timestamptz language sql stable set search_path = '' as $$
  select case when enforce_import_cooldown then p_last + interval '1080 hours' end
  from homelab_private.muse_settings where singleton;
$$;
revoke all on function homelab_private.muse_import_unlock(timestamptz) from public, anon, authenticated;

create or replace function public.muse_history_settings()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare profile homelab_private.muse_profiles%rowtype;
begin
  select * into profile from homelab_private.muse_profiles where user_id = account;
  return jsonb_build_object(
    'listenbrainz_user', profile.listenbrainz_user, 'last_sync_at', profile.last_sync_at,
    'next_sync_at', profile.next_sync_at, 'sync_error', profile.sync_error,
    'last_import_at', profile.last_import_at, 'last_import_count', profile.last_import_count,
    'next_import_at', homelab_private.muse_import_unlock(profile.last_import_at),
    'import_pending', exists (select 1 from homelab_private.muse_imports where user_id = account
      and committed_at is null and discarded_at is null and expires_at > now())
  );
end;
$$;

-- Only the server that verified the ListenBrainz token can bind an account.
create or replace function public.muse_bind_listenbrainz(p_user uuid, p_name text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not coalesce(homelab_private.has_permission(p_user, 'apple_music', 'download'), false) then
    raise sqlstate '42501' using message = 'Tu cuenta no tiene acceso a The Muse.';
  end if;
  if p_name is null or char_length(p_name) not between 1 and 128 or p_name ~ '[[:cntrl:]]' then
    raise sqlstate '22023' using message = 'Perfil de ListenBrainz inválido.';
  end if;
  insert into homelab_private.muse_profiles (user_id, listenbrainz_user, connection_id, next_sync_at)
  values (p_user, p_name, gen_random_uuid(), now())
  on conflict (user_id) do update set
    listenbrainz_user = excluded.listenbrainz_user, connection_id = excluded.connection_id,
    sync_through = null, last_sync_at = null, next_sync_at = now(), sync_error = null, last_manual_sync_at = null
  where muse_profiles.listenbrainz_user is distinct from excluded.listenbrainz_user;
end;
$$;

create or replace function public.muse_unlink_listenbrainz()
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  update homelab_private.muse_profiles set listenbrainz_user = null, connection_id = null, sync_through = null,
    last_sync_at = null, next_sync_at = null, sync_error = null, last_manual_sync_at = null where user_id = account;
end;
$$;

create or replace function public.muse_request_sync()
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  update homelab_private.muse_profiles
  set next_sync_at = now(), last_manual_sync_at = now()
  where user_id = account and connection_id is not null
    and (last_manual_sync_at is null or last_manual_sync_at < now() - interval '1 minute')
    and (sync_error is null or next_sync_at <= now());
  if not found then
    raise sqlstate 'PT429' using message = 'La sincronización aún no se puede reintentar.';
  end if;
end;
$$;

create or replace function public.muse_sync_due()
returns table (user_id uuid, listenbrainz_user text, connection_id uuid, sync_through bigint)
language plpgsql security definer set search_path = '' as $$
begin
  -- Clean a bounded batch so a discarded archive cannot stall the next sync.
  update homelab_private.muse_imports set discarded_at = now()
  where committed_at is null and discarded_at is null and expires_at <= now();
  delete from homelab_private.muse_listens where ctid in (
    select l.ctid from homelab_private.muse_imports i
    join homelab_private.muse_listens l on l.import_id = i.id where i.discarded_at is not null limit 2000
  );
  delete from homelab_private.muse_imports i where i.discarded_at is not null
    and not exists (select 1 from homelab_private.muse_listens l where l.import_id = i.id);
  return query select p.user_id, p.listenbrainz_user, p.connection_id, p.sync_through
  from homelab_private.muse_profiles p
  where p.connection_id is not null and p.next_sync_at <= now()
    and homelab_private.has_permission(p.user_id, 'apple_music', 'download')
  order by p.next_sync_at, p.user_id limit 10;
end;
$$;

create or replace function public.muse_store_sync(
  p_user uuid, p_connection uuid, p_through bigint, p_rows jsonb, p_retry_seconds integer default null
) returns boolean language plpgsql security definer set search_path = '' as $$
declare profile homelab_private.muse_profiles%rowtype;
begin
  select * into profile from homelab_private.muse_profiles where user_id = p_user for update;
  if profile.connection_id is null or profile.connection_id is distinct from p_connection
     or not coalesce(homelab_private.has_permission(p_user, 'apple_music', 'download'), false) then return false; end if;
  if p_retry_seconds is not null then
    update homelab_private.muse_profiles set sync_error = 'No se pudo completar la sincronización. Se reintentará automáticamente.',
      next_sync_at = now() + make_interval(secs => greatest(60, least(86400, p_retry_seconds)))
    where user_id = p_user;
    return true;
  end if;
  if p_through is null or p_through <= coalesce(profile.sync_through, 0) or
     p_through > extract(epoch from now()) + 60 or jsonb_typeof(p_rows) is distinct from 'array' then return false; end if;
  if jsonb_array_length(p_rows) > 10000 then raise sqlstate '22023' using message = 'Lote de escuchas demasiado grande.'; end if;

  insert into homelab_private.muse_listens
    (user_id, source, event_key, listened_at, artist, title, album, service, spotify_id, recording_mbid)
  select p_user, 'listenbrainz',
    encode(sha256(convert_to(jsonb_build_array(r.listened_at, r.recording_key)::text, 'UTF8')), 'hex'),
    to_timestamp(r.listened_at), r.artist, r.title, r.album, r.service, r.spotify_id, r.recording_mbid
  from jsonb_to_recordset(p_rows) as r(listened_at bigint, recording_key text, artist text, title text, album text,
    service text, spotify_id text, recording_mbid uuid)
  where r.listened_at between 1033430400 and p_through
  on conflict do nothing;

  update homelab_private.muse_profiles set sync_through = p_through, last_sync_at = now(),
    next_sync_at = now() + case when p_through < extract(epoch from now()) - 900
      then interval '1 minute' else interval '15 minutes' end,
    sync_error = null where user_id = p_user;
  return true;
end;
$$;

create or replace function public.muse_begin_import(p_fingerprint text)
returns uuid language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare last_import timestamptz;
declare draft homelab_private.muse_imports%rowtype;
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise sqlstate '22023' using message = 'Archivo inválido.';
  end if;
  insert into homelab_private.muse_profiles (user_id) values (account) on conflict do nothing;
  select last_import_at into last_import from homelab_private.muse_profiles where user_id = account for update;
  if homelab_private.muse_import_unlock(last_import) > now() then
    raise sqlstate 'PT429' using message = 'Puedes importar un historial cada 45 días.';
  end if;
  update homelab_private.muse_imports set discarded_at = now() where user_id = account and expires_at <= now()
    and committed_at is null and discarded_at is null;
  insert into homelab_private.muse_imports (user_id, fingerprint) values (account, p_fingerprint)
    on conflict (user_id) where committed_at is null and discarded_at is null do nothing;
  select * into draft from homelab_private.muse_imports where user_id = account
    and committed_at is null and discarded_at is null;
  if draft.fingerprint is distinct from p_fingerprint then
    raise sqlstate 'PT409' using message = 'Selecciona los mismos archivos o descarta la carga pendiente.';
  end if;
  return draft.id;
end;
$$;

create or replace function public.muse_stage_import(p_import uuid, p_rows jsonb)
returns integer language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare added integer;
begin
  if jsonb_typeof(p_rows) is distinct from 'array' then
    raise sqlstate '22023' using message = 'Lote inválido.';
  end if;
  if jsonb_array_length(p_rows) not between 1 and 500 or octet_length(p_rows::text) > 2000000 then
    raise sqlstate '22023' using message = 'Lote inválido.';
  end if;
  perform 1 from homelab_private.muse_imports where id = p_import and user_id = account and expires_at > now()
    and committed_at is null and discarded_at is null for update;
  if not found then raise sqlstate 'PT409' using message = 'La carga venció o fue descartada.'; end if;

  -- A batch is durable, but its rows stay hidden until the whole import commits.
  insert into homelab_private.muse_listens as existing
    (user_id, source, import_id, event_key, listened_at, ended_at, artist, title, album, service, spotify_id, played_ms)
  select account, 'spotify_export', p_import, encode(sha256(convert_to(jsonb_build_array(extract(epoch from r.ended_at),
    coalesce(r.spotify_id, jsonb_build_array(r.artist, r.title, r.album)::text), r.played_ms)::text, 'UTF8')), 'hex'),
    r.ended_at - r.played_ms * interval '1 millisecond', r.ended_at, r.artist, r.title, r.album, 'spotify', r.spotify_id, r.played_ms
  from (
    select distinct on (ended_at, coalesce(spotify_id, jsonb_build_array(artist, title, album)::text), played_ms) *
    from jsonb_to_recordset(p_rows) as r(ended_at timestamptz, artist text, title text, album text, spotify_id text, played_ms integer)
    where r.ended_at >= '2002-10-04T00:00:00Z' and r.ended_at <= now() + interval '1 day'
  ) r
  on conflict (user_id, source, event_key) do update set import_id = excluded.import_id
  where exists (select 1 from homelab_private.muse_imports i where i.id = existing.import_id and i.discarded_at is not null);
  get diagnostics added = row_count;
  update homelab_private.muse_imports set staged_count = staged_count + added, received_rows = true where id = p_import;
  return added;
end;
$$;

create or replace function public.muse_finish_import(p_import uuid)
returns integer language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare profile homelab_private.muse_profiles%rowtype;
declare added integer;
begin
  select * into profile from homelab_private.muse_profiles where user_id = account for update;
  if profile.last_import_id = p_import then return profile.last_import_count; end if;
  if homelab_private.muse_import_unlock(profile.last_import_at) > now() then
    raise sqlstate 'PT429' using message = 'Puedes importar un historial cada 45 días.';
  end if;
  update homelab_private.muse_imports set committed_at = now()
    where id = p_import and user_id = account and expires_at > now() and received_rows
      and committed_at is null and discarded_at is null
    returning staged_count into added;
  if not found then raise sqlstate 'PT409' using message = 'No hay escuchas listas para importar.'; end if;
  update homelab_private.muse_profiles set last_import_id = p_import, last_import_at = now(), last_import_count = added
    where user_id = account;
  return added;
end;
$$;

create or replace function public.muse_discard_import()
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  update homelab_private.muse_imports set discarded_at = now()
  where user_id = account and committed_at is null and discarded_at is null;
end;
$$;

create or replace function public.muse_listening_summary()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare result jsonb;
begin
  -- Only merge an unambiguous Spotify ID and timestamp match across the two sources.
  with candidates as (
    select l.event_key as listenbrainz_key,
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
  ), recent as (
    select l.* from homelab_private.muse_listens l
    where l.user_id = account and l.listened_at >= now() - interval '30 days'
      and (l.import_id is null or exists (
        select 1 from homelab_private.muse_imports i where i.id = l.import_id and i.committed_at is not null
      ))
      and not (l.source = 'listenbrainz' and exists (
        select 1 from candidates c where c.listenbrainz_key = l.event_key
          and c.listenbrainz_matches = 1 and c.spotify_matches = 1
      ))
  )
  select jsonb_build_object(
    'recent', coalesce((
      select jsonb_agg(to_jsonb(r) order by r.listened_at desc, r.id) from (
        select source || ':' || event_key as id, listened_at, artist, title, album, service
        from recent order by listened_at desc, id limit 20
      ) r
    ), '[]'::jsonb),
    'artists', coalesce((
      select jsonb_agg(to_jsonb(a) order by a.plays desc, a.artist) from (
        select min(artist) as artist, count(*) as plays from recent
        group by lower(artist) order by plays desc, artist limit 3
      ) a
    ), '[]'::jsonb)
  ) into result;
  return result;
end;
$$;

revoke all on function public.muse_history_settings(), public.muse_unlink_listenbrainz(),
  public.muse_request_sync(), public.muse_begin_import(text), public.muse_stage_import(uuid, jsonb),
  public.muse_finish_import(uuid), public.muse_discard_import(), public.muse_listening_summary()
  from public, anon, authenticated;
grant execute on function public.muse_history_settings(), public.muse_unlink_listenbrainz(),
  public.muse_request_sync(), public.muse_begin_import(text), public.muse_stage_import(uuid, jsonb),
  public.muse_finish_import(uuid), public.muse_discard_import(), public.muse_listening_summary() to authenticated;

revoke all on function public.muse_bind_listenbrainz(uuid, text), public.muse_sync_due(),
  public.muse_store_sync(uuid, uuid, bigint, jsonb, integer) from public, anon, authenticated;
grant execute on function public.muse_bind_listenbrainz(uuid, text), public.muse_sync_due(),
  public.muse_store_sync(uuid, uuid, bigint, jsonb, integer) to service_role;

commit;
