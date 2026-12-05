begin;

alter table homelab_private.submission_quota add column if not exists music_batch_id uuid;

create or replace function homelab_private.music_submit_after(p_user_id uuid, p_count integer)
returns timestamptz language sql stable set search_path = '' as $$
  select greatest(
    (select max(submitted_at) + interval '1 minute'
     from homelab_private.submission_quota
     where user_id = p_user_id and bucket = 'music' and submitted_at > now() - interval '1 minute'
     group by music_batch_id, case when music_batch_id is null then ctid else null end
     order by max(submitted_at) desc offset 1 limit 1),
    (select submitted_at + interval '1 day' from homelab_private.submission_quota
     where user_id = p_user_id and bucket = 'music' and submitted_at > now() - interval '1 day'
     order by submitted_at desc offset (10 - p_count) limit 1)
  );
$$;

-- A bulk insert reserves one submission and charges one daily slot per track.
create or replace function homelab_private.guard_music_submission_batch()
returns trigger language plpgsql security definer set search_path = '' as $$
declare account uuid;
declare batch_size integer;
declare ready_at timestamptz;
declare batch_id uuid := gen_random_uuid();
begin
  select count(*) into batch_size from new_music_jobs;
  if batch_size = 0 then return null; end if;
  select user_id into account from new_music_jobs limit 1;
  if batch_size > 5 or exists (select 1 from new_music_jobs where user_id is distinct from account) then
    raise sqlstate '22023';
  end if;
  perform pg_advisory_xact_lock(193418, 2);
  ready_at := homelab_private.music_submit_after(account, batch_size);
  if ready_at is not null then
    raise sqlstate 'PT429' using message = 'Límite de solicitudes', detail = ready_at::text;
  end if;
  if (select count(*) from public.music_jobs where status in ('pending', 'running')) > 10
    or (select count(*) from public.music_jobs where user_id = account and status in ('pending', 'running')) >
      (case when batch_size = 1 then 2 else 5 end) then
    raise sqlstate 'PT429' using message = 'Cola de Música llena';
  end if;
  if exists (
    select 1 from new_music_jobs n join public.music_jobs j
      on j.id <> n.id and j.user_id = n.user_id and j.url = n.url
      and j.formats @> n.formats and j.formats <@ n.formats
    where j.status in ('pending', 'running')
  ) then
    raise sqlstate 'PT409' using message = 'Solicitud de música duplicada';
  end if;
  delete from homelab_private.submission_quota where user_id = account and bucket = 'music'
    and submitted_at <= now() - interval '1 day';
  insert into homelab_private.submission_quota(user_id, bucket, music_batch_id)
  select account, 'music', batch_id from new_music_jobs;
  return null;
end;
$$;

drop trigger if exists guard_music_submission on public.music_jobs;
create trigger guard_music_submission after insert on public.music_jobs
  referencing new table as new_music_jobs for each statement
  execute function homelab_private.guard_music_submission_batch();

create or replace function public.music_submission_status()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
begin
  return jsonb_build_object('now', now(), 'ready', (
    select jsonb_agg(homelab_private.music_submit_after(account, n) order by n) from generate_series(1, 5) n
  ), 'active', (select count(*) from public.music_jobs where user_id = account and status in ('pending', 'running')),
  'totalActive', (select count(*) from public.music_jobs where status in ('pending', 'running')));
end;
$$;

create or replace function public.muse_discovery_status(p_daily_limit integer)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare account uuid := homelab_private.muse_account();
declare quick_at timestamptz;
begin
  if p_daily_limit is null or p_daily_limit not between 1 and 20 then raise sqlstate '22023'; end if;
  select greatest(
    (select started_at + interval '1 minute' from homelab_private.muse_discovery_runs
      where started_at > now() - interval '1 minute' order by started_at desc offset 2 limit 1),
    (select started_at + interval '45 seconds' from homelab_private.muse_discovery_runs
      where user_id = account and finished_at is null and started_at > now() - interval '45 seconds' order by started_at desc limit 1),
    (select started_at + interval '1 day' from homelab_private.muse_discovery_runs
      where user_id = account and started_at > now() - interval '1 day' order by started_at desc offset 39 limit 1)
  ) into quick_at;
  return jsonb_build_object('now', now(), 'quick', quick_at, 'curated', greatest(quick_at,
    (select started_at + interval '1 minute' from homelab_private.muse_discovery_runs
      where curated and started_at > now() - interval '1 minute' order by started_at desc limit 1),
    (select started_at + interval '1 day' from homelab_private.muse_discovery_runs
      where curated and started_at > now() - interval '1 day' order by started_at desc offset (p_daily_limit - 1) limit 1)
  ));
end;
$$;

revoke all on function homelab_private.music_submit_after(uuid, integer), homelab_private.guard_music_submission_batch(),
  public.music_submission_status(), public.muse_discovery_status(integer) from public, anon, authenticated;
grant execute on function public.music_submission_status(), public.muse_discovery_status(integer) to authenticated;

commit;
