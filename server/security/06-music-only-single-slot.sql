-- CERBERONI: Scope the shared single-slot lock exclusively to Music orders (The Forge).
-- Local Media/Disk/Library jobs (public.jobs) and Telegram deliveries (The Courier) run
-- in parallel without being blocked by an active Apple Music download/conversion.
-- Apply after server/security/03-shared-worker-queue.sql and 05-fix-claim-next-job-search-path.sql.

begin;
set local search_path = '';

-- 1. Music-only single global slot across all users (serializes local audio processing and FFmpeg jobs).
create or replace function homelab_private.try_start_music_job()
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if not pg_try_advisory_xact_lock(918202, 2) then return false; end if;
  return not exists (select 1 from public.music_jobs where status = 'running');
end;
$$;

-- Keep legacy helper name aligned with the Music-only slot for backwards compatibility.
create or replace function homelab_private.try_start_workspace_job()
returns boolean language sql security definer set search_path = '' as $$
  select homelab_private.try_start_music_job();
$$;

revoke all on function
  homelab_private.try_start_music_job(),
  homelab_private.try_start_workspace_job()
  from public, anon, authenticated;

grant execute on function
  homelab_private.try_start_music_job(),
  homelab_private.try_start_workspace_job()
  to service_role;

-- 2. Media / Disk / Library jobs (public.jobs) claim independently of Music and Telegram.
create or replace function public.claim_next_job()
returns setof public.jobs language plpgsql set search_path = '' as $$
begin
  return query select * from homelab_private.claim_next_job();
end;
$$;

revoke all on function
  public.claim_next_job(),
  homelab_private.claim_next_job()
  from public, anon, authenticated;

grant execute on function
  public.claim_next_job(),
  homelab_private.claim_next_job()
  to service_role;

-- 3. Music jobs (The Forge) preserve strict global single-slot serialization across all accounts.
create or replace function public.claim_music_job()
returns setof public.music_jobs language plpgsql security definer set search_path = '' as $$
begin
  if not homelab_private.try_start_music_job() then return; end if;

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

revoke all on function public.claim_music_job() from public, anon, authenticated;
grant execute on function public.claim_music_job() to service_role;

-- 4. Telegram deliveries (The Courier) serialize only among themselves, running in parallel with Media and Music.
create or replace function public.worker_claim_telegram_delivery()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  delivery homelab_private.telegram_deliveries%rowtype;
begin
  perform pg_advisory_xact_lock(724031, 1);
  if exists (select 1 from homelab_private.telegram_deliveries where status = 'sending' or cleaning) then
    return null;
  end if;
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

revoke all on function public.worker_claim_telegram_delivery() from public, anon, authenticated;
grant execute on function public.worker_claim_telegram_delivery() to service_role;

commit;
