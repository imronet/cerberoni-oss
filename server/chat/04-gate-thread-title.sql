begin;
set local search_path = '';

-- The Gate v3.1: persist concise thread summary titles after Turn 1.
-- Apply after server/chat/03-gate-v3-oracle-agent.sql.

create or replace function public.gate_set_thread_title(p_thread_id uuid, p_title text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  clean_title text := nullif(trim(regexp_replace(coalesce(p_title, ''), '[\x00-\x1f\x7f]', ' ', 'g')), '');
begin
  if account_id is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise exception 'Chat no autorizado' using errcode = '42501';
  end if;
  if p_thread_id is null or clean_title is null or char_length(clean_title) not between 1 and 72 then
    raise exception 'Título de conversación inválido' using errcode = '22023';
  end if;
  update public.chat_threads
  set title = clean_title, updated_at = now()
  where id = p_thread_id and user_id = account_id;
  if not found then
    raise exception 'Conversación no encontrada' using errcode = '42501';
  end if;
end;
$$;

revoke all on function public.gate_set_thread_title(uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.gate_set_thread_title(uuid, text)
  to authenticated;

commit;
