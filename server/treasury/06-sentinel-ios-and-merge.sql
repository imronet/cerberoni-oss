-- Tajada 3B. Apply after 05-sentinel-email.sql. Keep treasury private.
begin;
set local search_path = '';

-- Foreign purchase totals are retained when approving a USD/EUR alert with a COP estimate.
alter table treasury.journal_entries
  add column original_fx_currency text,
  add column original_fx_amount_minor bigint,
  add constraint treasury_original_fx_check check (
    (original_fx_currency is null and original_fx_amount_minor is null) or
    (original_fx_currency is not null and original_fx_currency in ('USD', 'EUR')
      and original_fx_amount_minor is not null and original_fx_amount_minor between 1 and 9007199254740991)
  );

alter table treasury.sentinel_devices
  add column rate_window_at timestamptz,
  add column rate_window_count integer not null default 0 check (rate_window_count between 0 and 60);

alter table treasury.ingestion_inbox
  drop constraint ingestion_inbox_status_check,
  drop constraint ingestion_inbox_check,
  add column source_kind text,
  add column duplicate_of_inbox_id uuid references treasury.ingestion_inbox(id) on delete restrict,
  add column duplicate_of_entry_id uuid references treasury.journal_entries(id) on delete restrict,
  add column duplicate_match jsonb,
  add column duplicate_resolution text check (duplicate_resolution in ('auto_enrich', 'merge_enrich', 'discard_duplicate', 'keep_distinct')),
  add constraint ingestion_inbox_status_check check (status in ('pending', 'duplicate_review', 'promoted', 'dismissed')),
  add constraint ingestion_inbox_reviewed_check check ((status in ('pending', 'duplicate_review')) = (reviewed_at is null)),
  add constraint ingestion_inbox_source_kind_check check (
    (source_channel = 'email_worker' and source_kind is null)
    or (source_channel = 'ios_sentinel' and (source_kind is null or source_kind in ('ios_wallet', 'ios_push')))
  ),
  add constraint ingestion_inbox_duplicate_check check (
    duplicate_of_inbox_id is distinct from id
    and (status <> 'duplicate_review' or (duplicate_of_inbox_id is not null and duplicate_match is not null and duplicate_resolution is null))
  );

create index treasury_inbox_cross_channel_match on treasury.ingestion_inbox (currency, amount_minor, occurred_at)
  where status in ('pending', 'promoted') and occurred_at is not null;
create index treasury_inbox_duplicate_parent on treasury.ingestion_inbox (duplicate_of_inbox_id)
  where duplicate_of_inbox_id is not null;

create index treasury_inbox_promoted_match on treasury.ingestion_inbox (occurred_at)
  where status = 'promoted' and occurred_at is not null;

-- Sentinel promotion records the destination as the first posting. For a foreign
-- purchase booked with a COP estimate, compare the original foreign amount.
create function treasury.sentinel_alert_details(p_alert treasury.ingestion_inbox)
returns table (amount_minor bigint, currency text, direction text, last4 text, merchant text, entry_is_active boolean)
language sql stable set search_path = '' as $$
  select
    coalesce(j.original_fx_amount_minor, abs(p.amount_minor), p_alert.amount_minor),
    coalesce(j.original_fx_currency, p.currency, p_alert.currency),
    case when p.amount_minor < 0 then 'debit' when p.amount_minor > 0 then 'credit' else p_alert.direction end,
    coalesce(p.last4, p_alert.account_hint_last4),
    coalesce(j.description, p_alert.merchant_or_desc),
    j.status = 'provisional' and not exists (
      select 1 from treasury.journal_entries r where r.reversal_of_id = j.id
    )
  from (select 1) seed
  left join treasury.journal_entries j on j.id = p_alert.promoted_entry_id
  left join lateral (
    select p.amount_minor, p.currency, a.last4
    from treasury.postings p join treasury.accounts a on a.id = p.account_id and not a.is_system
    where p.journal_entry_id = j.id and p.owner_id = j.owner_id
    order by p.id limit 1
  ) p on true;
$$;

-- Retain the original alert for each source event, including merged events, so a retry
-- still resolves to the same event after review, promotion, reconciliation or dismissal.
create function treasury.sentinel_merchant_similarity(p_left text, p_right text)
returns numeric language sql immutable set search_path = '' as $$
  with tokens as (
    select side, token
    from (values (1, p_left), (2, p_right)) input(side, description)
    cross join lateral regexp_split_to_table(
      translate(lower(description), 'áéíóúüñàèìòù', 'aeiouunaeiou'), '[^a-z0-9]+'
    ) t(token)
    where char_length(token) >= 3 and token !~ '^[0-9]+$'
      and token not in ('compra', 'pago', 'pagaste', 'transferencia', 'tarjeta', 'cuenta', 'alerta', 'aprobada', 'recibiste',
                        'realizaste', 'bancolombia', 'desde', 'para', 'con', 'por', 'the', 'payment', 'purchase')
    group by side, token
  ), counts as (
    select count(*) filter (where side = 1) as left_count,
           count(*) filter (where side = 2) as right_count
    from tokens
  )
  select coalesce(
    (select count(*) from tokens a join tokens b using (token) where a.side = 1 and b.side = 2)::numeric
      / nullif(least(left_count, right_count), 0), 0
  ) from counts;
$$;

create function treasury.sentinel_enrich(p_original uuid, p_secondary uuid)
returns void language plpgsql set search_path = '' as $$
declare
  v_original treasury.ingestion_inbox%rowtype;
  v_secondary treasury.ingestion_inbox%rowtype;
  v_merchant text;
