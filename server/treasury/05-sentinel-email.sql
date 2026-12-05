-- The Sentinel, Slice 3A. Apply after 04-statement-imports.sql.
-- Keep treasury outside the PostgREST exposed schemas.
begin;
set local search_path = '';

create table if not exists treasury.sentinel_devices (
  id uuid primary key default gen_random_uuid(),
  label text not null check (char_length(trim(label)) between 1 and 80),
  channel text not null check (channel in ('ios_sentinel', 'email_worker')),
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  token_prefix text not null check (token_prefix ~ '^cerb_sent_[0-9a-f]{2}$'),
  last_seen_at timestamptz,
  ingested_count integer not null default 0 check (ingested_count >= 0),
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

create table if not exists treasury.ingestion_inbox (
  id uuid primary key default gen_random_uuid(),
  source_channel text not null check (source_channel in ('email_worker', 'ios_sentinel')),
  source_device_id uuid references treasury.sentinel_devices(id) on delete restrict,
  source_event_hash text not null unique check (source_event_hash ~ '^[0-9a-f]{64}$'),
  received_at timestamptz not null default now(),
  occurred_at timestamptz,
  booking_date date,
  institution_hint text check (char_length(institution_hint) <= 80),
  account_hint_last4 text check (account_hint_last4 ~ '^[0-9]{4}$'),
  direction text not null check (direction in ('debit', 'credit', 'unknown')),
  amount_minor bigint check (amount_minor between 1 and 9007199254740991),
  currency text check (currency in ('COP', 'USD', 'EUR')),
  merchant_or_desc text check (char_length(merchant_or_desc) <= 240 and merchant_or_desc !~ '[<>]'),
  raw_summary_sanitized text not null check (char_length(raw_summary_sanitized) <= 1000 and raw_summary_sanitized !~ '[<>]'),
  parse_status text not null check (parse_status in ('parsed', 'needs_review')),
  status text not null default 'pending' check (status in ('pending', 'promoted', 'dismissed')),
  promoted_entry_id uuid unique references treasury.journal_entries(id) on delete restrict,
  reviewed_at timestamptz,
  created_at timestamptz not null default now(),
  check ((status = 'pending') = (reviewed_at is null)),
  check ((status = 'promoted') = (promoted_entry_id is not null)),
  check (parse_status <> 'parsed' or (amount_minor is not null and currency is not null and direction <> 'unknown'))
);

create index if not exists ix_treasury_ingestion_status_received
  on treasury.ingestion_inbox (status, received_at desc, id desc);

alter table treasury.ingestion_inbox enable row level security;
alter table treasury.sentinel_devices enable row level security;
revoke all on treasury.ingestion_inbox, treasury.sentinel_devices from public, anon, authenticated, service_role;

drop policy if exists treasury_ingestion_restrict_owner_aal2 on treasury.ingestion_inbox;
create policy treasury_ingestion_restrict_owner_aal2 on treasury.ingestion_inbox
  as restrictive for all to authenticated
  using (treasury.is_owner_aal2()) with check (treasury.is_owner_aal2());
drop policy if exists treasury_devices_restrict_owner_aal2 on treasury.sentinel_devices;
create policy treasury_devices_restrict_owner_aal2 on treasury.sentinel_devices
  as restrictive for all to authenticated
  using (treasury.is_owner_aal2()) with check (treasury.is_owner_aal2());

create or replace function public.treasury_ingest_quarantine(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'TREASURY_INVALID_ALERT' using errcode = '22023';
  end if;
  insert into treasury.ingestion_inbox (
    source_channel, source_device_id, source_event_hash, occurred_at, booking_date, institution_hint,
    account_hint_last4, direction, amount_minor, currency, merchant_or_desc, raw_summary_sanitized, parse_status
  ) values (
    p_payload->>'source_channel', (p_payload->>'source_device_id')::uuid, p_payload->>'source_event_hash',
    (p_payload->>'occurred_at')::timestamptz, (p_payload->>'booking_date')::date, p_payload->>'institution_hint',
    p_payload->>'account_hint_last4', p_payload->>'direction', (p_payload->>'amount_minor')::bigint,
    p_payload->>'currency', p_payload->>'merchant_or_desc', p_payload->>'raw_summary_sanitized', p_payload->>'parse_status'
  )
  on conflict (source_event_hash) do nothing
  returning id into v_id;
  return jsonb_build_object('inserted', v_id is not null, 'inbox_id', v_id);
end;
$$;

create or replace function public.treasury_sentinel_inbox(p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform treasury.assert_owner_aal2();
  if p_offset is null or p_offset < 0 then
    raise exception 'TREASURY_INVALID_OFFSET' using errcode = '22023';
  end if;
  return jsonb_build_object(
    'pending_count', (select count(*) from treasury.ingestion_inbox where status = 'pending'),
    'pending', coalesce((
      select jsonb_agg(to_jsonb(i) - 'source_event_hash' - 'source_device_id' - 'promoted_entry_id' order by i.received_at desc, i.id desc)
      from (select * from treasury.ingestion_inbox where status = 'pending'
            order by received_at desc, id desc limit 25 offset p_offset) i
    ), '[]'::jsonb),
    'recent', coalesce((
      select jsonb_agg(to_jsonb(i) order by i.reviewed_at desc, i.id desc)
      from (select id, status, reviewed_at, source_channel, institution_hint, booking_date, parse_status,
                   merchant_or_desc, amount_minor, currency
            from treasury.ingestion_inbox where status <> 'pending'
            order by reviewed_at desc, id desc limit 10) i
    ), '[]'::jsonb)
  );
end;
$$;

create or replace function public.treasury_sentinel_promote(p_inbox_id uuid, p_payload jsonb)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_alert treasury.ingestion_inbox%rowtype;
  v_target treasury.accounts%rowtype;
  v_counter treasury.accounts%rowtype;
  v_target_id uuid;
  v_counter_id uuid;
  v_amount bigint;
  v_date date;
  v_description text;
  v_kind text;
  v_direction text;
  v_category text;
  v_system text;
  v_entry_id uuid;
  v_second_posting jsonb;
begin
  v_owner := treasury.assert_owner_aal2();
  if jsonb_typeof(p_payload) is distinct from 'object'
     or coalesce(p_payload->>'amount_minor', '') !~ '^[1-9][0-9]{0,15}$'
     or coalesce(p_payload->>'booking_date', '') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'TREASURY_INVALID_PROMOTION' using errcode = '22023';
  end if;
  v_amount := (p_payload->>'amount_minor')::bigint;
  v_date := (p_payload->>'booking_date')::date;
  v_description := trim(coalesce(p_payload->>'description', ''));
  v_kind := coalesce(p_payload->>'entry_kind', '');
  v_direction := coalesce(p_payload->>'direction', '');
  v_category := p_payload->>'category_slug';
  v_target_id := (p_payload->>'account_id')::uuid;
  v_counter_id := (p_payload->>'counter_account_id')::uuid;
  if v_amount > 9007199254740991 or v_date not between date '1990-01-01' and date '2100-12-31'
     or char_length(v_description) not between 1 and 240
     or v_kind not in ('expense', 'income', 'transfer', 'card_payment')
     or v_direction not in ('debit', 'credit')
     or (v_kind = 'expense' and v_direction <> 'debit')
     or (v_kind = 'income' and v_direction <> 'credit') then
    raise exception 'TREASURY_INVALID_PROMOTION' using errcode = '22023';
  end if;

  select * into v_alert from treasury.ingestion_inbox where id = p_inbox_id and status = 'pending' for update;
  if not found then return false; end if;

  select * into v_target from treasury.accounts
  where id = v_target_id and owner_id = v_owner and not is_system and not is_archived for share;
  if not found or (v_alert.currency is not null and v_alert.currency <> v_target.currency) then
    raise exception 'TREASURY_INVALID_DESTINATION' using errcode = '22023';
  end if;
  if v_direction = 'debit' then v_amount := -v_amount; end if;

  if v_kind in ('transfer', 'card_payment') then
    select * into v_counter from treasury.accounts
    where id = v_counter_id and id <> v_target.id and owner_id = v_owner
      and currency = v_target.currency and not is_system and not is_archived for share;
    if not found or v_category is not null then
      raise exception 'TREASURY_INVALID_COUNTER_ACCOUNT' using errcode = '22023';
    end if;
    if v_kind = 'card_payment' and not (
      (v_direction = 'debit' and v_target.account_type in ('asset_bank', 'asset_wallet', 'asset_cash') and v_counter.account_type = 'liability_credit_card')
      or (v_direction = 'credit' and v_target.account_type = 'liability_credit_card' and v_counter.account_type in ('asset_bank', 'asset_wallet', 'asset_cash'))
    ) then
      raise exception 'TREASURY_INVALID_CARD_PAYMENT' using errcode = '22023';
    end if;
    v_second_posting := jsonb_build_object('account_id', v_counter.id, 'currency', v_target.currency, 'amount_minor', -v_amount);
  else
    v_system := case
      when v_kind = 'income' then case v_category when 'salary' then 'Income:Salary' when 'other_income' then 'Income:Other' end
      else case v_category
        when 'food' then 'Expense:Food'
        when 'transport' then 'Expense:Transport'
        when 'housing' then 'Expense:Housing'
        when 'utilities' then 'Expense:Utilities'
        when 'entertainment' then 'Expense:Entertainment'
        when 'health' then 'Expense:Health'
        when 'shopping' then 'Expense:Shopping'
        when 'subscriptions' then 'Expense:Subscriptions'
        when 'gmf' then 'Expense:Taxes:GMF'
        when 'finance_charges' then 'Expense:FinanceCharges'
        when 'other' then 'Expense:Other'
      end
    end;
    if v_system is null or v_counter_id is not null then
      raise exception 'TREASURY_INVALID_CATEGORY' using errcode = '22023';
    end if;
    v_second_posting := jsonb_build_object('system_account_name', v_system, 'currency', v_target.currency, 'amount_minor', -v_amount);
  end if;

  v_entry_id := (public.treasury_record_entry(jsonb_build_object(
    'booking_date', v_date, 'entry_kind', v_kind, 'status', 'provisional', 'description', v_description,
    'category_slug', v_category, 'source', v_alert.source_channel, 'postings', jsonb_build_array(
      jsonb_build_object('account_id', v_target.id, 'currency', v_target.currency, 'amount_minor', v_amount),
      v_second_posting
    )
  ))->>'id')::uuid;

  update treasury.ingestion_inbox
  set status = 'promoted', reviewed_at = now(), promoted_entry_id = v_entry_id
  where id = p_inbox_id;
  return true;
end;
$$;

create or replace function public.treasury_sentinel_dismiss(p_inbox_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform treasury.assert_owner_aal2();
  update treasury.ingestion_inbox set status = 'dismissed', reviewed_at = now()
  where id = p_inbox_id and status = 'pending';
  return found;
end;
$$;

create or replace function public.treasury_sentinel_devices()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform treasury.assert_owner_aal2();
  return coalesce((
    select jsonb_agg(to_jsonb(d) - 'token_hash' - 'revoked_at' order by d.created_at desc, d.id desc)
    from treasury.sentinel_devices d where d.revoked_at is null
  ), '[]'::jsonb);
end;
$$;

create or replace function public.treasury_sentinel_create_device(p_label text, p_token_hash text, p_token_prefix text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_device treasury.sentinel_devices%rowtype;
begin
  perform treasury.assert_owner_aal2();
  insert into treasury.sentinel_devices (label, channel, token_hash, token_prefix)
  values (trim(p_label), 'ios_sentinel', p_token_hash, p_token_prefix) returning * into v_device;
  return to_jsonb(v_device) - 'token_hash' - 'revoked_at';
end;
$$;

create or replace function public.treasury_sentinel_revoke_device(p_device_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform treasury.assert_owner_aal2();
  update treasury.sentinel_devices set revoked_at = now()
  where id = p_device_id and revoked_at is null;
  return found;
end;
$$;

revoke all on function public.treasury_ingest_quarantine(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.treasury_ingest_quarantine(jsonb) to service_role;
revoke all on function public.treasury_sentinel_inbox(integer), public.treasury_sentinel_promote(uuid, jsonb),
  public.treasury_sentinel_dismiss(uuid), public.treasury_sentinel_devices(),
  public.treasury_sentinel_create_device(text, text, text), public.treasury_sentinel_revoke_device(uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.treasury_sentinel_inbox(integer), public.treasury_sentinel_promote(uuid, jsonb),
  public.treasury_sentinel_dismiss(uuid), public.treasury_sentinel_devices(),
  public.treasury_sentinel_create_device(text, text, text), public.treasury_sentinel_revoke_device(uuid)
  to authenticated;
commit;
