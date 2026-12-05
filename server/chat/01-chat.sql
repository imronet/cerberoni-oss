begin;

create table if not exists public.chat_threads (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id),
  title text not null,
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);
create index if not exists chat_threads_recent on public.chat_threads (user_id, updated_at desc);

-- Keep each turn tied to the owner of its conversation.
create table if not exists public.chat_turns (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null,
  user_id uuid not null,
  prompt text not null check (char_length(prompt) between 1 and 600),
  reply text check (char_length(reply) between 1 and 1200),
  job_id uuid references public.jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  foreign key (thread_id, user_id) references public.chat_threads(id, user_id) on delete cascade
);
create index if not exists chat_turns_history on public.chat_turns (thread_id, created_at desc);
create index if not exists chat_turns_quota on public.chat_turns (user_id, created_at desc);

create or replace function homelab_private.can_use_chat()
returns boolean language sql stable security definer set search_path = '' as $$
  select homelab_private.google_session()
    and homelab_private.has_permission(auth.uid(), 'seerr', 'search');
$$;
revoke all on function homelab_private.can_use_chat() from public, anon, authenticated;
grant execute on function homelab_private.can_use_chat() to authenticated;

alter table public.chat_threads enable row level security;
alter table public.chat_turns enable row level security;
revoke all on public.chat_threads, public.chat_turns from public, anon, authenticated;
grant select on public.chat_threads, public.chat_turns to authenticated;
drop policy if exists chat_thread_owner on public.chat_threads;
create policy chat_thread_owner on public.chat_threads for select to authenticated using (
  user_id = (select auth.uid()) and (select homelab_private.can_use_chat())
);
drop policy if exists chat_turn_owner on public.chat_turns;
create policy chat_turn_owner on public.chat_turns for select to authenticated using (
  user_id = (select auth.uid()) and (select homelab_private.can_use_chat())
);

-- Reserve a turn and count it toward the quota before calling Gemini.
create or replace function public.start_chat_turn(p_thread_id uuid, p_prompt text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  thread uuid := p_thread_id;
  turn_id uuid;
  prompt_text text := trim(p_prompt);
begin
  if account_id is null or not homelab_private.can_use_chat() then
    raise exception 'Chat no autorizado' using errcode = '42501';
  end if;
  if prompt_text is null or char_length(prompt_text) not between 1 and 600 then
    raise exception 'Mensaje inválido' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(account_id::text, 834219));
  if (select count(*) from public.chat_turns where user_id = account_id and created_at > now() - interval '1 minute') >= 6
     or (select count(*) from public.chat_turns where user_id = account_id and created_at > now() - interval '1 day') >= 60 then
    raise exception 'Límite de chat' using errcode = 'PT429';
  end if;
  if thread is null then
    insert into public.chat_threads (user_id, title) values (account_id, left(prompt_text, 72)) returning id into thread;
  else
    update public.chat_threads set updated_at = now() where id = thread and user_id = account_id;
    if not found then raise exception 'Conversación no encontrada' using errcode = '42501'; end if;
  end if;
  insert into public.chat_turns(thread_id, user_id, prompt) values (thread, account_id, prompt_text) returning id into turn_id;
  return jsonb_build_object('thread_id', thread, 'turn_id', turn_id);
end;
$$;

-- This is the only place chat can create work. Its operation is fixed in SQL.
create or replace function public.finish_chat_turn(p_turn_id uuid, p_reply text, p_query text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
  queued_job uuid;
  query_text text := nullif(trim(p_query), '');
begin
  if account_id is null or not homelab_private.can_use_chat() then
    raise exception 'Chat no autorizado' using errcode = '42501';
  end if;
  if p_reply is null or char_length(trim(p_reply)) not between 1 and 1200 or char_length(query_text) > 100 then
    raise exception 'Respuesta inválida' using errcode = '22023';
  end if;
  perform 1 from public.chat_turns where id = p_turn_id and user_id = account_id and reply is null for update;
  if not found then raise exception 'Mensaje no disponible' using errcode = '42501'; end if;
  if query_text is not null then
    insert into public.jobs (user_id, type, payload) values (account_id, 'search_media', jsonb_build_object('query', query_text)) returning id into queued_job;
  end if;
  update public.chat_turns set reply = trim(p_reply), job_id = queued_job where id = p_turn_id;
end;
$$;

revoke all on function public.start_chat_turn(uuid, text), public.finish_chat_turn(uuid, text, text) from public, anon, authenticated;
grant execute on function public.start_chat_turn(uuid, text), public.finish_chat_turn(uuid, text, text) to authenticated;

commit;