begin
  select * into strict v_original from treasury.ingestion_inbox where id = p_original for update;
  select * into strict v_secondary from treasury.ingestion_inbox where id = p_secondary;
  v_merchant := case when v_secondary.source_kind = 'ios_wallet' and v_secondary.merchant_or_desc is not null
    then v_secondary.merchant_or_desc else coalesce(v_original.merchant_or_desc, v_secondary.merchant_or_desc) end;

  update treasury.ingestion_inbox set
    institution_hint = coalesce(v_original.institution_hint, v_secondary.institution_hint),
    account_hint_last4 = coalesce(v_original.account_hint_last4, v_secondary.account_hint_last4),
    occurred_at = coalesce(v_original.occurred_at, v_secondary.occurred_at),
    booking_date = coalesce(v_original.booking_date, v_secondary.booking_date),
    amount_minor = coalesce(v_original.amount_minor, v_secondary.amount_minor),
    currency = coalesce(v_original.currency, v_secondary.currency),
    direction = case when v_original.direction = 'unknown' then v_secondary.direction else v_original.direction end,
    merchant_or_desc = v_merchant,
    parse_status = case when v_original.parse_status = 'parsed' or v_secondary.parse_status = 'parsed'
      then 'parsed' else 'needs_review' end
  where id = p_original;

  -- Preserve a description the owner explicitly edited when promoting the alert.
  if v_merchant is distinct from v_original.merchant_or_desc and v_merchant is not null then
    update treasury.journal_entries set description = v_merchant
    where id = v_original.promoted_entry_id and status = 'provisional'
      and description = v_original.merchant_or_desc;
  end if;
end;
$$;

create function treasury.sentinel_ingest(p_payload jsonb, p_channel text, p_device_id uuid default null)
returns boolean language plpgsql set search_path = '' as $$
declare
  v_alert treasury.ingestion_inbox%rowtype;
  v_candidate record;
  v_occurred_at timestamptz := (p_payload->>'occurred_at')::timestamptz;
  v_amount bigint := (p_payload->>'amount_minor')::bigint;
  v_currency text := p_payload->>'currency';
  v_last4 text := p_payload->>'account_hint_last4';
  v_direction text := p_payload->>'direction';
  v_institution text := p_payload->>'institution_hint';
  v_auto boolean;
begin
  if jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'TREASURY_INVALID_ALERT' using errcode = '22023';
  end if;

  -- The two channels share one transaction lock because the inbox is a single private queue.
  perform pg_advisory_xact_lock(918203, 1);
  if exists (select 1 from treasury.ingestion_inbox where source_event_hash = p_payload->>'source_event_hash') then
    return false;
  end if;

  select i.id, i.promoted_entry_id, detail.last4, detail.direction, d.delta_seconds, d.similarity
  into v_candidate
  from treasury.ingestion_inbox i
  cross join lateral treasury.sentinel_alert_details(i) detail
  cross join lateral (select
    abs(extract(epoch from i.occurred_at - v_occurred_at)) as delta_seconds,
    treasury.sentinel_merchant_similarity(detail.merchant, p_payload->>'merchant_or_desc') as similarity
  ) d
  where i.source_channel <> p_channel
    and ((i.status = 'pending' and i.amount_minor = v_amount and i.currency = v_currency)
      or (i.status = 'promoted' and detail.entry_is_active and detail.amount_minor = v_amount and detail.currency = v_currency))
    and i.occurred_at between v_occurred_at - interval '11 hours' and v_occurred_at + interval '11 hours'
    and (detail.last4 is null or v_last4 is null or detail.last4 = v_last4)
    and (i.institution_hint is null or v_institution is null or i.institution_hint = v_institution)
    and (detail.direction = 'unknown' or v_direction = 'unknown' or detail.direction = v_direction)
    and (d.delta_seconds <= 3600 or d.similarity >= 0.6)
    and not exists (
      select 1 from treasury.ingestion_inbox m where m.duplicate_of_inbox_id = i.id
        and m.source_channel = p_channel and m.duplicate_resolution in ('auto_enrich', 'merge_enrich')
    )
  order by (d.delta_seconds <= 3600) desc, d.similarity desc, d.delta_seconds, i.id
  limit 1 for update of i;
  v_auto := coalesce(v_candidate.delta_seconds <= 3600, false);

  insert into treasury.ingestion_inbox (
    source_channel, source_device_id, source_kind, source_event_hash, occurred_at, booking_date,
    institution_hint, account_hint_last4, direction, amount_minor, currency, merchant_or_desc,
    raw_summary_sanitized, parse_status, status, reviewed_at, duplicate_of_inbox_id,
    duplicate_of_entry_id, duplicate_match, duplicate_resolution
  ) values (
    p_channel, p_device_id, p_payload->>'source_kind', p_payload->>'source_event_hash', v_occurred_at,
    (p_payload->>'booking_date')::date, p_payload->>'institution_hint', v_last4, v_direction, v_amount,
    v_currency, p_payload->>'merchant_or_desc', p_payload->>'raw_summary_sanitized', p_payload->>'parse_status',
    case when v_auto then 'dismissed' when v_candidate.id is not null then 'duplicate_review' else 'pending' end,
    case when v_auto then now() end, v_candidate.id, v_candidate.promoted_entry_id,
    case when v_candidate.id is not null then jsonb_build_object(
      'tier', case when v_auto then 1 else 2 end, 'time_delta_seconds', v_candidate.delta_seconds,
      'merchant_similarity', v_candidate.similarity,
      'matched_fields', jsonb_build_array('amount_minor', 'currency')
        || case when v_last4 = v_candidate.last4 then jsonb_build_array('account_hint_last4') else '[]'::jsonb end
        || case when v_direction <> 'unknown' and v_direction = v_candidate.direction
             then jsonb_build_array('direction') else '[]'::jsonb end
    ) end,
    case when v_auto then 'auto_enrich' end
  ) returning * into v_alert;

  if v_auto then perform treasury.sentinel_enrich(v_candidate.id, v_alert.id); end if;
  return not v_auto;
end;
$$;

