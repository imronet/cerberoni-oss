begin;

alter table public.chat_turns add column if not exists music_url text;
alter table public.chat_turns add column if not exists music_formats text[];
alter table public.chat_turns add column if not exists music_job_id uuid references public.music_jobs(id);

-- Save a proposal on the existing turn without creating a job.
create or replace function public.propose_chat_music(p_turn_id uuid, p_url text, p_formats text[])
returns void language plpgsql security definer set search_path = '' as $$
declare account_id uuid := auth.uid();
begin
  if account_id is null or not homelab_private.can_use_chat()
    or not homelab_private.has_permission(account_id, 'apple_music', 'download') then
    raise exception 'Música no autorizada' using errcode = '42501';
  end if;
  if p_url is null or char_length(p_url) > 2048 or p_url !~ '^https://music\.apple\.com/[a-z]{2}/(album|song)/([^/?#[:space:]]+/)?[0-9]+/?([?#][^[:space:]]*)?$'
    or p_formats is null or array_ndims(p_formats) is distinct from 1 or cardinality(p_formats) not between 1 and 3
    or array_position(p_formats, null) is not null or not p_formats <@ array['aac', 'alac', 'atmos']
    or cardinality(p_formats) <> (('aac' = any(p_formats))::int + ('alac' = any(p_formats))::int + ('atmos' = any(p_formats))::int) then
    raise exception 'Propuesta de música inválida' using errcode = '22023';
  end if;
  update public.chat_turns set music_url = p_url, music_formats = p_formats,
    reply = 'Revisa el enlace y los formatos antes de enviar el trabajo.'
    where id = p_turn_id and user_id = account_id and reply is null and job_id is null;
  if not found then raise exception 'Mensaje no disponible' using errcode = '42501'; end if;
end;
$$;

-- Lock the turn so repeated confirmations return the same music job.
create or replace function public.confirm_chat_music(p_turn_id uuid, p_authorized boolean)
returns uuid language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  turn public.chat_turns%rowtype;
  queued uuid;
begin
  if account_id is null or not homelab_private.can_use_chat()
    or not homelab_private.has_permission(account_id, 'apple_music', 'download') then
    raise exception 'Música no autorizada' using errcode = '42501';
  end if;
  if p_authorized is distinct from true then raise exception 'Confirma que tienes autorización' using errcode = '22023'; end if;
  select * into turn from public.chat_turns where id = p_turn_id and user_id = account_id and music_url is not null for update;
  if not found then raise exception 'Propuesta no disponible' using errcode = '42501'; end if;
  if turn.music_job_id is not null then return turn.music_job_id; end if;
  insert into public.music_jobs (user_id, url, formats, authorized)
    values (account_id, turn.music_url, turn.music_formats, true) returning id into queued;
  update public.chat_turns set music_job_id = queued where id = p_turn_id;
  return queued;
end;
$$;

revoke all on function public.propose_chat_music(uuid, text, text[]), public.confirm_chat_music(uuid, boolean) from public, anon, authenticated;
grant execute on function public.propose_chat_music(uuid, text, text[]), public.confirm_chat_music(uuid, boolean) to authenticated;

commit;
