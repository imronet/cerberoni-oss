begin;
set local search_path = '';

-- Phase 2: Paginated candidate pool on muse_discovery_runs for instant, zero-token shuffles.
-- Apply after server/music/07-muse-recommendations.sql, 08-muse-curation.sql, and 10-muse-taste-catalog.sql.

alter table homelab_private.muse_discovery_runs
  add column if not exists pool jsonb check (pool is null or jsonb_typeof(pool) = 'array');

-- Cache hits skip quota. On refresh, serve from the non-stale pool before starting a fresh run.
create or replace function public.muse_start_recommendation(p_key text, p_refresh boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare previous homelab_private.muse_discovery_runs%rowtype;
declare run_id uuid;
begin
  if p_key is null or p_key !~ '^[a-z0-9_-]{1,100}$' then raise sqlstate '22023'; end if;
  perform pg_advisory_xact_lock(817421060);
  select * into previous from homelab_private.muse_discovery_runs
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

  if (select count(*) from homelab_private.muse_discovery_runs where started_at > now() - interval '1 minute') >= 3
     or exists (select 1 from homelab_private.muse_discovery_runs
       where user_id = account and finished_at is null and started_at > now() - interval '45 seconds')
     or (select count(*) from homelab_private.muse_discovery_runs
       where user_id = account and started_at > now() - interval '1 day') >= 40 then
    raise sqlstate 'PT429' using message = 'Espera un momento para pedir otra recomendación.';
  end if;

  insert into homelab_private.muse_discovery_runs(user_id, cache_key) values (account, p_key) returning id into run_id;
  return jsonb_build_object('id', run_id, 'previous', previous.result);
end;
$$;

-- Store extra ranked candidates on a just-finished run so subsequent shuffles cost 0 tokens.
create or replace function public.muse_save_pool(p_run uuid, p_pool jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  if p_run is null or p_pool is null or jsonb_typeof(p_pool) <> 'array'
     or jsonb_array_length(p_pool) > 15 or octet_length(p_pool::text) > 28000 then
    raise sqlstate '22023';
  end if;
  update homelab_private.muse_discovery_runs
  set pool = p_pool
  where id = p_run and user_id = account and finished_at is not null
    and started_at >= now() - interval '2 minutes';
end;
$$;

-- Advance the active page from a cached pool and update result so feedback authorization stays valid.
create or replace function public.muse_advance_pool(p_run uuid, p_result jsonb, p_pool jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  if p_run is null or p_pool is null or jsonb_typeof(p_pool) <> 'array'
     or jsonb_array_length(p_pool) > 15 or octet_length(p_pool::text) > 28000 then
    raise sqlstate '22023';
  end if;
  if p_result is not null and (
       jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
       or jsonb_array_length(p_result->'items') > 5 or octet_length(p_result::text) > 16000
     ) then
    raise sqlstate '22023';
  end if;
  perform pg_advisory_xact_lock(817421060);
  update homelab_private.muse_discovery_runs
  set result = coalesce(p_result, result), pool = p_pool
  where id = p_run and user_id = account and not stale
    and finished_at > now() - interval '6 hours';
end;
$$;

revoke all on function public.muse_start_recommendation(text, boolean),
  public.muse_save_pool(uuid, jsonb), public.muse_advance_pool(uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;

grant execute on function public.muse_start_recommendation(text, boolean),
  public.muse_save_pool(uuid, jsonb), public.muse_advance_pool(uuid, jsonb, jsonb)
  to authenticated;

commit;