create or replace function public.treasury_ingest_quarantine(p_payload jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inserted boolean;
  v_id uuid;
begin
  v_inserted := treasury.sentinel_ingest(p_payload - 'source_kind', 'email_worker');
  if v_inserted then
    select id into v_id from treasury.ingestion_inbox where source_event_hash = p_payload->>'source_event_hash';
  end if;
  return jsonb_build_object('inserted', v_inserted, 'inbox_id', v_id);
end;
$$;

create function public.treasury_sentinel_device_ingest(p_token_hash text, p_payload jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_device treasury.sentinel_devices%rowtype;
  v_now timestamptz := clock_timestamp();
begin
  if p_token_hash is null or p_token_hash !~ '^[0-9a-f]{64}$' then return 'unauthorized'; end if;
  select * into v_device from treasury.sentinel_devices
  where token_hash = p_token_hash and channel = 'ios_sentinel' and revoked_at is null for update;
  if not found then return 'unauthorized'; end if;

  if v_device.rate_window_at is null or v_now >= v_device.rate_window_at + interval '1 minute' then
    v_device.rate_window_at := v_now;
    v_device.rate_window_count := 0;
  end if;
  if v_device.rate_window_count >= 60 then return 'rate_limited'; end if;

  update treasury.sentinel_devices set
    last_seen_at = greatest(last_seen_at, v_now),
    rate_window_at = v_device.rate_window_at,
    rate_window_count = v_device.rate_window_count + 1
  where id = v_device.id;

  if p_payload is null then return 'no_payload'; end if;
  if coalesce(p_payload->>'source_kind', '') not in ('ios_wallet', 'ios_push') then
    raise exception 'TREASURY_INVALID_ALERT' using errcode = '22023';
  end if;
  -- Increment only when a new source event was stored, including tier-one merges.
  perform pg_advisory_xact_lock(918203, 1);
  if not exists (select 1 from treasury.ingestion_inbox where source_event_hash = p_payload->>'source_event_hash') then
    perform treasury.sentinel_ingest(p_payload, 'ios_sentinel', v_device.id);
    update treasury.sentinel_devices set ingested_count = ingested_count + 1 where id = v_device.id;
  end if;
  return 'accepted';
end;
$$;

create function treasury.sentinel_public_alert(p_alert treasury.ingestion_inbox)
returns jsonb language sql stable set search_path = '' as $$
  select to_jsonb(p_alert) - array['source_event_hash', 'source_device_id', 'promoted_entry_id', 'duplicate_of_inbox_id', 'duplicate_of_entry_id'];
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
      select jsonb_agg(treasury.sentinel_public_alert(i) order by i.received_at desc, i.id desc)
      from (select * from treasury.ingestion_inbox where status = 'pending'
            order by received_at desc, id desc limit 25 offset p_offset) i
    ), '[]'::jsonb),
    'duplicates', coalesce((
      select jsonb_agg(jsonb_build_object(
        'incoming', treasury.sentinel_public_alert(i),
        'candidate', treasury.sentinel_public_alert(c) || jsonb_build_object(
          'amount_minor', detail.amount_minor, 'currency', detail.currency, 'direction', detail.direction,
          'account_hint_last4', detail.last4, 'merchant_or_desc', detail.merchant
        ),
        'match', i.duplicate_match
      ) order by i.received_at desc, i.id desc)
      from treasury.ingestion_inbox i join treasury.ingestion_inbox c on c.id = i.duplicate_of_inbox_id
      cross join lateral treasury.sentinel_alert_details(c) detail
      where i.status = 'duplicate_review'
    ), '[]'::jsonb),
    'recent', coalesce((
      select jsonb_agg(to_jsonb(i) order by i.reviewed_at desc, i.id desc)
      from (select id, status, reviewed_at, source_channel, institution_hint, booking_date, parse_status,
                   merchant_or_desc, amount_minor, currency
            from treasury.ingestion_inbox where status in ('promoted', 'dismissed')
              and duplicate_resolution is distinct from 'auto_enrich'
            order by reviewed_at desc, id desc limit 10) i
    ), '[]'::jsonb)
  );
end;
$$;

create function public.treasury_sentinel_resolve_duplicate(p_inbox_id uuid, p_action text)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_alert treasury.ingestion_inbox%rowtype;
  v_candidate treasury.ingestion_inbox%rowtype;
begin
  perform treasury.assert_owner_aal2();
  if p_inbox_id is null or coalesce(p_action, '') not in ('merge_enrich', 'discard_duplicate', 'keep_distinct') then
    raise exception 'TREASURY_INVALID_DUPLICATE_REVIEW' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(918203, 1);
  select * into v_alert from treasury.ingestion_inbox where id = p_inbox_id and status = 'duplicate_review' for update;
  if not found then return false; end if;
  if p_action = 'merge_enrich' then
    select * into strict v_candidate from treasury.ingestion_inbox where id = v_alert.duplicate_of_inbox_id for update;
    if v_candidate.status = 'dismissed' then
      raise exception 'TREASURY_DUPLICATE_CANDIDATE_DISMISSED' using errcode = '22023';
    end if;
    perform treasury.sentinel_enrich(v_candidate.id, v_alert.id);
  end if;
  update treasury.ingestion_inbox set
    status = case when p_action = 'keep_distinct' then 'pending' else 'dismissed' end,
    reviewed_at = case when p_action <> 'keep_distinct' then now() end,
    duplicate_resolution = p_action
  where id = p_inbox_id;
  return true;
end;
$$;

revoke all on function treasury.sentinel_merchant_similarity(text, text), treasury.sentinel_enrich(uuid, uuid),
  treasury.sentinel_ingest(jsonb, text, uuid), treasury.sentinel_public_alert(treasury.ingestion_inbox),
  treasury.sentinel_alert_details(treasury.ingestion_inbox)
  from public, anon, authenticated, service_role;
