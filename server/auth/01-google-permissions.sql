-- Apply in the existing project's Supabase SQL Editor, as postgres.
-- Keep the worker stopped until its matching update is installed.
begin;

-- Set the verified Google email on a fresh install. Leave it blank if an admin already exists.
select set_config('cerberoni.admin_google_email', '', true);

create schema if not exists homelab_private;
revoke all on schema homelab_private from public, anon, authenticated;
grant usage on schema homelab_private to authenticated, supabase_auth_admin;

create table if not exists homelab_private.accounts (
  email text primary key check (email = lower(trim(email)) and position('@' in email) > 1),
  enabled boolean not null default true,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);
create table if not exists homelab_private.operations (
  app text not null,
  operation text not null,
  primary key (app, operation)
);
create table if not exists homelab_private.permissions (
  email text not null references homelab_private.accounts(email) on delete cascade,
  app text not null,
  operation text not null,
  primary key (email, app, operation),
  foreign key (app, operation) references homelab_private.operations(app, operation)
);
alter table homelab_private.accounts enable row level security;
alter table homelab_private.operations enable row level security;
alter table homelab_private.permissions enable row level security;
revoke all on all tables in schema homelab_private from public, anon, authenticated;
grant select on homelab_private.accounts to supabase_auth_admin;
drop policy if exists auth_hook_accounts on homelab_private.accounts;
create policy auth_hook_accounts on homelab_private.accounts
  for select to supabase_auth_admin using (true);

insert into homelab_private.operations (app, operation) values
  ('seerr', 'search'), ('seerr', 'request'), ('server', 'read'),
  ('radarr', 'read'), ('radarr', 'delete'),
  ('sonarr', 'read'), ('sonarr', 'delete'),
  ('qbittorrent', 'read'), ('qbittorrent', 'delete')
on conflict do nothing;
insert into homelab_private.accounts (email, is_admin)
select lower(trim(current_setting('cerberoni.admin_google_email'))), true
where trim(current_setting('cerberoni.admin_google_email')) ~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$'
on conflict do nothing;

do $$
begin
  if not exists (select 1 from homelab_private.accounts where enabled and is_admin) then
    raise exception 'Indica el correo de Google del administrador al inicio del SQL.';
  end if;
end;
$$;
grant usage on schema homelab_private to authenticated, service_role, supabase_auth_admin;

create table if not exists homelab_private.accounts (
  email text primary key check (email = lower(trim(email)) and position('@' in email) > 1),
  enabled boolean not null default true,
  is_admin boolean not null default false,
  created_at timestamptz not null default now()
);
create table if not exists homelab_private.operations (
  app text not null,
  operation text not null,
  primary key (app, operation)
);
create table if not exists homelab_private.permissions (
  email text not null references homelab_private.accounts(email) on delete cascade,
  app text not null,
  operation text not null,
  primary key (email, app, operation),
  foreign key (app, operation) references homelab_private.operations(app, operation)
);
alter table homelab_private.accounts enable row level security;
alter table homelab_private.operations enable row level security;
alter table homelab_private.permissions enable row level security;
revoke all on all tables in schema homelab_private from public, anon, authenticated, service_role;

insert into homelab_private.operations(app, operation) values
  ('seerr', 'search'), ('seerr', 'request'),
  ('radarr', 'read'), ('radarr', 'delete'),
  ('sonarr', 'read'), ('sonarr', 'delete'),
  ('qbittorrent', 'read'), ('qbittorrent', 'delete'),
  ('server', 'read')
on conflict do nothing;

-- Identity data comes from the Google identity, never editable user_metadata.
create or replace function homelab_private.account_email(p_user_id uuid)
returns text language sql stable security definer set search_path = '' as $$
  select a.email
  from homelab_private.accounts a
  join auth.identities i on lower(i.identity_data->>'email') = a.email
  join auth.users u on u.id = i.user_id
  where i.user_id = p_user_id and i.provider = 'google'
    and i.identity_data->>'email_verified' = 'true'
    and u.email_confirmed_at is not null
    and a.enabled
  limit 1;
$$;

create or replace function homelab_private.has_permission(p_user_id uuid, p_app text, p_operation text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from homelab_private.accounts a
    join homelab_private.operations o on o.app = p_app and o.operation = p_operation
    where a.email = homelab_private.account_email(p_user_id) and a.enabled
      and (a.is_admin or exists (
        select 1 from homelab_private.permissions p
        where p.email = a.email and p.app = o.app and p.operation = o.operation
      ))
  );
$$;

create or replace function homelab_private.google_session()
returns boolean language sql stable set search_path = '' as $$
  select coalesce(auth.jwt()->'amr' @> '[{"method":"oauth"}]'::jsonb, false);
$$;

-- The browser declares a target; the worker also validates the signed target.
create or replace function homelab_private.job_operation(p_type text, p_payload jsonb)
returns text[] language sql immutable set search_path = '' as $$
  select case
    when jsonb_typeof(p_payload) <> 'object' then null
    when p_type = 'search_media' then array['seerr', 'search']
    when p_type = 'request_media' then array['seerr', 'request']
    when p_type = 'disk_status' then array['server', 'read']
    when p_type in ('library_list', 'library_preview', 'library_delete')
      and p_payload->>'media_type' in ('movie', 'tv', 'download') then array[
        case p_payload->>'media_type' when 'movie' then 'radarr' when 'tv' then 'sonarr' else 'qbittorrent' end,
        case when p_type = 'library_list' then 'read' else 'delete' end
      ]
    else null
  end;
