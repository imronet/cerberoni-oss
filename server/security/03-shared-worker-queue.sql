begin;
set local search_path = '';

alter table homelab_private.telegram_deliveries
  add column if not exists cleaning boolean not null default false;

-- Serialize claims until the winner commits its running state.
create or replace function homelab_private.try_start_workspace_job()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not pg_try_advisory_xact_lock(918202, 2) then return false; end if;
  return not (
    exists (select 1 from public.jobs where status = 'running')
    or exists (select 1 from public.music_jobs where status = 'running')
    or exists (select 1 from homelab_private.telegram_deliveries where status = 'sending' or cleaning)
  );
end;
$$;
revoke all on function homelab_private.try_start_workspace_job() from public, anon, authenticated;
grant execute on function homelab_private.try_start_workspace_job() to service_role;

-- Preserve the installed Media claim, including its result type and ordering.
do $migration$
declare
  return_type text;
  returns_rows boolean;
begin
  if to_regprocedure('homelab_private.claim_next_job()') is null then
    alter function public.claim_next_job() set schema homelab_private;
  end if;
  select pg_get_function_result(oid), proretset into strict return_type, returns_rows
  from pg_proc where oid = 'homelab_private.claim_next_job()'::regprocedure;
  execute format($definition$
    create or replace function public.claim_next_job()
    returns %s language plpgsql security invoker as $function$
    begin
      if not homelab_private.try_start_workspace_job() then %s end if;
      %s
    end;
    $function$
  $definition$, return_type,
    case when returns_rows then 'return;' else 'return null;' end,
    case when returns_rows then 'return query select * from homelab_private.claim_next_job();'
      else 'return homelab_private.claim_next_job();' end);
end;
$migration$;
revoke all on function public.claim_next_job(), homelab_private.claim_next_job() from public, anon, authenticated;
grant execute on function public.claim_next_job(), homelab_private.claim_next_job() to service_role;

create or replace function public.claim_music_job()
returns setof public.music_jobs language plpgsql security definer set search_path = '' as $$
begin
  if not homelab_private.try_start_workspace_job() then return; end if;

  update public.music_jobs j
     set status = 'failed', error = 'El permiso de Apple Music ya no está activo.', finished_at = now()
   where j.status = 'pending' and not homelab_private.has_permission(j.user_id, 'apple_music', 'download');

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

create or replace function public.worker_claim_telegram_delivery()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  delivery homelab_private.telegram_deliveries%rowtype;
begin
  if not homelab_private.try_start_workspace_job() then return null; end if;
  perform pg_advisory_xact_lock(724031, 1);
  select * into delivery from homelab_private.telegram_deliveries
    where status in ('pending', 'sent') and available_at <= now()
    order by available_at, job_id limit 1 for update skip locked;
  if not found then return null; end if;
  update homelab_private.telegram_deliveries
    set status = case when delivery.status = 'pending' then 'sending' else 'sent' end,
        cleaning = delivery.status = 'sent', available_at = now() + interval '30 seconds'
    where job_id = delivery.job_id returning * into delivery;
  perform homelab_private.publish_telegram_delivery(delivery.job_id);
  return jsonb_build_object('id', delivery.job_id, 'status', delivery.status,
    'sent', delivery.files_sent, 'total', delivery.total_files);
end;
$$;

create or replace function public.worker_telegram_progress(
  p_job_id uuid, p_status text, p_sent integer, p_total integer, p_error text default null
)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if p_sent is null or p_total is null or p_sent < 0 or p_total < p_sent or p_total > 2000
    or (p_status in ('sent', 'delivered') and (p_total = 0 or p_sent <> p_total))
    or (p_error is not null and p_error not in ('destination', 'file', 'too_large', 'telegram')) then
    raise exception 'Progreso de Telegram inválido' using errcode = '22023';
  end if;
  update homelab_private.telegram_deliveries set status = p_status, files_sent = p_sent,
    total_files = p_total, error_code = p_error, cleaning = p_status = 'sent'
  where job_id = p_job_id and p_sent >= files_sent and (total_files = 0 or p_total = total_files) and (
    (status = 'sending' and p_status in ('sending', 'sent', 'failed')) or (status = 'sent' and p_status = 'delivered')
  );
  if not found then return false; end if;
  perform homelab_private.publish_telegram_delivery(p_job_id);
  return true;
end;
$$;

-- Keep the slot through cleanup and release it while a retry is waiting.
create or replace function public.worker_defer_telegram_cleanup(p_job_id uuid)
returns void language sql security definer set search_path = '' as $$
  update homelab_private.telegram_deliveries set cleaning = false, available_at = now() + interval '30 seconds'
  where job_id = p_job_id and status = 'sent' and cleaning;
$$;
revoke all on function public.worker_defer_telegram_cleanup(uuid) from public, anon, authenticated;
grant execute on function public.worker_defer_telegram_cleanup(uuid) to service_role;

create or replace function public.worker_recover_telegram()
returns void language plpgsql security definer set search_path = '' as $$
declare
  job uuid;
begin
  perform pg_advisory_xact_lock(724031, 1);
  update homelab_private.telegram_deliveries set cleaning = false, available_at = now()
    where status = 'sent' and cleaning;
  for job in update homelab_private.telegram_deliveries set status = 'pending', available_at = now()
    where status = 'sending' returning job_id loop
    perform homelab_private.publish_telegram_delivery(job);
  end loop;
end;
$$;

commit;