revoke all on function public.treasury_sentinel_device_ingest(text, jsonb),
  public.treasury_sentinel_resolve_duplicate(uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.treasury_sentinel_device_ingest(text, jsonb) to service_role;
grant execute on function public.treasury_sentinel_resolve_duplicate(uuid, text) to authenticated;

create table treasury.statement_reconciliations (
  import_batch_id uuid not null references treasury.statement_imports(id) on delete restrict,
  entry_id uuid not null references treasury.journal_entries(id) on delete restrict,
  owner_id uuid not null references auth.users(id) on delete restrict,
  previous_fingerprint text,
  target_account_id uuid not null references treasury.accounts(id) on delete restrict,
  offset_account_id uuid references treasury.accounts(id) on delete restrict,
  delta_minor bigint not null,
  primary key (import_batch_id, entry_id),
  check ((delta_minor = 0) = (offset_account_id is null))
);
create index treasury_statement_reconciliations_entry on treasury.statement_reconciliations (entry_id);
alter table treasury.statement_reconciliations enable row level security;
create policy treasury_statement_reconciliations_owner_aal2 on treasury.statement_reconciliations
  as restrictive for all to authenticated
  using (treasury.is_owner_aal2() and owner_id = (select auth.uid()))
  with check (treasury.is_owner_aal2() and owner_id = (select auth.uid()));
revoke all on treasury.statement_reconciliations from public, anon, authenticated, service_role;

-- Original legs stay immutable. An FX settlement adds a balanced pair to the same entry.
-- Reverting a batch adds the inverse pair and restores the original provisional metadata.
create or replace function treasury.enforce_journal_entry_immutability()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'TREASURY_APPEND_ONLY' using errcode = '42501';
  end if;

  if new.id is distinct from old.id or new.owner_id is distinct from old.owner_id
     or new.booking_date is distinct from old.booking_date or new.entry_kind is distinct from old.entry_kind
     or new.reversal_of_id is distinct from old.reversal_of_id or new.created_at is distinct from old.created_at then
    raise exception 'TREASURY_ENTRY_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;

  if old.status = 'reconciled' and new.status = 'provisional' and new.import_batch_id is null
     and (to_jsonb(new) - array['status', 'import_batch_id', 'dedup_fingerprint'])
         = (to_jsonb(old) - array['status', 'import_batch_id', 'dedup_fingerprint'])
     and exists (
       select 1 from treasury.statement_reconciliations sr
       where sr.import_batch_id = old.import_batch_id and sr.entry_id = old.id
         and sr.owner_id = old.owner_id and sr.previous_fingerprint is not distinct from new.dedup_fingerprint
     ) then
    return new;
  end if;

  if old.status <> 'provisional' then
    raise exception 'TREASURY_ENTRY_IMMUTABLE' using errcode = '42501';
  end if;

  if new.status in ('reconciled', 'voided') then return new; end if;

  if new.status = 'provisional'
     and (to_jsonb(new) - array['description', 'original_fx_currency', 'original_fx_amount_minor'])
         = (to_jsonb(old) - array['description', 'original_fx_currency', 'original_fx_amount_minor']) then
    return new;
  end if;
  raise exception 'TREASURY_PROVISIONAL_MUTATION_FORBIDDEN' using errcode = '42501';
end;
$$;

create function treasury.statement_candidate_postings(p_entry uuid, p_owner uuid)
returns jsonb language sql stable set search_path = '' as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', p.id, 'account_id', a.id, 'account_name', a.name, 'institution', a.institution,
    'account_type', a.account_type, 'is_system', a.is_system, 'currency', p.currency,
    'amount_minor', p.amount_minor
  ) order by a.is_system, p.id), '[]'::jsonb)
  from (
    select min(leg.id) as id, leg.account_id, leg.currency, sum(leg.amount_minor) as amount_minor
    from treasury.postings leg
    where leg.journal_entry_id = p_entry and leg.owner_id = p_owner
    group by leg.account_id, leg.currency
    having sum(leg.amount_minor) <> 0
  ) p
  join treasury.accounts a on a.id = p.account_id and a.owner_id = p_owner;
$$;

create function public.treasury_statement_match_candidates(p_start date, p_end date, p_offset integer default 0)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid;
begin
  v_owner := treasury.assert_owner_aal2();
  if p_start is null or p_end is null or p_end < p_start or p_offset is null or p_offset < 0 then
    raise exception 'TREASURY_INVALID_STATEMENT_RANGE' using errcode = '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', j.id, 'booking_date', j.booking_date, 'description', j.description,
      'entry_kind', j.entry_kind, 'status', j.status, 'source', j.source, 'category_slug', j.category_slug,
      'created_at', j.created_at, 'reversal_of_id', null, 'is_reversed', false,
      'original_fx_currency', j.original_fx_currency,
      'postings', treasury.statement_candidate_postings(j.id, v_owner)
    ) order by j.booking_date, j.id)
    from (
      select je.* from treasury.journal_entries je
      where je.owner_id = v_owner and je.booking_date between p_start and p_end
        and je.status in ('provisional', 'reconciled') and je.entry_kind not in ('opening_balance', 'reversal')
        and not exists (select 1 from treasury.journal_entries r where r.reversal_of_id = je.id and r.owner_id = v_owner)
      order by je.booking_date, je.id limit 100 offset p_offset
    ) j
  ), '[]'::jsonb);
end;
$$;

create function treasury.reconcile_statement_entry(
  p_owner uuid, p_batch uuid, p_account uuid, p_booking_date date, p_fingerprint text, p_entry jsonb
)
returns uuid language plpgsql set search_path = '' as $$
declare
  v_id uuid := (p_entry->>'provisional_entry_id')::uuid;
  v_original treasury.journal_entries%rowtype;
  v_currency text;
  v_final bigint;
  v_estimate bigint;
  v_delta bigint;
  v_offset uuid;
  v_offset_count integer;
