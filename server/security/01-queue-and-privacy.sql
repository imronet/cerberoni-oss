begin;

create table if not exists homelab_private.submission_quota (
  user_id uuid not null,
  bucket text not null,
  submitted_at timestamptz not null default now()
);
create index if not exists submission_quota_by_user
  on homelab_private.submission_quota (user_id, bucket, submitted_at);
alter table homelab_private.submission_quota enable row level security;
revoke all on homelab_private.submission_quota from public, anon, authenticated, service_role;

create table if not exists homelab_private.used_delete_reviews (
  user_id uuid not null,
  ticket_digest bytea not null,
  used_at timestamptz not null default now(),
  primary key (user_id, ticket_digest)
);
create index if not exists used_delete_reviews_by_age
  on homelab_private.used_delete_reviews (used_at);
alter table homelab_private.used_delete_reviews enable row level security;
revoke all on homelab_private.used_delete_reviews from public, anon, authenticated, service_role;

create index if not exists jobs_active_submissions
  on public.jobs (user_id, type) where status in ('pending', 'running');
create index if not exists music_jobs_active_submissions
  on public.music_jobs (user_id) where status in ('pending', 'running');

-- Seed existing submissions only on the first run. Chat history can later be
-- erased without refunding the quota. The ledger contains no prompts or URLs.
do $$
begin
  if not exists (select 1 from pg_trigger where tgrelid = 'public.chat_turns'::regclass
    and tgname = 'guard_chat_submission' and not tgisinternal) then
    insert into homelab_private.submission_quota (user_id, bucket, submitted_at)
      select user_id, 'chat', created_at from public.chat_turns where created_at > now() - interval '1 day'
      union all
      select user_id, 'media', created_at from public.jobs where created_at > now() - interval '1 day'
      union all
      select user_id, 'music', created_at from public.music_jobs where created_at > now() - interval '1 day';
  end if;
end;
$$;

insert into homelab_private.used_delete_reviews (user_id, ticket_digest, used_at)
  select user_id, sha256(convert_to(payload->>'confirmation', 'UTF8')), created_at
  from public.jobs
  where type = 'library_delete' and created_at > now() - interval '1 day'
    and jsonb_typeof(payload->'confirmation') = 'string'
  on conflict do nothing;

-- Count recent accepted work independently of pending jobs and visible history.
create or replace function homelab_private.record_submission(
  p_user_id uuid, p_bucket text, p_minute_limit integer, p_day_limit integer
)
returns void language plpgsql set search_path = '' as $$
declare
  minute_count bigint;
  day_count bigint;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || '/' || p_bucket, 193418));
  select count(*) filter (where submitted_at > now() - interval '1 minute'), count(*)
    into minute_count, day_count
    from homelab_private.submission_quota
    where user_id = p_user_id and bucket = p_bucket and submitted_at > now() - interval '1 day';
  if minute_count >= p_minute_limit or day_count >= p_day_limit then
    raise exception 'Límite de solicitudes' using errcode = 'PT429';
  end if;
  delete from homelab_private.submission_quota
    where user_id = p_user_id and bucket = p_bucket and submitted_at <= now() - interval '1 day';
  insert into homelab_private.submission_quota (user_id, bucket) values (p_user_id, p_bucket);
end;
$$;

create or replace function homelab_private.validate_media_payload(p_type text, p_payload jsonb)
returns void language plpgsql set search_path = '' as $$
declare
  allowed_keys text[];
  valid boolean;
