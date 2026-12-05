begin;

create or replace function homelab_private.music_submission_formats_valid(p_formats text[])
returns boolean language sql immutable set search_path = '' as $$
  select coalesce(
    array_ndims(p_formats) = 1 and cardinality(p_formats) between 1 and 3
    and p_formats <@ array['mp3', 'alac', 'flac', 'atmos']
    and not (p_formats @> array['alac', 'flac'])
    and cardinality(p_formats) = (select count(distinct format) from unnest(p_formats) as f(format)),
    false
  );
$$;

-- Enforce the new limits on submissions while keeping older rows writable by the workers.
create or replace function homelab_private.guard_music_format_selection()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if not homelab_private.music_submission_formats_valid(new.formats) then
    raise exception 'Puedes combinar MP3, Dolby Atmos y un solo formato sin pérdida: ALAC o FLAC.' using errcode = '22023';
  end if;
  return new;
end;
$$;

revoke all on function homelab_private.music_submission_formats_valid(text[]),
  homelab_private.guard_music_format_selection() from public, anon, authenticated;

drop trigger if exists music_format_selection on public.music_jobs;
create trigger music_format_selection before insert on public.music_jobs
  for each row execute function homelab_private.guard_music_format_selection();

create or replace function public.propose_chat_music(p_turn_id uuid, p_url text, p_formats text[])
returns void language plpgsql security definer set search_path = '' as $$
declare account_id uuid := auth.uid();
begin
  if account_id is null or not homelab_private.can_use_chat()
    or not homelab_private.has_permission(account_id, 'apple_music', 'download') then
    raise exception 'Música no autorizada' using errcode = '42501';
  end if;
  if p_url is null or char_length(p_url) > 2048 or p_url !~ '^https://music\.apple\.com/[a-z]{2}/(album|song)/([^/?#[:space:]]+/)?[0-9]+/?([?#][^[:space:]]*)?$' then
    raise exception 'Enlace de música inválido' using errcode = '22023';
  end if;
  if not homelab_private.music_submission_formats_valid(p_formats) then
    raise exception 'Puedes combinar MP3, Dolby Atmos y un solo formato sin pérdida: ALAC o FLAC.' using errcode = '22023';
  end if;
  update public.chat_turns set music_url = p_url, music_formats = p_formats,
    reply = 'Revisa el enlace y los formatos antes de enviar el trabajo.'
    where id = p_turn_id and user_id = account_id and reply is null and job_id is null;
  if not found then raise exception 'Mensaje no disponible' using errcode = '42501'; end if;
end;
$$;

commit;
