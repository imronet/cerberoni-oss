begin;
set local search_path = '';

-- Apply after server/security/01-queue-and-privacy.sql.
create or replace function public.muse_reserve_catalog_search()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  account_id uuid := auth.uid();
begin
  if account_id is null
    or not coalesce(homelab_private.google_session(), false)
    or not coalesce(homelab_private.has_permission(account_id, 'apple_music', 'download'), false)
  then
    raise sqlstate '42501';
  end if;

  perform homelab_private.record_submission(account_id, 'music_catalog_search', 10, 100);
end;
$$;

revoke all on function public.muse_reserve_catalog_search() from public, anon, authenticated, service_role;
grant execute on function public.muse_reserve_catalog_search() to authenticated;

commit;
