begin;

create table if not exists homelab_private.telegram_bot (
  singleton boolean primary key default true check (singleton),
  bot_id bigint not null check (bot_id > 0),
  username text not null check (username ~ '^[A-Za-z][A-Za-z0-9_]{4,31}$')
);

create table if not exists homelab_private.telegram_links (
  user_id uuid primary key references auth.users(id) on delete cascade,
  bot_id bigint not null check (bot_id > 0),
  chat_id bigint not null check (chat_id > 0),
  unique (bot_id, chat_id)
);

create table if not exists homelab_private.telegram_link_codes (
  user_id uuid primary key references auth.users(id) on delete cascade,
  bot_id bigint not null,
  digest bytea not null unique,
  expires_at timestamptz not null
);

create table if not exists homelab_private.telegram_deliveries (
  job_id uuid primary key references public.music_jobs(id) on delete cascade,
  bot_id bigint not null,
  chat_id bigint not null,
  status text not null default 'pending' check (status in ('pending', 'sending', 'failed', 'sent', 'delivered')),
  files_sent integer not null default 0 check (files_sent >= 0),
  total_files integer not null default 0 check (total_files >= files_sent),
  error_code text,
  available_at timestamptz not null default now()
);
create index if not exists telegram_deliveries_ready
  on homelab_private.telegram_deliveries (available_at, job_id) where status in ('pending', 'sent');

alter table homelab_private.telegram_bot enable row level security;
alter table homelab_private.telegram_links enable row level security;
alter table homelab_private.telegram_link_codes enable row level security;
alter table homelab_private.telegram_deliveries enable row level security;
revoke all on homelab_private.telegram_bot, homelab_private.telegram_links,
  homelab_private.telegram_link_codes, homelab_private.telegram_deliveries
  from public, anon, authenticated, service_role;

create or replace function public.telegram_settings()
returns jsonb language sql stable security definer set search_path = '' as $$
  select case when homelab_private.current_user_can_download_music() then
    jsonb_build_object('username', b.username, 'linked', exists (
      select 1 from homelab_private.telegram_links l where l.user_id = auth.uid() and l.bot_id = b.bot_id
    )) else null end
  from homelab_private.telegram_bot b;
$$;

-- Return the code to the user once and store only its digest.
create or replace function public.start_telegram_link()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  bot homelab_private.telegram_bot%rowtype;
  code text := replace(gen_random_uuid()::text, '-', '');
begin
  if not homelab_private.current_user_can_download_music() then
    raise exception 'Telegram no autorizado' using errcode = '42501';
  end if;
  select * into bot from homelab_private.telegram_bot;
  if not found then raise exception 'Telegram no configurado' using errcode = 'PT503'; end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 724031));
  delete from homelab_private.telegram_link_codes where expires_at <= now();
  insert into homelab_private.telegram_link_codes (user_id, bot_id, digest, expires_at)
  values (auth.uid(), bot.bot_id, sha256(convert_to(code, 'UTF8')), now() + interval '10 minutes')
  on conflict (user_id) do update set bot_id = excluded.bot_id, digest = excluded.digest, expires_at = excluded.expires_at;
  return jsonb_build_object('username', bot.username, 'code', code);
end;
$$;

create or replace function public.unlink_telegram()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not homelab_private.google_session() or auth.uid() is null then
    raise exception 'Telegram no autorizado' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 724031));
  delete from homelab_private.telegram_link_codes where user_id = auth.uid();
  delete from homelab_private.telegram_links where user_id = auth.uid();
end;
$$;

create or replace function public.worker_register_telegram(p_bot_id bigint, p_username text)
returns void language sql security definer set search_path = '' as $$
  insert into homelab_private.telegram_bot (bot_id, username) values (p_bot_id, p_username)
  on conflict (singleton) do update set bot_id = excluded.bot_id, username = excluded.username;
$$;

