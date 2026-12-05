-- Run once in the existing project's Supabase SQL Editor.
-- This only extends the allowed job types. Existing rows, defaults, policies,
-- worker claiming, and Realtime remain unchanged.
begin;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.jobs'::regclass and conname = 'jobs_type_check'
  ) then
    raise exception 'Expected jobs_type_check was not found. No changes were applied.';
  end if;
end $$;

alter table public.jobs drop constraint jobs_type_check;
alter table public.jobs add constraint jobs_type_check check (
  type in ('search_media', 'request_media', 'disk_status',
           'library_list', 'library_preview', 'library_delete')
);

commit;

-- Copy the UUID of your own existing user for the installer prompt.
select id as admin_user_id, email from auth.users order by created_at;
