begin;
set local search_path = '';

-- The Gate v3: Thread Entity Registry, server-protected iTunes cache,
-- pure-SQL homelab availability check, per-step Oracle telemetry, and unified turn save.
-- Apply after server/chat/02-chat-music.sql, server/cerberoni/03-oracle-monitor.sql,
-- server/cinema/05-gate-v2-chat-reply.sql, and server/music/13-muse-gate-v2.sql.

-- 1. Thread Entity Registry (FIFO, max 12 recent entities per owned thread).
alter table public.chat_threads
  add column if not exists working_entities jsonb not null default '[]'::jsonb;

create or replace function public.gate_save_working_entities(p_thread_id uuid, p_entities jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
begin
  if account_id is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise exception 'Chat no autorizado' using errcode = '42501';
  end if;
  if p_thread_id is null or p_entities is null or jsonb_typeof(p_entities) <> 'array'
     or jsonb_array_length(p_entities) > 12 or octet_length(p_entities::text) > 6144 then
    raise exception 'Registro de entidades inválido' using errcode = '22023';
  end if;
  update public.chat_threads
  set working_entities = p_entities, updated_at = now()
  where id = p_thread_id and user_id = account_id;
  if not found then
    raise exception 'Conversación no encontrada' using errcode = '42501';
  end if;
end;
$$;

-- 2. Server-protected iTunes catalog cache (prevents cache poisoning by arbitrary clients).
create table if not exists homelab_private.itunes_catalog_cache (
  cache_key text primary key check (char_length(cache_key) between 1 and 140),
  kind text not null check (kind in ('artist', 'albums', 'songs')),
  payload jsonb not null,
  expires_at timestamptz not null,
  updated_at timestamptz not null default now()
);
create index if not exists itunes_catalog_cache_expires
  on homelab_private.itunes_catalog_cache (expires_at);

alter table homelab_private.itunes_catalog_cache enable row level security;
revoke all on homelab_private.itunes_catalog_cache from public, anon, authenticated;

create or replace function public.muse_itunes_cache_get(p_cache_key text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  cached jsonb;
begin
  if account_id is null or not homelab_private.google_session() or (
    not homelab_private.has_permission(account_id, 'seerr', 'search')
    and not homelab_private.has_permission(account_id, 'apple_music', 'download')
  ) then
    raise sqlstate '42501';
  end if;
  if p_cache_key is null or char_length(p_cache_key) not between 1 and 140 then
    raise sqlstate '22023';
  end if;
  select c.payload into cached
  from homelab_private.itunes_catalog_cache c
  where c.cache_key = p_cache_key and c.expires_at > now();
  return cached;
end;
$$;

create or replace function public.muse_itunes_cache_set(
  p_key text,
  p_cache_key text,
  p_kind text,
  p_payload jsonb,
  p_ttl_hours integer default 12
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  -- Restrict writes strictly to the Next.js server key (same digest as Oracle Monitor).
  if auth.uid() is null or p_key is null or char_length(p_key) <> 64 or not exists (
    select 1 from homelab_private.oracle_monitor_settings
    where singleton and writer_digest = sha256(convert_to(p_key, 'UTF8'))
  ) then
    raise sqlstate '42501';
  end if;
  if p_cache_key is null or char_length(p_cache_key) not between 1 and 140
     or p_kind not in ('artist', 'albums', 'songs')
     or p_payload is null or octet_length(p_payload::text) > 120000
     or p_ttl_hours is null or p_ttl_hours not between 1 and 48 then
    raise sqlstate '22023';
  end if;

  insert into homelab_private.itunes_catalog_cache (cache_key, kind, payload, expires_at, updated_at)
  values (p_cache_key, p_kind, p_payload, now() + make_interval(hours => p_ttl_hours), now())
  on conflict (cache_key) do update set
    kind = excluded.kind,
    payload = excluded.payload,
    expires_at = excluded.expires_at,
    updated_at = now();

  delete from homelab_private.itunes_catalog_cache where expires_at <= now();
end;
$$;

-- 3. Pure-SQL homelab availability check (<15 ms, zero Seerr/Beast calls, preserves Single Global Slot).
create or replace function public.gate_homelab_availability(p_tmdb_ids integer[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
begin
  if account_id is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise sqlstate '42501';
  end if;
  if p_tmdb_ids is null or cardinality(p_tmdb_ids) not between 1 and 20 then
    raise sqlstate '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'tmdb_id', req.tmdb_id,
      'status', coalesce(
        (select 'in_jellyfin_watched'
         from homelab_private.cinema_watched w
         where w.user_id = account_id and w.source = 'jellyfin' and w.tmdb_id = req.tmdb_id
         limit 1),
        (select case j.status
           when 'pending' then 'requested_pending'
           when 'running' then 'requested_running'
           when 'done' then 'requested_done'
           else 'unknown'
         end
         from public.jobs j
         where j.user_id = account_id and j.type = 'request_media'
           and j.status in ('pending', 'running', 'done')
           and coalesce(j.payload->>'tmdb_id', '') = req.tmdb_id::text
         order by j.created_at desc
         limit 1),
        'unknown'
      )
    ) order by req.ord)
    from unnest(p_tmdb_ids) with ordinality as req(tmdb_id, ord)
    where req.tmdb_id > 0
  ), '[]'::jsonb);
end;
$$;

-- 4. Per-step Oracle telemetry columns on homelab_private.oracle_usage (backwards compatible).
alter table homelab_private.oracle_usage
  add column if not exists turn_id uuid,
  add column if not exists step_index integer check (step_index is null or step_index between 0 and 20),
  add column if not exists thinking_level text check (thinking_level is null or thinking_level in ('minimal', 'low', 'medium', 'high')),
  add column if not exists tool_calls_count integer check (tool_calls_count is null or tool_calls_count >= 0),
  add column if not exists latency_ms integer check (latency_ms is null or latency_ms >= 0),
  add column if not exists stop_reason text check (stop_reason is null or char_length(stop_reason) <= 48);

create index if not exists oracle_usage_by_turn
  on homelab_private.oracle_usage (turn_id, step_index) where turn_id is not null;

create or replace function public.oracle_record_usage(p_key text, p_usage jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_turn uuid;
  v_step integer;
  v_thinking text;
  v_tools integer;
  v_latency integer;
  v_stop text;
begin
  if auth.uid() is null or p_key is null or char_length(p_key) <> 64 or not exists (
    select 1 from homelab_private.oracle_monitor_settings
    where singleton and writer_digest = sha256(convert_to(p_key, 'UTF8'))
  ) then raise sqlstate '42501'; end if;

  v_turn := case when coalesce(p_usage->>'turn_id', '') ~ '^[0-9a-fA-F-]{36}$' then (p_usage->>'turn_id')::uuid else null end;
  v_step := case when jsonb_typeof(p_usage->'step_index') = 'number' then (p_usage->>'step_index')::integer else null end;
  v_thinking := case when p_usage->>'thinking_level' in ('minimal', 'low', 'medium', 'high') then p_usage->>'thinking_level' else null end;
  v_tools := case when jsonb_typeof(p_usage->'tool_calls_count') = 'number' then greatest(0, (p_usage->>'tool_calls_count')::integer) else null end;
  v_latency := case when jsonb_typeof(p_usage->'latency_ms') = 'number' then greatest(0, (p_usage->>'latency_ms')::integer) else null end;
  v_stop := nullif(left(trim(coalesce(p_usage->>'stop_reason', '')), 48), '');

  insert into homelab_private.oracle_usage
    (user_id, operation, model, status, input_tokens, output_tokens, thinking_tokens, searches, estimated_usd, free_tier,
     turn_id, step_index, thinking_level, tool_calls_count, latency_ms, stop_reason)
  values (
    auth.uid(), p_usage->>'operation', p_usage->>'model', (p_usage->>'status')::integer,
    (p_usage->>'input')::integer, (p_usage->>'output')::integer, (p_usage->>'thinking')::integer,
    coalesce((p_usage->>'searches')::integer, 0), (p_usage->>'cost')::numeric, (p_usage->>'free')::boolean,
    v_turn, v_step, v_thinking, v_tools, v_latency, v_stop
  );
end;
$$;

-- 5. Unified post-loop turn completion (prose + grounded cinema/music cards + optional deferred media search).
create or replace function public.gate_finish_turn(
  p_turn_id uuid,
  p_reply text,
  p_cinema jsonb default null,
  p_music jsonb default null,
  p_query text default null
)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  clean_reply text := nullif(trim(regexp_replace(coalesce(p_reply, ''), '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', 'g')), '');
  query_text text := nullif(trim(coalesce(p_query, '')), '');
  queued_job uuid;
begin
  if account_id is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise exception 'Chat no autorizado' using errcode = '42501';
  end if;
  if p_turn_id is null or clean_reply is null or char_length(clean_reply) not between 1 and 1200
     or (query_text is not null and char_length(query_text) > 100) then
    raise exception 'Respuesta inválida' using errcode = '22023';
  end if;
  if p_cinema is not null and (
    jsonb_typeof(p_cinema) <> 'object' or jsonb_typeof(p_cinema->'items') is distinct from 'array'
    or jsonb_array_length(p_cinema->'items') > 5 or octet_length(p_cinema::text) > 22000
  ) then
    raise exception 'Tarjetas de cine inválidas' using errcode = '22023';
  end if;
  if p_music is not null then
    if not homelab_private.has_permission(account_id, 'apple_music', 'download') then
      raise exception 'Sin permiso de música' using errcode = '42501';
    end if;
    if jsonb_typeof(p_music) <> 'object' or jsonb_typeof(p_music->'items') is distinct from 'array'
       or jsonb_array_length(p_music->'items') > 5 or octet_length(p_music::text) > 18000 then
      raise exception 'Tarjetas de música inválidas' using errcode = '22023';
    end if;
  end if;

  perform 1 from public.chat_turns where id = p_turn_id and user_id = account_id and reply is null for update;
  if not found then
    raise exception 'Mensaje no disponible' using errcode = '42501';
  end if;

  if query_text is not null then
    insert into public.jobs (user_id, type, payload)
    values (account_id, 'search_media', jsonb_build_object('query', query_text))
    returning id into queued_job;
  end if;

  update public.chat_turns
  set reply = clean_reply,
      cinema_recommendations = p_cinema,
      music_recommendations = p_music,
      job_id = queued_job
  where id = p_turn_id;
end;
$$;

revoke all on function
  public.gate_save_working_entities(uuid, jsonb),
  public.muse_itunes_cache_get(text),
  public.muse_itunes_cache_set(text, text, text, jsonb, integer),
  public.gate_homelab_availability(integer[]),
  public.oracle_record_usage(text, jsonb),
  public.gate_finish_turn(uuid, text, jsonb, jsonb, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.gate_save_working_entities(uuid, jsonb),
  public.muse_itunes_cache_get(text),
  public.muse_itunes_cache_set(text, text, text, jsonb, integer),
  public.gate_homelab_availability(integer[]),
  public.oracle_record_usage(text, jsonb),
  public.gate_finish_turn(uuid, text, jsonb, jsonb, text)
  to authenticated;

commit;
