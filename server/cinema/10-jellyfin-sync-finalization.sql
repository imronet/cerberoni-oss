-- Apply after 09-jellyfin-realtime-sync.sql, before deploying Muse Sync.
begin;
set local search_path = '';

create or replace function public.cinema_stage_jellyfin_sync(p_user uuid, p_rows jsonb, p_sync_token uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  -- A partial catalog is no longer represented by the previously published fingerprint.
  update homelab_private.cinema_jellyfin_links set library_fingerprint = null
  where user_id = p_user and active;
  if not found then return null; end if;
  return public.cinema_sync_jellyfin_library(p_user, p_rows, p_sync_token, false);
end;
$$;

create or replace function public.cinema_finalize_jellyfin_sync(
  p_user uuid, p_library_rows jsonb, p_sync_token uuid, p_watched_rows jsonb, p_fingerprint text
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_catalog jsonb;
  v_watched integer;
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$' then
    raise sqlstate '22023';
  end if;

  -- Keep unlink from interleaving with publication of the final snapshot.
  perform 1 from homelab_private.cinema_jellyfin_links
  where user_id = p_user and active for update;
  if not found then return null; end if;

  v_catalog := public.cinema_sync_jellyfin_library(p_user, p_library_rows, p_sync_token, true);
  v_watched := public.cinema_store_jellyfin_sync(p_user, p_watched_rows, p_fingerprint => p_fingerprint);
  return v_catalog || jsonb_build_object('watched', v_watched);
end;
$$;

create or replace function public.cinema_touch_jellyfin_sync(p_user uuid, p_fingerprint text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_user is null or p_fingerprint is null then raise sqlstate '22023'; end if;
  update homelab_private.cinema_jellyfin_links
  set last_sync_at = now(), next_sync_at = now() + interval '1 minute', sync_error = null, updated_at = now()
  where user_id = p_user and active and library_fingerprint = p_fingerprint;
  return found;
end;
$$;

revoke all on function public.cinema_stage_jellyfin_sync(uuid, jsonb, uuid),
  public.cinema_touch_jellyfin_sync(uuid, text),
  public.cinema_finalize_jellyfin_sync(uuid, jsonb, uuid, jsonb, text)
  from public, anon, authenticated, service_role;
grant execute on function public.cinema_stage_jellyfin_sync(uuid, jsonb, uuid),
  public.cinema_touch_jellyfin_sync(uuid, text),
  public.cinema_finalize_jellyfin_sync(uuid, jsonb, uuid, jsonb, text)
  to service_role;
commit;
