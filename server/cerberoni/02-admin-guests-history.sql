begin;

-- Remove the invitation and its permissions. The Google identity and job references stay intact.
create or replace function public.admin_delete_guest(p_email text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  target_email text := lower(trim(p_email));
  protected_account boolean;
begin
  perform homelab_private.require_admin();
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

-- A Music job can be done while its staged files still need delivery or cleanup.
create or replace function homelab_private.music_history_removable(p_result jsonb)
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(p_result #>> '{telegram_delivery,status}' = 'delivered', false)
    or (p_result->'delivery_ready' is distinct from 'true'::jsonb
      and p_result->'delivery_error' is distinct from 'true'::jsonb
      and not coalesce(p_result ? 'telegram_delivery', false));
$$;

create or replace function public.admin_clean_history(p_days integer, p_confirm boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  cutoff timestamptz := now() - make_interval(days => p_days);
  media_count bigint;
  music_count bigint;
begin
  perform homelab_private.require_admin();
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

revoke all on function homelab_private.music_history_removable(jsonb),
  public.admin_delete_guest(text), public.admin_clean_history(integer, boolean)
  from public, anon, authenticated, service_role;
grant execute on function public.admin_delete_guest(text), public.admin_clean_history(integer, boolean) to authenticated;

commit;
