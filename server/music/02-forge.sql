begin;

alter table public.music_jobs add column if not exists flac_confirmed boolean not null default false;
alter table public.music_jobs
  drop constraint if exists music_jobs_formats_check,
  drop constraint if exists music_jobs_flac_confirmed_check,
  add constraint music_jobs_formats_check check (
    array_ndims(formats) = 1 and cardinality(formats) between 1 and 3
    and array_position(formats, null) is null
    and formats <@ array['aac', 'alac', 'atmos', 'mp3', 'flac']
    and cardinality(formats) = (('aac' = any(formats))::int + ('alac' = any(formats))::int
      + ('atmos' = any(formats))::int + ('mp3' = any(formats))::int + ('flac' = any(formats))::int)
  ),
  add constraint music_jobs_flac_confirmed_check check (not ('flac' = any(formats)) or flac_confirmed);
grant insert (flac_confirmed) on public.music_jobs to authenticated;

drop function if exists public.confirm_chat_music(uuid, boolean);

-- Save a proposal on the existing turn without creating a job.
create or replace function public.propose_chat_music(p_turn_id uuid, p_url text, p_formats text[])
returns void language plpgsql security definer set search_path = '' as $$
declare account_id uuid := auth.uid();
begin
  if account_id is null or not homelab_private.can_use_chat()
    or not homelab_private.has_permission(account_id, 'apple_music', 'download') then
    raise exception 'MÃºsica no autorizada' using errcode = '42501';
  end if;
  if p_url is null or char_length(p_url) > 2048 or p_url !~ '^https://music\.apple\.com/[a-z]{2}/(album|song)/([^/?#[:space:]]+/)?[0-9]+/?([?#][^[:space:]]*)?$'
    or p_formats is null or array_ndims(p_formats) is distinct from 1 or cardinality(p_formats) not between 1 and 3
    or array_position(p_formats, null) is not null or not p_formats <@ array['aac', 'alac', 'atmos', 'mp3', 'flac']
    or cardinality(p_formats) <> (select count(distinct fmt) from unnest(p_formats) as f(fmt)) then
    raise exception 'Propuesta de mÃºsica invÃ¡lida' using errcode = '22023';
  end if;
  update public.chat_turns set music_url = p_url, music_formats = p_formats,
    reply = 'Revisa el enlace y los formatos antes de enviar el trabajo.'
    where id = p_turn_id and user_id = account_id and reply is null and job_id is null;
  if not found then raise exception 'Mensaje no disponible' using errcode = '42501'; end if;
end;
$$;

-- Lock the turn so repeated confirmations return the same music job.
create or replace function public.confirm_chat_music(p_turn_id uuid, p_authorized boolean, p_flac_confirmed boolean default false)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  turn public.chat_turns%rowtype;
  queued uuid;
begin
  if account_id is null or not homelab_private.can_use_chat()
    or not homelab_private.has_permission(account_id, 'apple_music', 'download') then
    raise exception 'MÃºsica no autorizada' using errcode = '42501';
  end if;
  if p_authorized is distinct from true then raise exception 'Confirma que tienes autorizaciÃ³n' using errcode = '22023'; end if;
  select * into turn from public.chat_turns where id = p_turn_id and user_id = account_id and music_url is not null for update;
  if not found then raise exception 'Propuesta no disponible' using errcode = '42501'; end if;
  if turn.music_job_id is not null then return turn.music_job_id; end if;
  if 'flac' = any(turn.music_formats) and p_flac_confirmed is distinct from true then
    raise exception 'Confirma la entrega de FLAC como archivo' using errcode = '22023';
  end if;
  insert into public.music_jobs (user_id, url, formats, authorized, flac_confirmed)
    values (account_id, turn.music_url, turn.music_formats, true, p_flac_confirmed is true) returning id into queued;
  update public.chat_turns set music_job_id = queued where id = p_turn_id;
  return queued;
end;
$$;

revoke all on function public.propose_chat_music(uuid, text, text[]), public.confirm_chat_music(uuid, boolean, boolean) from public, anon, authenticated;
grant execute on function public.propose_chat_music(uuid, text, text[]), public.confirm_chat_music(uuid, boolean, boolean) to authenticated;

commit;
