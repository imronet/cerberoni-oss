begin;

create or replace function homelab_private.require_admin()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not homelab_private.google_session() or not exists (
    select 1 from homelab_private.accounts
    where email = homelab_private.account_email(auth.uid()) and enabled and is_admin
  ) then
    raise exception 'Administración no autorizada' using errcode = '42501';
  end if;
end;
$$;
revoke all on function homelab_private.require_admin() from public, anon, authenticated;

create or replace function public.admin_list_access()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform homelab_private.require_admin();
  return jsonb_build_object(
    'accounts', coalesce((
      select jsonb_agg(jsonb_build_object('email', a.email, 'enabled', a.enabled, 'is_admin', a.is_admin,
        'permissions', coalesce((select jsonb_agg(p.app || '/' || p.operation order by p.app, p.operation)
          from homelab_private.permissions p where p.email = a.email), '[]'::jsonb)) order by a.is_admin desc, a.email)
      from homelab_private.accounts a
    ), '[]'::jsonb),
    'operations', coalesce((select jsonb_agg(app || '/' || operation order by app, operation)
      from homelab_private.operations), '[]'::jsonb)
  );
end;
$$;

-- Only guest accounts can be edited through the app.
create or replace function public.admin_save_guest(p_email text, p_enabled boolean, p_permissions text[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  target_email text := lower(trim(p_email));
  protected_account boolean;
begin
  perform homelab_private.require_admin();
  if target_email is null or char_length(target_email) > 254 or target_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    or p_enabled is null or p_permissions is null or cardinality(p_permissions) > 100 then
    raise exception 'Cuenta o permisos inválidos' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p_permissions) value where value is null or not exists (
    select 1 from homelab_private.operations o where o.app || '/' || o.operation = value
  )) then raise exception 'Permiso desconocido' using errcode = '22023'; end if;

  insert into homelab_private.accounts (email, enabled, is_admin)
    values (target_email, p_enabled, false) on conflict (email) do nothing;
  select is_admin into protected_account from homelab_private.accounts where email = target_email for update;
  if protected_account then raise exception 'La cuenta administradora está protegida' using errcode = '42501'; end if;
  update homelab_private.accounts set enabled = p_enabled where email = target_email;
  delete from homelab_private.permissions where email = target_email;
  insert into homelab_private.permissions (email, app, operation)
    select target_email, o.app, o.operation from homelab_private.operations o
    where o.app || '/' || o.operation = any(p_permissions);
end;
$$;

create index if not exists jobs_cleanup_finished on public.jobs (finished_at) where status in ('done', 'failed');
create index if not exists music_cleanup_finished on public.music_jobs (finished_at) where status in ('done', 'failed');
create index if not exists chat_turns_media_job on public.chat_turns (job_id) where job_id is not null;
create index if not exists chat_turns_music_job on public.chat_turns (music_job_id) where music_job_id is not null;

-- Preview or delete old terminal jobs while preserving references from chat.
create or replace function public.admin_clean_history(p_days integer, p_confirm boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  cutoff timestamptz := now() - make_interval(days => p_days);
  media_count bigint;
  music_count bigint;
begin
  perform homelab_private.require_admin();
  if p_days is null or p_days not in (30, 90, 180, 365) or p_confirm is null then
    raise exception 'Antigüedad inválida' using errcode = '22023';
  end if;

  if not p_confirm then
    select count(*) into media_count from public.jobs j
      where j.status in ('done', 'failed') and j.finished_at < cutoff
      and not exists (select 1 from public.chat_turns t where t.job_id = j.id);
    select count(*) into music_count from public.music_jobs j
      where j.status in ('done', 'failed') and j.finished_at < cutoff
      and not exists (select 1 from public.chat_turns t where t.music_job_id = j.id);
  else
    delete from public.jobs where id in (
      select j.id from public.jobs j where j.status in ('done', 'failed') and j.finished_at < cutoff
      and not exists (select 1 from public.chat_turns t where t.job_id = j.id)
      order by j.finished_at, j.id limit 500 for update skip locked
    );
    get diagnostics media_count = row_count;
    delete from public.music_jobs where id in (
      select j.id from public.music_jobs j where j.status in ('done', 'failed') and j.finished_at < cutoff
      and not exists (select 1 from public.chat_turns t where t.music_job_id = j.id)
      order by j.finished_at, j.id limit 500 for update skip locked
    );
    get diagnostics music_count = row_count;
  end if;
  return jsonb_build_object('media', media_count, 'music', music_count);
end;
$$;

revoke all on function public.admin_list_access(), public.admin_save_guest(text, boolean, text[]), public.admin_clean_history(integer, boolean) from public, anon, authenticated;
grant execute on function public.admin_list_access(), public.admin_save_guest(text, boolean, text[]), public.admin_clean_history(integer, boolean) to authenticated;

commit;
