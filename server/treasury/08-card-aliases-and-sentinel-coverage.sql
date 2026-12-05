-- Apply after 07-ledger-cursor-and-read-paths.sql.
begin;
set local search_path = '';

create unique index if not exists treasury_accounts_owner_id_id on treasury.accounts(owner_id, id);

create table if not exists treasury.account_card_aliases (
  owner_id uuid not null,
  account_id uuid not null,
  kind text not null check (kind in ('wallet_name', 'last4', 'product_hint')),
  value text not null check (
    char_length(btrim(value)) between 1 and 80
    and value !~ '[[:cntrl:]]' and length(regexp_replace(treasury.ledger_search_text(value), '[^0-9]', '', 'g')) < 8
    and (kind <> 'last4' or value ~ '^[0-9]{4}$')
  ),
  value_key text generated always as (treasury.ledger_search_text(value)) stored check (value_key <> ''),
  primary key (owner_id, account_id, kind, value_key),
  foreign key (owner_id, account_id) references treasury.accounts(owner_id, id) on delete restrict
);

alter table treasury.account_card_aliases enable row level security;
revoke all on treasury.account_card_aliases from public, anon, authenticated, service_role;

drop policy if exists card_alias_aal2 on treasury.account_card_aliases;
create policy card_alias_aal2 on treasury.account_card_aliases as restrictive to authenticated
  using (owner_id = (select auth.uid()) and treasury.is_owner_aal2())
  with check (owner_id = (select auth.uid()) and treasury.is_owner_aal2());

drop policy if exists card_alias_owner_select on treasury.account_card_aliases;
create policy card_alias_owner_select on treasury.account_card_aliases for select to authenticated
  using (owner_id = (select auth.uid()));

alter table treasury.ingestion_inbox
  add column if not exists wallet_card_name text,
  add column if not exists account_product_hint text;

create or replace function treasury.card_identity_text(p_value text)
returns text language sql immutable set search_path = '' as $$
  select case when char_length(btrim(p_value)) between 1 and 80
    and p_value !~ '[[:cntrl:]]' and p_value !~ U&'[\202A-\202E\2066-\2069]'
    and length(regexp_replace(treasury.ledger_search_text(p_value), '[^0-9]', '', 'g')) < 8
    and treasury.ledger_search_text(p_value) <> '' then btrim(p_value) end;
$$;

create or replace function treasury.write_card_aliases(p_owner uuid, p_account uuid, p_aliases jsonb, p_replace boolean)
returns void language plpgsql set search_path = '' as $$
begin
  if jsonb_typeof(p_aliases) is distinct from 'array' or jsonb_array_length(p_aliases) > 12 then raise sqlstate '22023'; end if;
  perform 1 from treasury.accounts
  where owner_id = p_owner and id = p_account and not is_system for update;
  if not found then raise sqlstate '42501'; end if;

  if exists (select 1 from jsonb_array_elements(p_aliases) item
    where coalesce(item->>'kind', '') not in ('wallet_name', 'last4', 'product_hint')
      or jsonb_typeof(item->'value') is distinct from 'string'
      or treasury.card_identity_text(item->>'value') is null
      or (item->>'kind' = 'last4' and btrim(item->>'value') !~ '^[0-9]{4}$')
  ) then raise sqlstate '22023'; end if;

  if p_replace then
    delete from treasury.account_card_aliases where owner_id = p_owner and account_id = p_account;
  end if;
  insert into treasury.account_card_aliases(owner_id, account_id, kind, value)
  select p_owner, p_account, item->>'kind', btrim(item->>'value')
  from jsonb_array_elements(p_aliases) item on conflict do nothing;

  if (select count(*) from treasury.account_card_aliases where owner_id = p_owner and account_id = p_account) > 12
  then raise sqlstate '22023'; end if;
end;
$$;