begin
  if jsonb_typeof(p_payload) is distinct from 'object' or octet_length(p_payload::text) > 12288 then
    raise exception 'Datos de Media inválidos' using errcode = 'PT422';
  end if;
  case p_type
    when 'search_media' then
      allowed_keys := array['query'];
      valid := jsonb_typeof(p_payload->'query') = 'string'
        and char_length(trim(p_payload->>'query')) between 1 and 100;
    when 'disk_status' then
      allowed_keys := array[]::text[];
      valid := true;
    when 'request_media' then
      allowed_keys := array['media_type', 'tmdb_id', 'seasons', 'display_title'];
      valid := p_payload->>'media_type' in ('movie', 'tv')
        and jsonb_typeof(p_payload->'tmdb_id') = 'number' and p_payload->>'tmdb_id' ~ '^[1-9][0-9]{0,15}$'
        and case when p_payload->>'media_type' = 'tv' and jsonb_typeof(p_payload->'seasons') = 'array' then
          jsonb_array_length(p_payload->'seasons') between 1 and 3
          and not exists (select 1 from jsonb_array_elements(p_payload->'seasons') as season(value)
            where jsonb_typeof(value) <> 'number' or value::text !~ '^[1-9][0-9]{0,15}$')
        else not (p_payload ? 'seasons') and p_payload->>'media_type' = 'movie' end;
    when 'library_list' then
      allowed_keys := array['media_type', 'page', 'query'];
      valid := p_payload->>'media_type' in ('movie', 'tv', 'download')
        and (not (p_payload ? 'page') or (jsonb_typeof(p_payload->'page') = 'number' and p_payload->>'page' ~ '^[1-9][0-9]{0,8}$'))
        and (not (p_payload ? 'query') or (jsonb_typeof(p_payload->'query') = 'string' and char_length(p_payload->>'query') <= 100));
    when 'library_preview' then
      allowed_keys := array['media_type', 'id', 'scope', 'seasons'];
      valid := case when p_payload->>'media_type' = 'download' then
          jsonb_typeof(p_payload->'id') = 'string' and p_payload->>'id' ~* '^([0-9a-f]{40}|[0-9a-f]{64})$'
        else p_payload->>'media_type' in ('movie', 'tv') and jsonb_typeof(p_payload->'id') = 'number'
          and p_payload->>'id' ~ '^[1-9][0-9]{0,15}$' end
        and case when p_payload->>'scope' = 'seasons' and jsonb_typeof(p_payload->'seasons') = 'array' then
          p_payload->>'media_type' = 'tv' and jsonb_array_length(p_payload->'seasons') between 1 and 100
          and not exists (select 1 from jsonb_array_elements(p_payload->'seasons') as season(value)
            where jsonb_typeof(value) <> 'number' or value::text !~ '^(0|[1-9][0-9]{0,15})$')
        else p_payload->>'scope' = 'all' and not (p_payload ? 'seasons') end;
    when 'library_delete' then
      allowed_keys := array['media_type', 'preview_id', 'confirmation', 'display_title'];
      valid := p_payload->>'media_type' in ('movie', 'tv', 'download')
        and p_payload->>'preview_id' ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
        and jsonb_typeof(p_payload->'confirmation') = 'string'
        and char_length(p_payload->>'confirmation') between 1 and 6000
        and jsonb_typeof(p_payload->'display_title') = 'string';
    else
      valid := false;
  end case;
  if valid is not true or p_payload - allowed_keys <> '{}'::jsonb
    or (p_payload ? 'display_title' and (jsonb_typeof(p_payload->'display_title') <> 'string'
      or char_length(p_payload->>'display_title') not between 1 and 1024)) then
    raise exception 'Datos de Media inválidos' using errcode = 'PT422';
  end if;
end;
$$;