begin
  if p_fingerprint is null or p_fingerprint !~ '^[0-9a-f]{64}$'
     or jsonb_typeof(p_entry->'statement_amount_minor') is distinct from 'number'
     or p_entry->>'statement_amount_minor' !~ '^-?[1-9][0-9]{0,15}$' then
    raise exception 'TREASURY_INVALID_STATEMENT_MATCH' using errcode = '22023';
  end if;
  v_final := (p_entry->>'statement_amount_minor')::bigint;
  select currency into v_currency from treasury.accounts
  where id = p_account and owner_id = p_owner and not is_system and not is_archived;
  if not found or abs(v_final) > 9007199254740991 then
    raise exception 'TREASURY_INVALID_STATEMENT_MATCH' using errcode = '22023';
  end if;

  select * into v_original from treasury.journal_entries j
  where j.id = v_id and j.owner_id = p_owner and j.status = 'provisional' and j.import_batch_id is null
    and j.entry_kind not in ('opening_balance', 'reversal') and abs(j.booking_date - p_booking_date) <= 4
    and not exists (select 1 from treasury.journal_entries r where r.reversal_of_id = j.id and r.owner_id = p_owner)
  for update;
  if not found then raise exception 'TREASURY_STATEMENT_MATCH_CHANGED' using errcode = 'PT409'; end if;

  select sum(amount_minor)::bigint into v_estimate from treasury.postings
  where journal_entry_id = v_id and owner_id = p_owner and account_id = p_account and currency = v_currency;
  if v_estimate is null or sign(v_estimate) <> sign(v_final) then
    raise exception 'TREASURY_STATEMENT_MATCH_CHANGED' using errcode = 'PT409';
  end if;
  v_delta := v_final - v_estimate;
  if v_delta <> 0 then
    if v_currency <> 'COP' or abs(v_delta::numeric) * 100 > abs(v_estimate::numeric) * 3
       or not (v_original.original_fx_currency is not null or (
         v_original.entry_kind = 'fx_conversion' and exists (
           select 1 from treasury.postings where journal_entry_id = v_id and owner_id = p_owner and currency in ('USD', 'EUR')
         )
       )) then
      raise exception 'TREASURY_STATEMENT_MATCH_CHANGED' using errcode = 'PT409';
    end if;
    select count(*), min(leg.account_id::text)::uuid into v_offset_count, v_offset
    from (
      select account_id from treasury.postings
      where journal_entry_id = v_id and owner_id = p_owner and currency = v_currency and account_id <> p_account
      group by account_id having sum(amount_minor) <> 0
    ) leg
    join treasury.accounts a on a.id = leg.account_id and a.owner_id = p_owner and a.is_system;
    if v_offset_count <> 1 or exists (
      select 1 from treasury.postings p join treasury.accounts a on a.id = p.account_id
      where p.journal_entry_id = v_id and p.currency = v_currency and p.account_id <> p_account and not a.is_system
    ) then
      raise exception 'TREASURY_STATEMENT_MATCH_CHANGED' using errcode = 'PT409';
    end if;
    insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
    values (v_id, p_owner, p_account, v_currency, v_delta), (v_id, p_owner, v_offset, v_currency, -v_delta);
  end if;

  insert into treasury.statement_reconciliations
    (import_batch_id, entry_id, owner_id, previous_fingerprint, target_account_id, offset_account_id, delta_minor)
  values (p_batch, v_id, p_owner, v_original.dedup_fingerprint, p_account, v_offset, v_delta);
  update treasury.journal_entries set status = 'reconciled', import_batch_id = p_batch, dedup_fingerprint = p_fingerprint
  where id = v_id;
  return v_id;
end;
$$;

