begin;
set local search_path = '';

-- Phase B (The Gate v2): grounded replies for The Muse chat turns + relaxed chat/discovery per-minute cap.
-- Apply after server/music/12-muse-quota-and-catalog-index.sql.

create or replace function public.muse_save_chat_recommendation(p_turn_id uuid, p_result jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account uuid := homelab_private.muse_account();
  custom_reply text;
  stored_result jsonb;
begin
  if p_turn_id is null or p_result is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise sqlstate '42501';
  end if;
  if jsonb_typeof(p_result) <> 'object' or jsonb_typeof(p_result->'items') is distinct from 'array'
     or jsonb_array_length(p_result->'items') > 5 or octet_length(p_result::text) > 18000 then
    raise sqlstate '22023';
  end if;

  custom_reply := nullif(left(trim(regexp_replace(coalesce(p_result->>'reply', ''), '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]', '', 'g')), 1150), '');
  stored_result := p_result - 'reply';

  update public.chat_turns set
    music_recommendations = stored_result,
    reply = coalesce(
      custom_reply,
      case
        when jsonb_array_length(stored_result->'items') > 0 and stored_result->>'approximate' = 'true'
          then 'Estas opciones son afines. El catálogo no tiene suficiente información para confirmar el matiz que pediste.'
        when jsonb_array_length(stored_result->'items') > 0
          then 'Esto encontré en The Muse.'
        when stored_result->>'status' = 'no_profile'
          then 'Importa tus escuchas o vincula ListenBrainz en The Muse para empezar.'
        when stored_result->>'status' = 'unknown_artist'
          then 'No pude identificar a ese artista. Prueba con su nombre completo o con otro artista.'
        else 'No encontré canciones nuevas con esos criterios. Prueba con una búsqueda más amplia.'
      end
    )
  where id = p_turn_id and user_id = account and reply is null;
  if not found then raise sqlstate '42501'; end if;
end;
$$;

-- Slightly relax per-minute cap (6/min, 60/day) so interactive chat does not collide with card refreshes.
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

  if (select count(*) from homelab_private.muse_discovery_runs where started_at > now() - interval '1 minute') >= 6
     or exists (select 1 from homelab_private.muse_discovery_runs
       where user_id = account and finished_at is null and started_at > now() - interval '45 seconds')
     or (select count(*) from homelab_private.muse_discovery_runs
       where user_id = account and started_at > now() - interval '1 day') >= 60 then
    raise sqlstate 'PT429' using message = 'Espera un momento para pedir otra recomendación.';
  end if;

  insert into homelab_private.muse_discovery_runs(user_id, cache_key) values (account, p_key) returning id into run_id;
  return jsonb_build_object('id', run_id, 'previous', previous.result);
end;
$$;

revoke all on function
  public.muse_save_chat_recommendation(uuid, jsonb),
  public.muse_start_recommendation(text, boolean)
  from public, anon, authenticated, service_role;

grant execute on function
  public.muse_save_chat_recommendation(uuid, jsonb),
  public.muse_start_recommendation(text, boolean)
  to authenticated;

commit;