-- Validate new payloads and consume a delete review once per account.
create or replace function homelab_private.guard_media_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform homelab_private.validate_media_payload(new.type, new.payload);
  -- These locks cover only the insert transaction, never worker processing.
  perform pg_advisory_xact_lock(193418, 1);
  perform homelab_private.record_submission(new.user_id, 'media', 12, 120);
  if (select count(*) from public.jobs where status in ('pending', 'running')) > 50
    or (select count(*) from public.jobs where user_id = new.user_id and status in ('pending', 'running')) > 5 then
    raise exception 'Cola de Media llena' using errcode = 'PT429';
  end if;

  if new.type = 'request_media' and exists (
    select 1 from public.jobs j where j.id <> new.id and j.user_id = new.user_id
      and j.status in ('pending', 'running') and j.type = 'request_media'
      and j.payload->'media_type' = new.payload->'media_type' and j.payload->'tmdb_id' = new.payload->'tmdb_id'
      and coalesce(j.payload->'seasons', '[]'::jsonb) @> coalesce(new.payload->'seasons', '[]'::jsonb)
      and coalesce(new.payload->'seasons', '[]'::jsonb) @> coalesce(j.payload->'seasons', '[]'::jsonb)
  ) then raise exception 'Pedido duplicado' using errcode = 'PT409'; end if;

  if new.type = 'library_delete' then
    if not exists (
      select 1 from public.jobs preview
      where preview.id = (new.payload->>'preview_id')::uuid and preview.user_id = new.user_id
        and preview.type = 'library_preview' and preview.status = 'done'
        and preview.result->'media_type' = new.payload->'media_type'
        and preview.result->'title' = new.payload->'display_title'
        and preview.result->'confirmation' = new.payload->'confirmation'
        and case when jsonb_typeof(preview.result->'expires') = 'number'
          then (preview.result->>'expires')::numeric > extract(epoch from clock_timestamp()) else false end
    ) then raise exception 'Revisión inválida o vencida' using errcode = 'PT410'; end if;

    delete from homelab_private.used_delete_reviews
      where user_id = new.user_id and used_at <= now() - interval '1 day';
    insert into homelab_private.used_delete_reviews (user_id, ticket_digest)
      values (new.user_id, sha256(convert_to(new.payload->>'confirmation', 'UTF8')))
      on conflict do nothing;
    if not found then raise exception 'Revisión ya utilizada' using errcode = 'PT410'; end if;
  end if;
  return new;
end;
$$;

create or replace function homelab_private.guard_music_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform pg_advisory_xact_lock(193418, 2);
  perform homelab_private.record_submission(new.user_id, 'music', 2, 10);
  if (select count(*) from public.music_jobs where status in ('pending', 'running')) > 10
    or (select count(*) from public.music_jobs where user_id = new.user_id and status in ('pending', 'running')) > 2 then
    raise exception 'Cola de Música llena' using errcode = 'PT429';
  end if;
  if exists (select 1 from public.music_jobs j where j.id <> new.id and j.user_id = new.user_id
    and j.status in ('pending', 'running') and j.url = new.url and j.formats @> new.formats and j.formats <@ new.formats) then
    raise exception 'Solicitud de música duplicada' using errcode = 'PT409';
  end if;
  return new;
end;
$$;

create or replace function homelab_private.guard_chat_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform homelab_private.record_submission(new.user_id, 'chat', 6, 60);
  return new;
end;
$$;

-- Delete only the caller's conversation; the separate quota ledger stays intact.
create or replace function public.delete_chat_thread(p_thread_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not homelab_private.google_session() or homelab_private.account_email(auth.uid()) is null then
    raise exception 'Chat no autorizado' using errcode = '42501';
  end if;
  delete from public.chat_threads where id = p_thread_id and user_id = auth.uid();
end;
$$;

revoke all on function homelab_private.record_submission(uuid, text, integer, integer),
  homelab_private.validate_media_payload(text, jsonb), homelab_private.guard_media_submission(),
  homelab_private.guard_music_submission(), homelab_private.guard_chat_submission()
  from public, anon, authenticated, service_role;
revoke all on function public.delete_chat_thread(uuid) from public, anon, authenticated, service_role;
grant execute on function public.delete_chat_thread(uuid) to authenticated;

drop trigger if exists guard_media_submission on public.jobs;
create trigger guard_media_submission after insert on public.jobs
  for each row execute function homelab_private.guard_media_submission();
drop trigger if exists guard_music_submission on public.music_jobs;
create trigger guard_music_submission after insert on public.music_jobs
  for each row execute function homelab_private.guard_music_submission();
drop trigger if exists guard_chat_submission on public.chat_turns;
create trigger guard_chat_submission after insert on public.chat_turns
  for each row execute function homelab_private.guard_chat_submission();

commit;
