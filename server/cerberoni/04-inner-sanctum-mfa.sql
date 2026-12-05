begin;
set local search_path = '';

-- Enforce Step-up MFA (AAL2) for The Inner Sanctum (The Throne and future private modules).
-- Apply after server/cerberoni/01-administration.sql, 02-admin-guests-history.sql, and 03-oracle-monitor.sql.

create or replace function homelab_private.mfa_aal2()
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(auth.jwt()->>'aal', '') = 'aal2'
    and auth.uid() is not null
    and exists (
      select 1 from auth.mfa_factors f
      where f.user_id = auth.uid() and f.status = 'verified'
    );
$$;

create or replace function homelab_private.require_inner_sanctum()
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  perform homelab_private.require_admin();
  if not homelab_private.mfa_aal2() then
    raise exception 'Verificación en dos pasos requerida' using errcode = 'PT428';
  end if;
end;
$$;

create or replace function public.admin_list_access()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform homelab_private.require_inner_sanctum();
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

create or replace function public.admin_save_guest(p_email text, p_enabled boolean, p_permissions text[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  target_email text := lower(trim(p_email));
  protected_account boolean;
begin
  perform homelab_private.require_inner_sanctum();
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

create or replace function public.admin_delete_guest(p_email text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  target_email text := lower(trim(p_email));
  protected_account boolean;
begin
  perform homelab_private.require_inner_sanctum();
  if target_email is null or char_length(target_email) > 254
    or target_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' then
    raise exception 'Cuenta inválida' using errcode = '22023';
  end if;

  select a.is_admin into protected_account from homelab_private.accounts a
    where a.email = target_email for update;
  if not found then return false; end if;
  if protected_account then raise exception 'La cuenta administradora está protegida' using errcode = '42501'; end if;
  delete from homelab_private.accounts where email = target_email;
  return true;
end;
$$;

create or replace function public.admin_clean_history(p_days integer, p_confirm boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  cutoff timestamptz := now() - make_interval(days => p_days);
  media_count bigint;
  music_count bigint;
begin
  perform homelab_private.require_inner_sanctum();
  if p_days is null or p_days not in (0, 1, 7, 30, 90, 180, 365) or p_confirm is null then
    raise exception 'Antigüedad inválida' using errcode = '22023';
  end if;

  if not p_confirm then
    select count(*) into media_count from public.jobs j
      where j.status in ('done', 'failed') and j.finished_at < cutoff
      and not exists (select 1 from public.chat_turns t where t.job_id = j.id);
    select count(*) into music_count from public.music_jobs j
      where j.status in ('done', 'failed') and j.finished_at < cutoff
      and homelab_private.music_history_removable(j.result)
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
      and homelab_private.music_history_removable(j.result)
      and not exists (select 1 from public.chat_turns t where t.music_job_id = j.id)
      order by j.finished_at, j.id limit 500 for update skip locked
    );
    get diagnostics music_count = row_count;
  end if;
  return jsonb_build_object('media', media_count, 'music', music_count);
end;
$$;

create or replace function public.admin_oracle_budget(p_usd numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform homelab_private.require_inner_sanctum();
  if p_usd is not null and not (p_usd between 0 and 1000000) then raise sqlstate '22023'; end if;
  update homelab_private.oracle_monitor_settings set monthly_budget = p_usd where singleton;
end;
$$;

create or replace function public.admin_oracle_usage()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare report jsonb;
begin
  perform homelab_private.require_inner_sanctum();
  with grouped as (
    select case when u.operation = 'chat' then 'The Gate' else 'The Muse' end as module,
      u.operation, u.model, a.email,
      count(*) as requests, count(*) filter (where u.status not between 200 and 299) as errors,
      count(*) filter (where u.status = 429) as limited,
      count(*) filter (where u.input_tokens is null) as unreported,
      coalesce(sum(u.input_tokens), 0) as input, coalesce(sum(u.output_tokens), 0) as output,
      coalesce(sum(u.thinking_tokens), 0) as thinking, coalesce(sum(u.searches), 0) as searches,
      coalesce(sum(u.estimated_usd), 0) as cost, count(*) filter (where not u.free_tier and u.estimated_usd is null) as unrated
    from homelab_private.oracle_usage u left join auth.users a on a.id = u.user_id
    where u.recorded_at >= (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')
    group by 1, u.operation, u.model, a.email
  )
  select jsonb_build_object('configured', s.writer_digest is not null, 'budget', s.monthly_budget,
    'rows', coalesce((select jsonb_agg(to_jsonb(g) order by g.module, g.model, g.operation, g.email) from grouped g), '[]'::jsonb))
  into report from homelab_private.oracle_monitor_settings s where s.singleton;
  return report;
end;
$$;

revoke all on function homelab_private.mfa_aal2(), homelab_private.require_inner_sanctum()
  from public, anon, authenticated, service_role;

revoke all on function
  public.admin_list_access(),
  public.admin_save_guest(text, boolean, text[]),
  public.admin_delete_guest(text),
  public.admin_clean_history(integer, boolean),
  public.admin_oracle_budget(numeric),
  public.admin_oracle_usage()
  from public, anon, authenticated, service_role;

grant execute on function
  public.admin_list_access(),
  public.admin_save_guest(text, boolean, text[]),
  public.admin_delete_guest(text),
  public.admin_clean_history(integer, boolean),
  public.admin_oracle_budget(numeric),
  public.admin_oracle_usage()
  to authenticated;

commit;
