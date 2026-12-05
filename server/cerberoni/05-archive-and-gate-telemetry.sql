-- Apply after the Media, Muse listening history, Telegram, and Cinema Jellyfin migrations.
begin;
set local search_path = '';

create or replace view public.archive_media_jobs with (security_invoker = true) as
select id, user_id, type, status, created_at, finished_at, error,
  jsonb_strip_nulls(jsonb_build_object(
    'query', payload->'query', 'display_title', payload->'display_title',
    'media_type', payload->'media_type', 'tmdb_id', payload->'tmdb_id', 'seasons', payload->'seasons'
  )) as payload,
  case when result is not null then jsonb_strip_nulls(jsonb_build_object(
    'title', result->'title', 'message', result->'message', 'complete', result->'complete',
    'request_status', result->'request_status', 'free_gb', result->'free_gb',
    'total_gb', result->'total_gb', 'total', result->'total',
    'results_count', case when jsonb_typeof(result->'results') = 'array' then jsonb_array_length(result->'results') end
  )) end as result
from public.jobs;

revoke all on public.archive_media_jobs from public, anon, authenticated, service_role;
grant select on public.archive_media_jobs to authenticated;

create or replace function public.gate_beast_activity()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := auth.uid();
  v_music boolean;
begin
  if not homelab_private.google_session() or homelab_private.account_email(v_uid) is null
     or not homelab_private.has_permission(v_uid, 'seerr', 'search') then raise sqlstate '42501'; end if;
  v_music := homelab_private.current_user_can_download_music();
  return jsonb_build_object(
    'disk', case when homelab_private.has_permission(v_uid, 'server', 'read') then (
      select jsonb_build_object('free', j.result->'free_gb', 'total', j.result->'total_gb',
        'updated', coalesce(j.finished_at, j.created_at))
      from public.jobs j where j.user_id = v_uid and j.type = 'disk_status' and j.status = 'done'
        and jsonb_typeof(j.result->'free_gb') = 'number' and jsonb_typeof(j.result->'total_gb') = 'number'
      order by coalesce(j.finished_at, j.created_at) desc limit 1
    ) end,
    'muse', greatest(
      case when v_music then (select last_sync_at from homelab_private.muse_profiles where user_id = v_uid) end,
      (select last_sync_at from homelab_private.cinema_jellyfin_links where user_id = v_uid and active)
    ),
    'forge', case when v_music then (
      select max(coalesce(finished_at, started_at)) from public.music_jobs where user_id = v_uid
    ) end,
    'courier', case when v_music then (
      select max(d.available_at) from homelab_private.telegram_deliveries d
      join public.music_jobs j on j.id = d.job_id
      where j.user_id = v_uid and d.status <> 'pending' and d.available_at <= now()
    ) end
  );
end;
$$;

revoke all on function public.gate_beast_activity() from public, anon, authenticated, service_role;
grant execute on function public.gate_beast_activity() to authenticated;
commit;
