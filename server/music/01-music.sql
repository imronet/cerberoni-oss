begin;

insert into homelab_private.operations (app, operation)
values ('apple_music', 'download') on conflict do nothing;

create table if not exists public.music_jobs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id),
  url text not null check (
    char_length(url) <= 2048 and url ~ '^https://music\.apple\.com/[a-z]{2}/(album|song)/([^/?#[:space:]]+/)?[0-9]+/?([?#][^[:space:]]*)?$'
  ),
  formats text[] not null check (
    array_ndims(formats) = 1 and cardinality(formats) between 1 and 3
    and array_position(formats, null) is null
    and formats <@ array['aac', 'alac', 'atmos']
    and cardinality(formats) = (('aac' = any(formats))::int + ('alac' = any(formats))::int + ('atmos' = any(formats))::int)
  ),
  authorized boolean not null check (authorized),
  status text not null default 'pending' check (status in ('pending', 'running', 'done', 'failed')),
  result jsonb,
  error text,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz
);

create index if not exists music_jobs_user_activity on public.music_jobs (user_id, created_at desc);
create index if not exists music_jobs_pending on public.music_jobs (created_at, id) where status = 'pending';
-- Keep one music job active across all formats and accounts.
create unique index if not exists music_jobs_one_running on public.music_jobs ((true)) where status = 'running';

create or replace function homelab_private.current_user_can_download_music()
returns boolean language sql stable security definer set search_path = '' as $$
  select homelab_private.google_session()
    and homelab_private.has_permission(auth.uid(), 'apple_music', 'download');
$$;
revoke all on function homelab_private.current_user_can_download_music() from public, anon, authenticated;
grant execute on function homelab_private.current_user_can_download_music() to authenticated;

alter table public.music_jobs enable row level security;
revoke all on public.music_jobs from public, anon, authenticated;
grant select on public.music_jobs to authenticated;
grant insert (url, formats, authorized) on public.music_jobs to authenticated;
grant select, update on public.music_jobs to service_role;
drop policy if exists music_jobs_read on public.music_jobs;
create policy music_jobs_read on public.music_jobs for select to authenticated using (
  user_id = (select auth.uid()) and (select homelab_private.current_user_can_download_music())
);
drop policy if exists music_jobs_submit on public.music_jobs;
create policy music_jobs_submit on public.music_jobs for insert to authenticated with check (
  user_id = (select auth.uid()) and (select homelab_private.current_user_can_download_music())
);

create or replace function public.claim_music_job()
returns setof public.music_jobs language plpgsql security definer set search_path = '' as $$
begin
  if not pg_try_advisory_xact_lock(918202, 1) then return; end if;

  update public.music_jobs j
     set status = 'failed', error = 'El permiso de Apple Music ya no está activo.', finished_at = now()
   where j.status = 'pending' and not homelab_private.has_permission(j.user_id, 'apple_music', 'download');

  if exists (select 1 from public.music_jobs where status = 'running') then return; end if;

  return query update public.music_jobs j set status = 'running', started_at = now()
   where j.id = (
     select next_job.id from public.music_jobs next_job
     where next_job.status = 'pending'
       and homelab_private.has_permission(next_job.user_id, 'apple_music', 'download')
     order by next_job.created_at, next_job.id
     limit 1 for update skip locked
   ) returning j.*;
end;
$$;
revoke all on function public.claim_music_job() from public, anon, authenticated;
grant execute on function public.claim_music_job() to service_role;

-- Repeat the permission check immediately before starting the downloader.
create or replace function public.can_run_music_job(p_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.music_jobs j where j.id = p_id and j.status = 'running' and j.authorized
      and homelab_private.has_permission(j.user_id, 'apple_music', 'download')
  );
$$;
revoke all on function public.can_run_music_job(uuid) from public, anon, authenticated;
grant execute on function public.can_run_music_job(uuid) to service_role;

commit;
