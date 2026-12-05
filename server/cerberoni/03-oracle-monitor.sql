begin;

create table if not exists homelab_private.oracle_monitor_settings (
  singleton boolean primary key default true check (singleton),
  writer_digest bytea check (octet_length(writer_digest) = 32),
  monthly_budget numeric(10,2) check (monthly_budget >= 0)
);
insert into homelab_private.oracle_monitor_settings default values on conflict do nothing;

create table if not exists homelab_private.oracle_usage (
  id bigint generated always as identity primary key,
  recorded_at timestamptz not null default now(),
  user_id uuid references auth.users(id) on delete set null,
  operation text not null check (operation in ('chat', 'muse_rerank', 'muse_curate')),
  model text not null check (char_length(model) between 1 and 96),
  status integer not null check (status = 0 or status between 100 and 599),
  input_tokens integer check (input_tokens >= 0),
  output_tokens integer check (output_tokens >= 0),
  thinking_tokens integer check (thinking_tokens >= 0),
  searches integer not null check (searches >= 0),
  estimated_usd numeric(18,9) check (estimated_usd >= 0),
  free_tier boolean not null
);
create index if not exists oracle_usage_by_month on homelab_private.oracle_usage(recorded_at);
alter table homelab_private.oracle_monitor_settings enable row level security;
alter table homelab_private.oracle_usage enable row level security;
revoke all on homelab_private.oracle_monitor_settings, homelab_private.oracle_usage from public, anon, authenticated;

-- Browser sessions can read the admin view. Writes require the server's separate key.
create or replace function public.oracle_record_usage(p_key text, p_usage jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if auth.uid() is null or p_key is null or char_length(p_key) <> 64 or not exists (
    select 1 from homelab_private.oracle_monitor_settings
    where singleton and writer_digest = sha256(convert_to(p_key, 'UTF8'))
  ) then raise sqlstate '42501'; end if;
  insert into homelab_private.oracle_usage
    (user_id, operation, model, status, input_tokens, output_tokens, thinking_tokens, searches, estimated_usd, free_tier)
  values (auth.uid(), p_usage->>'operation', p_usage->>'model', (p_usage->>'status')::integer,
    (p_usage->>'input')::integer, (p_usage->>'output')::integer, (p_usage->>'thinking')::integer,
    (p_usage->>'searches')::integer, (p_usage->>'cost')::numeric, (p_usage->>'free')::boolean);
end;
$$;

create or replace function public.admin_oracle_budget(p_usd numeric)
returns void language plpgsql security definer set search_path = '' as $$
begin
  perform homelab_private.require_admin();
  if p_usd is not null and not (p_usd between 0 and 1000000) then raise sqlstate '22023'; end if;
  update homelab_private.oracle_monitor_settings set monthly_budget = p_usd where singleton;
end;
$$;

create or replace function public.admin_oracle_usage()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare report jsonb;
begin
  perform homelab_private.require_admin();
  with grouped as (
    select case when u.operation = 'chat' then 'The Gate' else 'The Muse' end as module,
      u.operation, u.model, a.email,
      count(*) as requests, count(*) filter (where u.status not between 200 and 299) as errors,
      count(*) filter (where u.status = 429) as limited,
      count(*) filter (where u.input_tokens is null) as unreported,
      coalesce(sum(u.input_tokens), 0) as input, coalesce(sum(u.output_tokens), 0) as output,
      coalesce(sum(u.thinking_tokens), 0) as thinking, coalesce(sum(u.searches), 0) as searches,
      coalesce(sum(u.estimated_usd), 0) as cost, count(*) filter (where not u.free_tier and u.estimated_usd is null) as unrated
    from homelab_private.oracle_usage u left join auth.users a on a.id = u.user_id
    where u.recorded_at >= (date_trunc('month', now() at time zone 'UTC') at time zone 'UTC')
    group by 1, u.operation, u.model, a.email
  )
  select jsonb_build_object('configured', s.writer_digest is not null, 'budget', s.monthly_budget,
    'rows', coalesce((select jsonb_agg(to_jsonb(g) order by g.module, g.model, g.operation, g.email) from grouped g), '[]'::jsonb))
  into report from homelab_private.oracle_monitor_settings s where s.singleton;
  return report;
end;
$$;

revoke all on function public.oracle_record_usage(text, jsonb), public.admin_oracle_budget(numeric),
  public.admin_oracle_usage() from public, anon, authenticated;
grant execute on function public.oracle_record_usage(text, jsonb), public.admin_oracle_budget(numeric),
  public.admin_oracle_usage() to authenticated;

commit;
