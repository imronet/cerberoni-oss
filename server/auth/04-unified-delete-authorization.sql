-- Apply after server/auth/01-google-permissions.sql.
-- Aligns public.worker_authorize_job with unified Media + qBittorrent preview/delete
-- without modifying homelab_private.guard_media_submission() or Jellyfin sync migrations.
begin;
set local search_path = '';

create or replace function public.worker_authorize_job(p_job_id uuid, p_app text, p_operation text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.jobs j
    where j.id = p_job_id and j.status = 'running'
      and homelab_private.can_submit(j.user_id, j.type, j.payload)
      and (
        homelab_private.job_operation(j.type, j.payload) = array[p_app, p_operation]
        or (
          j.type in ('library_preview', 'library_delete')
          and j.payload->>'media_type' in ('movie', 'tv')
          and p_app = 'qbittorrent'
          and p_operation = 'delete'
          and homelab_private.has_permission(j.user_id, 'qbittorrent', 'read')
          and homelab_private.has_permission(j.user_id, 'qbittorrent', 'delete')
        )
      )
  );
$$;

revoke all on function public.worker_authorize_job(uuid, text, text) from public, anon, authenticated;
grant execute on function public.worker_authorize_job(uuid, text, text) to service_role;

commit;
