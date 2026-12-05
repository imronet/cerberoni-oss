-- Apply after 09-hardening-reversals-and-dedup.sql. Keep treasury private.
-- Allows cross-channel Tier-1/Tier-2 deduplication within the Rappi issuer family
-- (RappiCard <-> RappiPay) and across separate iOS Sentinel source kinds (ios_wallet,
-- ios_push, ios_sms) even when delivered via distinct owner device tokens.
begin;
set local search_path = '';

create or replace function treasury.sentinel_enrich(p_original uuid, p_secondary uuid)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_original treasury.ingestion_inbox%rowtype;
  v_secondary treasury.ingestion_inbox%rowtype;
  v_orig_rich integer;
  v_sec_rich integer;
  v_merchant text;
  v_institution text;
begin
  select * into strict v_original from treasury.ingestion_inbox where id = p_original for update;
  select * into strict v_secondary from treasury.ingestion_inbox where id = p_secondary;

  v_orig_rich := treasury.sentinel_merchant_richness(v_original.merchant_or_desc);
  v_sec_rich := treasury.sentinel_merchant_richness(v_secondary.merchant_or_desc);

  -- Upgrade missing or generic boilerplate descriptions, but never let ios_wallet blindly overwrite
  -- a richer or already-specific description from email, SMS, or push.
  if v_original.merchant_or_desc is null or v_orig_rich = 0 then
    v_merchant := coalesce(
      case when v_sec_rich > 0 then v_secondary.merchant_or_desc end,
      v_original.merchant_or_desc,
      v_secondary.merchant_or_desc
    );
  elsif v_secondary.merchant_or_desc is not null
        and v_secondary.source_kind is distinct from 'ios_wallet'
        and v_sec_rich > v_orig_rich then
    v_merchant := v_secondary.merchant_or_desc;
  else
    v_merchant := v_original.merchant_or_desc;
  end if;

  -- Prefer the more specific RappiCard label when a generic Rappi/RappiPay push merges with a RappiCard email/wallet alert.
  v_institution := case
    when v_original.institution_hint = 'RappiPay' and v_secondary.institution_hint = 'RappiCard' then 'RappiCard'
    else coalesce(v_original.institution_hint, v_secondary.institution_hint)
  end;

  update treasury.ingestion_inbox set
    institution_hint = v_institution,
    account_hint_last4 = coalesce(v_original.account_hint_last4, v_secondary.account_hint_last4),
    wallet_card_name = coalesce(v_original.wallet_card_name, v_secondary.wallet_card_name),
    account_product_hint = coalesce(v_original.account_product_hint, v_secondary.account_product_hint),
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

create or replace function treasury.sentinel_ingest(p_payload jsonb, p_channel text, p_device_id uuid default null)
returns boolean
language plpgsql
set search_path = ''
as $$
declare
  v_alert treasury.ingestion_inbox%rowtype;
  v_candidate record;
  v_occurred_at timestamptz := (p_payload->>'occurred_at')::timestamptz;
  v_amount bigint := (p_payload->>'amount_minor')::bigint;
  v_currency text := p_payload->>'currency';
  v_last4 text := p_payload->>'account_hint_last4';
  v_direction text := p_payload->>'direction';
  v_institution text := p_payload->>'institution_hint';
  v_source_kind text := p_payload->>'source_kind';
  v_source_key text := coalesce(v_source_kind, p_channel);
  v_auto boolean;
begin
  if jsonb_typeof(p_payload) is distinct from 'object' then
    raise exception 'TREASURY_INVALID_ALERT' using errcode = '22023';
  end if;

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
  where (
      i.source_channel <> p_channel
      or (
        i.source_channel = 'ios_sentinel'
        and p_channel = 'ios_sentinel'
        and i.source_kind is not null
        and v_source_kind is not null
        and i.source_kind <> v_source_kind
      )
    )
    and ((i.status = 'pending' and i.amount_minor = v_amount and i.currency = v_currency)
      or (i.status = 'promoted' and detail.entry_is_active and detail.amount_minor = v_amount and detail.currency = v_currency))
    and i.occurred_at between v_occurred_at - interval '11 hours' and v_occurred_at + interval '11 hours'
    and (detail.last4 is null or v_last4 is null or detail.last4 = v_last4)
    and (
      i.institution_hint is null
      or v_institution is null
      or i.institution_hint = v_institution
      or (i.institution_hint in ('RappiCard', 'RappiPay') and v_institution in ('RappiCard', 'RappiPay'))
    )
    and (detail.direction = 'unknown' or v_direction = 'unknown' or detail.direction = v_direction)
    and (d.delta_seconds <= 3600 or d.similarity >= 0.6)
    and not exists (
      select 1 from treasury.ingestion_inbox m
      where m.duplicate_of_inbox_id = i.id
        and coalesce(m.source_kind, m.source_channel) = v_source_key
        and m.duplicate_resolution in ('auto_enrich', 'merge_enrich')
    )
  order by (d.delta_seconds <= 3600 and d.similarity > 0) desc, d.similarity desc, d.delta_seconds, i.id
  limit 1 for update of i;

  -- Never auto-dismiss when merchant_similarity = 0; route to duplicate_review instead.
  v_auto := coalesce(v_candidate.delta_seconds <= 3600 and v_candidate.similarity > 0, false);

  insert into treasury.ingestion_inbox (
    source_channel, source_device_id, source_kind, source_event_hash, occurred_at, booking_date,
    institution_hint, account_hint_last4, direction, amount_minor, currency, merchant_or_desc,
    raw_summary_sanitized, parse_status, status, reviewed_at, duplicate_of_inbox_id,
    duplicate_of_entry_id, duplicate_match, duplicate_resolution
  ) values (
    p_channel, p_device_id, v_source_kind, p_payload->>'source_event_hash', v_occurred_at,
    (p_payload->>'booking_date')::date, v_institution, v_last4, v_direction, v_amount,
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

revoke all on function
  treasury.sentinel_enrich(uuid, uuid),
  treasury.sentinel_ingest(jsonb, text, uuid)
  from public, anon, authenticated, service_role;

commit;