$$;

create or replace function homelab_private.can_submit(p_user_id uuid, p_type text, p_payload jsonb)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(
    homelab_private.has_permission(p_user_id, op[1], op[2])
    and (p_type not in ('library_preview', 'library_delete')
      or homelab_private.has_permission(p_user_id, op[1], 'read')), false)
  from (select homelab_private.job_operation(p_type, p_payload) as op) s;
$$;

create or replace function public.my_access()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'allowed', homelab_private.google_session() and a.email is not null,
    'email', a.email,
    'is_admin', coalesce(a.is_admin, false) and homelab_private.google_session(),
    'permissions', coalesce((
      select jsonb_agg(jsonb_build_object('app', o.app, 'operation', o.operation) order by o.app, o.operation)
      from homelab_private.operations o
      where homelab_private.google_session()
        and homelab_private.has_permission(auth.uid(), o.app, o.operation)
    ), '[]'::jsonb)
  ) from (select 1) s left join homelab_private.accounts a
    on a.email = homelab_private.account_email(auth.uid());
$$;

create or replace function public.worker_authorize_job(p_job_id uuid, p_app text, p_operation text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.jobs j
    where j.id = p_job_id and j.status = 'running'
      and homelab_private.job_operation(j.type, j.payload) = array[p_app, p_operation]
      and homelab_private.can_submit(j.user_id, j.type, j.payload)
  );
$$;

-- Signup restriction. Configure this function as Before User Created in Auth Hooks.
create or replace function public.before_homelab_user_created(event jsonb)
returns jsonb language plpgsql set search_path = '' as $$
begin
  if coalesce(event->'user'->'app_metadata'->>'provider', '') <> 'google'
     or not exists (
       select 1 from homelab_private.accounts a
       where a.email = lower(trim(event->'user'->>'email')) and a.enabled
     ) then
    return jsonb_build_object('error', jsonb_build_object(
      'http_code', 403, 'message', 'Esta cuenta no tiene acceso al homelab.'));
  end if;
  return '{}'::jsonb;
end;
$$;
grant select on homelab_private.accounts to supabase_auth_admin;
drop policy if exists accounts_auth_hook on homelab_private.accounts;
create policy accounts_auth_hook on homelab_private.accounts for select
  to supabase_auth_admin using (true);
grant usage on schema public to supabase_auth_admin;

-- Restrictive policies remain effective even alongside older permissive policies.
alter table public.jobs enable row level security;
drop policy if exists jobs_owner_select on public.jobs;
create policy jobs_owner_select on public.jobs for select to authenticated using (user_id = auth.uid());
drop policy if exists jobs_owner_insert on public.jobs;
create policy jobs_owner_insert on public.jobs for insert to authenticated with check (user_id = auth.uid());
drop policy if exists jobs_access_select on public.jobs;
create policy jobs_access_select on public.jobs as restrictive for select to authenticated using (
  user_id = auth.uid() and homelab_private.google_session()
  and homelab_private.account_email(auth.uid()) is not null
  and (homelab_private.can_submit(auth.uid(), type, payload) or exists (
    select 1 from jsonb_to_record(public.my_access()) as a(is_admin boolean) where a.is_admin
  ))
);
drop policy if exists jobs_access_insert on public.jobs;
create policy jobs_access_insert on public.jobs as restrictive for insert to authenticated with check (
  user_id = auth.uid() and homelab_private.google_session()
  and status = 'pending' and result is null and error is null
  and started_at is null and finished_at is null
  and homelab_private.can_submit(auth.uid(), type, payload)
);

-- Only these submission columns may be supplied. Results and state are worker-owned.
revoke all on public.jobs from public, anon, authenticated;
do $$ declare c record; begin
  for c in select attname from pg_attribute
    where attrelid = 'public.jobs'::regclass and attnum > 0 and not attisdropped
  loop
    execute format('revoke all (%I) on public.jobs from public, anon, authenticated', c.attname);
  end loop;
end $$;
grant select on public.jobs to authenticated;
grant insert (user_id, type, payload) on public.jobs to authenticated;

revoke all on all functions in schema homelab_private from public, anon, authenticated, service_role;
grant execute on function homelab_private.account_email(uuid),
  homelab_private.google_session(), homelab_private.can_submit(uuid, text, jsonb)
  to authenticated;
revoke all on function public.my_access() from public, anon;
grant execute on function public.my_access() to authenticated;
revoke all on function public.worker_authorize_job(uuid, text, text) from public, anon, authenticated;
grant execute on function public.worker_authorize_job(uuid, text, text) to service_role;
revoke all on function public.before_homelab_user_created(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.before_homelab_user_created(jsonb) to supabase_auth_admin;
revoke all on function public.claim_next_job() from public, anon, authenticated;
grant execute on function public.claim_next_job() to service_role;

commit;

select email, enabled, is_admin from homelab_private.accounts order by email;