revoke all on function treasury.statement_candidate_postings(uuid, uuid),
  treasury.reconcile_statement_entry(uuid, uuid, uuid, date, text, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.treasury_statement_match_candidates(date, date, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.treasury_statement_match_candidates(date, date, integer) to authenticated;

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
  v_is_fx boolean;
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

  perform pg_advisory_xact_lock(918203, 1);
  select * into v_alert from treasury.ingestion_inbox where id = p_inbox_id and status = 'pending' for update;
  if not found then return false; end if;

  select * into v_target from treasury.accounts
  where id = v_target_id and owner_id = v_owner and not is_system and not is_archived for share;
  v_is_fx := coalesce(v_alert.currency in ('USD', 'EUR') and v_alert.amount_minor is not null
    and v_target.currency = 'COP' and v_kind in ('expense', 'income')
    and p_payload->'confirm_fx_estimate' = 'true'::jsonb, false);
  if not found or (v_alert.currency is not null and v_alert.currency <> v_target.currency and not v_is_fx) then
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

  if v_is_fx then
    update treasury.journal_entries set original_fx_currency = v_alert.currency,
      original_fx_amount_minor = v_alert.amount_minor where id = v_entry_id;
  end if;

  update treasury.ingestion_inbox
  set status = 'promoted', reviewed_at = now(), promoted_entry_id = v_entry_id
  where id = p_inbox_id;
  update treasury.ingestion_inbox set duplicate_of_entry_id = v_entry_id
  where duplicate_of_inbox_id = p_inbox_id;
  return true;
end;
$$;

create or replace function public.treasury_sentinel_dismiss(p_inbox_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  perform treasury.assert_owner_aal2();
  perform pg_advisory_xact_lock(918203, 1);
  update treasury.ingestion_inbox set status = 'dismissed', reviewed_at = now()
  where id = p_inbox_id and status = 'pending';
  return found;
end;
$$;


create or replace function public.treasury_import_statement_batch(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_account_id uuid;
  v_source_format text;
  v_filename text;
  v_file_sha256 text;
  v_period_start date;
  v_period_end date;
  v_opening_minor bigint;
  v_closing_minor bigint;
  v_batch_id uuid;
  v_entry jsonb;
  v_booking_date date;
  v_kind text;
  v_description text;
  v_category text;
  v_source text;
  v_dedup text;
  v_claimed text;
  v_entry_id uuid;
  v_leg jsonb;
  v_leg_account_id uuid;
  v_sys_name text;
  v_currency text;
  v_amount bigint;
  v_leg_count integer;
  v_inserted integer := 0;
  v_skipped integer := 0;
  v_reconciled integer := 0;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
     or jsonb_typeof(p_payload->'entries') is distinct from 'array' then
    raise exception 'TREASURY_INVALID_PAYLOAD' using errcode = '22023';
  end if;

  if jsonb_array_length(p_payload->'entries') < 1 or jsonb_array_length(p_payload->'entries') > 500 then
    raise exception 'TREASURY_INVALID_BATCH_SIZE' using errcode = '22023';
  end if;

  v_account_id := (p_payload->>'account_id')::uuid;
  v_source_format := lower(trim(coalesce(p_payload->>'source_format', '')));
  v_filename := left(trim(coalesce(p_payload->>'filename', '')), 240);
  v_file_sha256 := lower(trim(coalesce(p_payload->>'file_sha256', '')));
  v_period_start := case
    when coalesce(p_payload->>'period_start', '') ~ '^\d{4}-\d{2}-\d{2}$'
    then (p_payload->>'period_start')::date else null end;
  v_period_end := case
    when coalesce(p_payload->>'period_end', '') ~ '^\d{4}-\d{2}-\d{2}$'
    then (p_payload->>'period_end')::date else null end;
  v_opening_minor := case
    when p_payload ? 'opening_balance_minor' and jsonb_typeof(p_payload->'opening_balance_minor') = 'number'
    then (p_payload->>'opening_balance_minor')::bigint else null end;
  v_closing_minor := case
    when p_payload ? 'closing_balance_minor' and jsonb_typeof(p_payload->'closing_balance_minor') = 'number'
    then (p_payload->>'closing_balance_minor')::bigint else null end;

  if v_account_id is null
     or v_source_format not in ('xls', 'csv', 'pdf')
     or v_filename = ''
     or v_file_sha256 !~ '^[0-9a-f]{64}$' then
    raise exception 'TREASURY_INVALID_IMPORT_META' using errcode = '22023';
  end if;

  if not exists (
    select 1 from treasury.accounts a
    where a.id = v_account_id
      and a.owner_id = v_owner
      and not a.is_system
      and not a.is_archived
  ) then
    raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = 'P0002';
  end if;

  perform pg_advisory_xact_lock(918203, 1);

  insert into treasury.statement_imports (
    owner_id, account_id, source_format, filename, file_sha256,
    period_start, period_end, opening_balance_minor, closing_balance_minor, tx_count, status
  )
  values (
    v_owner, v_account_id, v_source_format, v_filename, v_file_sha256,
    v_period_start, v_period_end, v_opening_minor, v_closing_minor, 0, 'committed'
  )
  returning id into v_batch_id;

  for v_entry in select value from jsonb_array_elements(p_payload->'entries') loop
    if jsonb_typeof(v_entry) <> 'object' then
      raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
    end if;
    if v_entry->>'provisional_entry_id' is null then
      if jsonb_typeof(v_entry->'postings') is distinct from 'array' then
        raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
      end if;
      if jsonb_array_length(v_entry->'postings') not between 2 and 16 then
        raise exception 'TREASURY_INVALID_POSTINGS_COUNT' using errcode = '22023';
      end if;
    elsif coalesce(v_entry->>'booking_date', '') !~ '^\d{4}-\d{2}-\d{2}$' then
      raise exception 'TREASURY_INVALID_STATEMENT_MATCH' using errcode = '22023';
    end if;

    v_booking_date := case
      when coalesce(v_entry->>'booking_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
      then (v_entry->>'booking_date')::date
      else (now() at time zone 'America/Bogota')::date
    end;
    v_kind := trim(coalesce(v_entry->>'entry_kind', ''));
    v_description := left(trim(coalesce(v_entry->>'description', '')), 240);
    v_category := nullif(left(trim(coalesce(v_entry->>'category_slug', '')), 80), '');
    v_source := trim(coalesce(v_entry->>'source', v_source_format || '_import'));
    v_dedup := nullif(left(trim(coalesce(v_entry->>'dedup_fingerprint', '')), 128), '');

    if v_kind not in ('expense', 'income', 'transfer', 'card_payment', 'fee_or_tax', 'fx_conversion')
       or v_description = ''
       or v_source not in ('xls_import', 'pdf_import', 'csv_import') then
      raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
    end if;

    -- Atomic idempotent deduplication against active_dedup_fingerprints.
    if v_dedup is not null then
      v_claimed := null;
      insert into treasury.active_dedup_fingerprints (owner_id, dedup_fingerprint, import_batch_id)
      values (v_owner, v_dedup, v_batch_id)
      on conflict (owner_id, dedup_fingerprint) do nothing
      returning dedup_fingerprint into v_claimed;

      if v_claimed is null then
        v_skipped := v_skipped + 1;
        continue;
      end if;
    end if;

    if v_entry->>'provisional_entry_id' is not null then
      v_entry_id := treasury.reconcile_statement_entry(v_owner, v_batch_id, v_account_id, v_booking_date, v_dedup, v_entry);
      update treasury.active_dedup_fingerprints
      set journal_entry_id = v_entry_id
      where owner_id = v_owner and dedup_fingerprint = v_dedup;
      v_reconciled := v_reconciled + 1;
      continue;
    end if;

    insert into treasury.journal_entries (
      owner_id, booking_date, entry_kind, status, description, category_slug, source, import_batch_id, dedup_fingerprint
    )
    values (
      v_owner, v_booking_date, v_kind, 'reconciled', v_description, v_category, v_source, v_batch_id, v_dedup
    )
    returning id into v_entry_id;

    -- Roll back the fingerprint claim if the journal entry was not inserted.
    if not found then
      raise exception 'TREASURY_IMPORT_ENTRY_NOT_INSERTED' using errcode = 'P0002';
    end if;

    if v_dedup is not null then
      update treasury.active_dedup_fingerprints
      set journal_entry_id = v_entry_id
      where owner_id = v_owner and dedup_fingerprint = v_dedup;
    end if;

    v_leg_count := 0;
    for v_leg in select value from jsonb_array_elements(v_entry->'postings') loop
      v_currency := upper(trim(coalesce(v_leg->>'currency', '')));
      if v_currency not in ('COP', 'USD', 'EUR') then
        raise exception 'TREASURY_INVALID_CURRENCY' using errcode = '22023';
      end if;

      if jsonb_typeof(v_leg->'amount_minor') is distinct from 'number' then
        raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
      end if;
      v_amount := (v_leg->>'amount_minor')::bigint;
      if v_amount = 0 then
        raise exception 'TREASURY_ZERO_AMOUNT' using errcode = '22023';
      end if;

      v_sys_name := nullif(trim(coalesce(v_leg->>'system_account_name', '')), '');
      if v_sys_name is not null then
        perform treasury.ensure_system_accounts(v_owner, v_currency);
        select a.id into v_leg_account_id
        from treasury.accounts a
        where a.owner_id = v_owner
          and a.is_system
          and a.name = v_sys_name
          and a.currency = v_currency;
        if v_leg_account_id is null then
          raise exception 'TREASURY_SYSTEM_ACCOUNT_NOT_FOUND' using errcode = '22023';
        end if;
      else
        v_leg_account_id := (v_leg->>'account_id')::uuid;
        if not exists (
          select 1 from treasury.accounts a
          where a.id = v_leg_account_id
            and a.owner_id = v_owner
            and a.currency = v_currency
            and not a.is_archived
        ) then
          raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
        end if;
      end if;

      insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
      values (v_entry_id, v_owner, v_leg_account_id, v_currency, v_amount);

      v_leg_count := v_leg_count + 1;
    end loop;

    if v_leg_count < 2 then
      raise exception 'JOURNAL_ENTRY_MIN_POSTINGS' using errcode = '23514';
    end if;

    v_inserted := v_inserted + 1;
  end loop;

  update treasury.statement_imports
  set tx_count = v_inserted + v_reconciled
  where id = v_batch_id and owner_id = v_owner;

  return jsonb_build_object(
    'batch_id', v_batch_id,
    'inserted', v_inserted,
    'reconciled', v_reconciled,
    'skipped_duplicates', v_skipped
  );
end;
$$;

create or replace function public.treasury_revert_import_batch(
  p_batch_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_batch treasury.statement_imports%rowtype;
  v_reason text := nullif(left(trim(coalesce(p_reason, '')), 120), '');
  v_orig record;
  v_rev_id uuid;
  v_match treasury.statement_reconciliations%rowtype;
  v_desc text;
  v_reversed_count integer := 0;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_batch_id is null then
    raise exception 'TREASURY_INVALID_BATCH' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(918203, 1);

  select * into v_batch
  from treasury.statement_imports
  where id = p_batch_id and owner_id = v_owner
  for update;

  if not found then
    raise exception 'TREASURY_BATCH_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_batch.status = 'reverted' then
    raise exception 'TREASURY_BATCH_ALREADY_REVERTED' using errcode = '23505';
  end if;

  for v_orig in
    select je.*
    from treasury.journal_entries je
    where je.owner_id = v_owner
      and je.import_batch_id = p_batch_id
      and je.entry_kind <> 'reversal'
      and je.status <> 'voided'
      and not exists (
        select 1 from treasury.journal_entries rev
        where rev.reversal_of_id = je.id and rev.owner_id = v_owner
      )
    order by je.booking_date asc, je.created_at asc, je.id asc
  loop
    select * into v_match from treasury.statement_reconciliations
    where import_batch_id = p_batch_id and entry_id = v_orig.id and owner_id = v_owner;
    if found then
      if v_match.delta_minor <> 0 then
        insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
        values (v_orig.id, v_owner, v_match.target_account_id, 'COP', -v_match.delta_minor),
               (v_orig.id, v_owner, v_match.offset_account_id, 'COP', v_match.delta_minor);
      end if;
      update treasury.journal_entries set
        status = 'provisional', import_batch_id = null, dedup_fingerprint = v_match.previous_fingerprint
      where id = v_orig.id;
      v_reversed_count := v_reversed_count + 1;
      continue;
    end if;

    v_desc := left(
      'Reverso lote: ' || v_orig.description || case when v_reason is not null then ' (' || v_reason || ')' else '' end,
      240
    );

    insert into treasury.journal_entries (
      owner_id, booking_date, entry_kind, status, description, category_slug, source, import_batch_id, reversal_of_id
    )
    values (
      v_owner, (now() at time zone 'America/Bogota')::date, 'reversal', v_orig.status,
      v_desc, v_orig.category_slug, 'manual', p_batch_id, v_orig.id
    )
    returning id into v_rev_id;

    insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
    select v_rev_id, v_owner, p.account_id, p.currency, -p.amount_minor
    from treasury.postings p
    where p.journal_entry_id = v_orig.id and p.owner_id = v_owner;

    v_reversed_count := v_reversed_count + 1;
  end loop;

  update treasury.statement_imports
  set status = 'reverted'
  where id = p_batch_id and owner_id = v_owner;

  -- Release active dedup fingerprints for this reverted batch so a corrected statement can be re-imported cleanly.
  delete from treasury.active_dedup_fingerprints
  where owner_id = v_owner and import_batch_id = p_batch_id;

  return jsonb_build_object(
    'batch_id', p_batch_id,
    'reversed_count', v_reversed_count,
    'status', 'reverted'
  );
end;
$$;

create or replace function public.treasury_ledger_list(
  p_limit integer default 30,
  p_offset integer default 0,
  p_account_id uuid default null,
  p_entry_kind text default null,
  p_status text default null,
  p_query text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_limit integer := greatest(1, least(coalesce(p_limit, 30), 100));
  v_offset integer := greatest(0, coalesce(p_offset, 0));
  v_query text := nullif(lower(trim(coalesce(p_query, ''))), '');
  v_total bigint;
  v_entries jsonb;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_entry_kind is not null and p_entry_kind not in (
    'expense', 'income', 'transfer', 'card_payment', 'fee_or_tax', 'fx_conversion', 'opening_balance', 'reversal'
  ) then
    raise exception 'TREASURY_INVALID_FILTER' using errcode = '22023';
  end if;

  if p_status is not null and p_status not in ('provisional', 'reconciled', 'voided') then
    raise exception 'TREASURY_INVALID_FILTER' using errcode = '22023';
  end if;

  with filtered as (
    select je.*
    from treasury.journal_entries je
    where je.owner_id = v_owner
      and (p_entry_kind is null or je.entry_kind = p_entry_kind)
      and (p_status is null or je.status = p_status)
      and (p_account_id is null or exists (
        select 1 from treasury.postings p
        where p.journal_entry_id = je.id and p.owner_id = v_owner and p.account_id = p_account_id
      ))
      and (v_query is null
        or lower(je.description) like '%' || v_query || '%'
        or lower(coalesce(je.category_slug, '')) like '%' || v_query || '%'
        or exists (
          select 1
          from treasury.postings p
          join treasury.accounts a on a.id = p.account_id
          where p.journal_entry_id = je.id
            and p.owner_id = v_owner
            and a.owner_id = v_owner
            and (lower(a.name) like '%' || v_query || '%' or lower(a.institution) like '%' || v_query || '%')
        )
      )
  )
  select count(*) into v_total from filtered;

  with filtered as (
    select je.*
    from treasury.journal_entries je
    where je.owner_id = v_owner
      and (p_entry_kind is null or je.entry_kind = p_entry_kind)
      and (p_status is null or je.status = p_status)
      and (p_account_id is null or exists (
        select 1 from treasury.postings p
        where p.journal_entry_id = je.id and p.owner_id = v_owner and p.account_id = p_account_id
      ))
      and (v_query is null
        or lower(je.description) like '%' || v_query || '%'
        or lower(coalesce(je.category_slug, '')) like '%' || v_query || '%'
        or exists (
          select 1
          from treasury.postings p
          join treasury.accounts a on a.id = p.account_id
          where p.journal_entry_id = je.id
            and p.owner_id = v_owner
            and a.owner_id = v_owner
            and (lower(a.name) like '%' || v_query || '%' or lower(a.institution) like '%' || v_query || '%')
        )
      )
    order by je.booking_date desc, je.created_at desc, je.id desc
    limit v_limit offset v_offset
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', f.id,
    'booking_date', f.booking_date,
    'entry_kind', f.entry_kind,
    'status', f.status,
    'description', f.description,
    'category_slug', f.category_slug,
    'source', f.source,
    'reversal_of_id', f.reversal_of_id,
    'is_reversed', exists (
      select 1 from treasury.journal_entries rev
      where rev.reversal_of_id = f.id and rev.owner_id = v_owner
    ),
    'created_at', f.created_at,
    'postings', case when exists (
      select 1 from treasury.statement_reconciliations s
      where s.owner_id = v_owner and s.entry_id = coalesce(f.reversal_of_id, f.id) and s.delta_minor <> 0
    ) then treasury.statement_candidate_postings(f.id, v_owner) else coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id,
        'account_id', p.account_id,
        'account_name', a.name,
        'institution', a.institution,
        'account_type', a.account_type,
        'is_system', a.is_system,
        'currency', p.currency,
        'amount_minor', p.amount_minor
      ) order by a.is_system asc, p.id asc)
      from treasury.postings p
      join treasury.accounts a on a.id = p.account_id
      where p.journal_entry_id = f.id and p.owner_id = v_owner and a.owner_id = v_owner
    ), '[]'::jsonb) end
  ) order by f.booking_date desc, f.created_at desc, f.id desc), '[]'::jsonb)
  into v_entries
  from filtered f;

  return jsonb_build_object(
    'total', v_total,
    'limit', v_limit,
    'offset', v_offset,
    'entries', v_entries
  );
end;
$$;

create or replace function public.treasury_reverse_entry(
  p_entry_id uuid,
  p_reason text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_orig treasury.journal_entries%rowtype;
  v_reason text := nullif(left(trim(coalesce(p_reason, '')), 120), '');
  v_desc text;
  v_rev_id uuid;
  v_leg_count integer;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_entry_id is null then
    raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(918203, 1);

  select * into v_orig
  from treasury.journal_entries
  where id = p_entry_id and owner_id = v_owner;

  if not found then
    raise exception 'TREASURY_ENTRY_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_orig.entry_kind = 'reversal' or v_orig.status = 'voided' then
    raise exception 'TREASURY_CANNOT_REVERSE_ENTRY' using errcode = '22023';
  end if;

  if exists (
    select 1 from treasury.journal_entries r
    where r.reversal_of_id = p_entry_id and r.owner_id = v_owner
  ) then
    raise exception 'TREASURY_ALREADY_REVERSED' using errcode = '23505';
  end if;

  v_desc := left(
    'Reverso: ' || v_orig.description || case when v_reason is not null then ' (' || v_reason || ')' else '' end,
    240
  );

  insert into treasury.journal_entries (
    owner_id, booking_date, entry_kind, status, description, category_slug, source, reversal_of_id
  )
  values (
    v_owner, (now() at time zone 'America/Bogota')::date, 'reversal', v_orig.status, v_desc, v_orig.category_slug, 'manual', p_entry_id
  )
  returning id into v_rev_id;

  insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
  select v_rev_id, v_owner, p.account_id, p.currency, -p.amount_minor
  from treasury.postings p
  where p.journal_entry_id = p_entry_id and p.owner_id = v_owner;

  get diagnostics v_leg_count = row_count;

  return jsonb_build_object('id', v_rev_id, 'reversal_of_id', p_entry_id, 'postings_count', v_leg_count);
end;
$$;

commit;