-- A code binds one Google account to one private chat on this bot.
create or replace function public.worker_link_telegram(p_bot_id bigint, p_chat_id bigint, p_code text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  account uuid;
  code_digest bytea;
begin
  if p_code is null or p_code !~ '^[a-f0-9]{32}$' or p_chat_id is null or p_chat_id <= 0
    or not exists (select 1 from homelab_private.telegram_bot where bot_id = p_bot_id) then return false; end if;
  code_digest := sha256(convert_to(p_code, 'UTF8'));
  select user_id into account from homelab_private.telegram_link_codes
    where digest = code_digest and bot_id = p_bot_id and expires_at > now();
  if not found then return false; end if;
  perform pg_advisory_xact_lock(hashtextextended(account::text, 724031));
  if not homelab_private.has_permission(account, 'apple_music', 'download') then return false; end if;
  delete from homelab_private.telegram_link_codes
    where user_id = account and digest = code_digest and bot_id = p_bot_id and expires_at > now();
  if not found then return false; end if;
  insert into homelab_private.telegram_links (user_id, bot_id, chat_id)
    values (account, p_bot_id, p_chat_id)
    on conflict (user_id) do update set bot_id = excluded.bot_id, chat_id = excluded.chat_id;
  return true;
exception when unique_violation then
  return false;
end;
$$;

-- The visible progress lives alongside the download result. Chat and Activity
-- already read that result with the current account's row policy.
create or replace function homelab_private.publish_telegram_delivery(p_job_id uuid)
returns void language sql set search_path = '' as $$
  update public.music_jobs j set result = jsonb_set(j.result, '{telegram_delivery}',
    jsonb_build_object('status', d.status, 'sent', d.files_sent, 'total', d.total_files, 'error', d.error_code))
  from homelab_private.telegram_deliveries d
  where d.job_id = p_job_id and j.id = d.job_id;
$$;

create or replace function public.request_telegram_delivery(p_job_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  link homelab_private.telegram_links%rowtype;
  previous homelab_private.telegram_deliveries%rowtype;
begin
  if not homelab_private.current_user_can_download_music() then
    raise exception 'Telegram no autorizado' using errcode = '42501';
  end if;
  perform pg_advisory_xact_lock(724031, 1);
  perform pg_advisory_xact_lock(hashtextextended(auth.uid()::text, 724031));
  perform 1 from public.music_jobs j where j.id = p_job_id and j.user_id = auth.uid()
    and j.status = 'done' and j.result->'delivery_ready' = 'true'::jsonb;
  if not found then raise exception 'Entrega no disponible' using errcode = 'PT404'; end if;
  select * into previous from homelab_private.telegram_deliveries where job_id = p_job_id for update;
  if found and previous.status <> 'failed' then return; end if;
  select l.* into link from homelab_private.telegram_links l
    join homelab_private.telegram_bot b on b.bot_id = l.bot_id where l.user_id = auth.uid();
  if not found then raise exception 'Vincula Telegram en Ajustes' using errcode = 'PT412'; end if;
  if previous.job_id is not null and (previous.bot_id <> link.bot_id or previous.chat_id <> link.chat_id) then
    raise exception 'La entrega está vinculada a otro chat' using errcode = 'PT409';
  end if;
  if (select count(*) from homelab_private.telegram_deliveries where status in ('pending', 'sending')) >= 20
    or (select count(*) from homelab_private.telegram_deliveries d join public.music_jobs j on j.id = d.job_id
        where d.status in ('pending', 'sending') and j.user_id = auth.uid()) >= 3 then
    raise exception 'Cola de Telegram llena' using errcode = 'PT429';
  end if;
  insert into homelab_private.telegram_deliveries (job_id, bot_id, chat_id)
    values (p_job_id, link.bot_id, link.chat_id)
    on conflict (job_id) do update set status = 'pending', error_code = null, available_at = now();
  perform homelab_private.publish_telegram_delivery(p_job_id);
end;
$$;

create or replace function public.worker_claim_telegram_delivery()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  delivery homelab_private.telegram_deliveries%rowtype;
begin
  perform pg_advisory_xact_lock(724031, 1);
  if exists (select 1 from homelab_private.telegram_deliveries where status = 'sending') then return null; end if;
  select * into delivery from homelab_private.telegram_deliveries
    where status in ('pending', 'sent') and available_at <= now()
    order by available_at, job_id limit 1 for update skip locked;
  if not found then return null; end if;
  update homelab_private.telegram_deliveries
    set status = case when delivery.status = 'pending' then 'sending' else 'sent' end,
        available_at = now() + interval '30 seconds'
    where job_id = delivery.job_id returning * into delivery;
  perform homelab_private.publish_telegram_delivery(delivery.job_id);
  return jsonb_build_object('id', delivery.job_id, 'status', delivery.status,
    'sent', delivery.files_sent, 'total', delivery.total_files);
end;
$$;

-- Refuse to redirect a partially sent album if its linked chat changed.
create or replace function public.worker_telegram_destination(p_job_id uuid, p_bot_id bigint)
returns bigint language sql stable security definer set search_path = '' as $$
  select d.chat_id from homelab_private.telegram_deliveries d
  join public.music_jobs j on j.id = d.job_id
  join homelab_private.telegram_links l on l.user_id = j.user_id and l.bot_id = d.bot_id and l.chat_id = d.chat_id
  join homelab_private.telegram_bot b on b.bot_id = d.bot_id
  where d.job_id = p_job_id and d.status = 'sending' and d.bot_id = p_bot_id
    and homelab_private.has_permission(j.user_id, 'apple_music', 'download');
$$;

-- Publish cleanup only after the worker has recorded all file acknowledgements.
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
    total_files = p_total, error_code = p_error
  where job_id = p_job_id and p_sent >= files_sent and (total_files = 0 or p_total = total_files) and (
    (status = 'sending' and p_status in ('sending', 'sent', 'failed')) or (status = 'sent' and p_status = 'delivered')
  );
  if not found then return false; end if;
  perform homelab_private.publish_telegram_delivery(p_job_id);
  return true;
end;
$$;

create or replace function public.worker_recover_telegram()
returns void language plpgsql security definer set search_path = '' as $$
declare
  job uuid;
begin
  perform pg_advisory_xact_lock(724031, 1);
  for job in update homelab_private.telegram_deliveries set status = 'pending', available_at = now()
    where status = 'sending' returning job_id loop
    perform homelab_private.publish_telegram_delivery(job);
  end loop;
end;
$$;

revoke all on function homelab_private.publish_telegram_delivery(uuid), public.telegram_settings(),
  public.start_telegram_link(), public.unlink_telegram(), public.request_telegram_delivery(uuid),
  public.worker_register_telegram(bigint, text), public.worker_link_telegram(bigint, bigint, text),
  public.worker_claim_telegram_delivery(), public.worker_telegram_destination(uuid, bigint),
  public.worker_telegram_progress(uuid, text, integer, integer, text), public.worker_recover_telegram()
  from public, anon, authenticated, service_role;
grant execute on function public.telegram_settings(), public.start_telegram_link(), public.unlink_telegram(),
  public.request_telegram_delivery(uuid) to authenticated;
grant execute on function public.worker_register_telegram(bigint, text), public.worker_link_telegram(bigint, bigint, text),
  public.worker_claim_telegram_delivery(), public.worker_telegram_destination(uuid, bigint),
  public.worker_telegram_progress(uuid, text, integer, integer, text), public.worker_recover_telegram() to service_role;

commit;