create or replace function public.treasury_save_account_with_aliases(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := treasury.assert_owner_aal2();
  v_saved jsonb;
begin
  v_saved := public.treasury_save_account(p_payload - 'aliases');
  if p_payload ? 'aliases' then
    perform treasury.write_card_aliases(v_owner, (v_saved->>'id')::uuid, p_payload->'aliases', true);
  end if;
  return v_saved;
end;
$$;

create or replace function public.treasury_vault_with_aliases()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := treasury.assert_owner_aal2();
  v_vault jsonb := public.treasury_vault_overview();
  v_aliases jsonb;
begin
  select jsonb_object_agg(account_id, aliases) into v_aliases from (
    select account_id, jsonb_agg(jsonb_build_object('kind', kind, 'value', value) order by kind, value_key) as aliases
    from treasury.account_card_aliases where owner_id = v_owner group by account_id
  ) a;
  return v_vault || jsonb_build_object('aliases', coalesce(v_aliases, '{}'::jsonb));
end;
$$;

create or replace function public.treasury_sentinel_coverage()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform treasury.assert_owner_aal2();
  return (
    select jsonb_build_object(
      'last_alert', (select max(received_at) from treasury.ingestion_inbox),
      'last_email', (select max(received_at) from treasury.ingestion_inbox where source_channel = 'email_worker'),
      'last_device_seen', max(last_seen_at), 'registered_devices', count(*),
      'connected_devices', count(last_seen_at)
    ) from treasury.sentinel_devices where channel = 'ios_sentinel' and revoked_at is null
  );
end;
$$;

-- Preserve validated Wallet metadata beside the existing parsing and event identity contract.
create or replace function public.treasury_sentinel_device_ingest_with_card(p_token_hash text, p_payload jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
  v_wallet text;
  v_product text;
  v_source treasury.ingestion_inbox%rowtype;
begin
  v_status := public.treasury_sentinel_device_ingest(p_token_hash, p_payload);
  if v_status <> 'accepted' or p_payload->>'source_kind' is distinct from 'ios_wallet' then return v_status; end if;
  v_wallet := case when jsonb_typeof(p_payload->'wallet_card_name') = 'string'
    then treasury.card_identity_text(p_payload->>'wallet_card_name') end;
  v_product := case when jsonb_typeof(p_payload->'account_product_hint') = 'string'
    then treasury.card_identity_text(p_payload->>'account_product_hint') end;
  if v_wallet is null and v_product is null then return v_status; end if;

  update treasury.ingestion_inbox i set wallet_card_name = coalesce(i.wallet_card_name, v_wallet),
    account_product_hint = coalesce(i.account_product_hint, v_product)
  from treasury.sentinel_devices d
  where i.source_event_hash = p_payload->>'source_event_hash' and i.source_kind = 'ios_wallet'
    and i.source_device_id = d.id and d.token_hash = p_token_hash
  returning i.* into v_source;

  if v_source.duplicate_resolution = 'auto_enrich' then
    update treasury.ingestion_inbox i set wallet_card_name = coalesce(i.wallet_card_name, v_wallet),
      account_product_hint = coalesce(i.account_product_hint, v_product)
    where i.id = v_source.duplicate_of_inbox_id and i.status = 'pending';
  end if;
  return v_status;
end;
$$;

create or replace function public.treasury_sentinel_promote_with_alias(p_inbox_id uuid, p_payload jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid := treasury.assert_owner_aal2();
  v_promoted boolean;
  v_aliases jsonb;
begin
  if p_payload ? 'remember_card' and jsonb_typeof(p_payload->'remember_card') is distinct from 'boolean'
  then raise sqlstate '22023'; end if;
  v_promoted := public.treasury_sentinel_promote(p_inbox_id, p_payload - 'remember_card');
  if v_promoted and p_payload->'remember_card' = 'true'::jsonb then
    select coalesce(jsonb_agg(jsonb_build_object('kind', hint.kind, 'value', hint.value)), '[]'::jsonb)
    into v_aliases from treasury.ingestion_inbox i
    cross join lateral (values ('last4', i.account_hint_last4), ('wallet_name', i.wallet_card_name),
      ('product_hint', i.account_product_hint)) hint(kind, value)
    where i.id = p_inbox_id and treasury.card_identity_text(hint.value) is not null
      and (hint.kind <> 'last4' or hint.value ~ '^[0-9]{4}$');
    perform treasury.write_card_aliases(v_owner, (p_payload->>'account_id')::uuid, v_aliases, false);
  end if;
  return v_promoted;
end;
$$;

revoke all on function treasury.card_identity_text(text), treasury.write_card_aliases(uuid, uuid, jsonb, boolean),
  public.treasury_save_account_with_aliases(jsonb), public.treasury_vault_with_aliases(), public.treasury_sentinel_coverage(),
  public.treasury_sentinel_promote_with_alias(uuid, jsonb), public.treasury_sentinel_device_ingest_with_card(text, jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.treasury_save_account_with_aliases(jsonb), public.treasury_vault_with_aliases(),
  public.treasury_sentinel_coverage(), public.treasury_sentinel_promote_with_alias(uuid, jsonb) to authenticated;
grant execute on function public.treasury_sentinel_device_ingest_with_card(text, jsonb) to service_role;
commit;
