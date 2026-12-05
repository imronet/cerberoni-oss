-- Apply after 08-card-aliases-and-sentinel-coverage.sql. Keep treasury private.
-- Hardens reversal booking dates, monthly net expense bounds, single-entry dedup unlock,
-- iOS SMS source kind, and Tier-1 Sentinel auto-enrichment/cross-source dedup.
begin;
set local search_path = '';

-- 1. Support fast dedup fingerprint unlock on single-entry reversal and clean up stale locks.
create index if not exists idx_treasury_active_dedup_entry
  on treasury.active_dedup_fingerprints (owner_id, journal_entry_id)
  where (journal_entry_id is not null);

delete from treasury.active_dedup_fingerprints d
using treasury.journal_entries r
where r.owner_id = d.owner_id
  and r.reversal_of_id = d.journal_entry_id;

-- 2. Reversals keep v_orig.booking_date so reverting a prior month does not distort current-month
--    net expense, and single-entry reversal releases active_dedup_fingerprints for re-import.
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
    v_owner, v_orig.booking_date, 'reversal', v_orig.status, v_desc, v_orig.category_slug, 'manual', p_entry_id
  )
  returning id into v_rev_id;

  insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
  select v_rev_id, v_owner, p.account_id, p.currency, -p.amount_minor
  from treasury.postings p
  where p.journal_entry_id = p_entry_id and p.owner_id = v_owner;

  get diagnostics v_leg_count = row_count;

  -- Release the active dedup lock so a corrected statement row can be re-imported cleanly.
  delete from treasury.active_dedup_fingerprints
  where owner_id = v_owner and journal_entry_id = p_entry_id;

  return jsonb_build_object('id', v_rev_id, 'reversal_of_id', p_entry_id, 'postings_count', v_leg_count);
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
      v_owner, v_orig.booking_date, 'reversal', v_orig.status,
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

  delete from treasury.active_dedup_fingerprints
  where owner_id = v_owner and import_batch_id = p_batch_id;

  return jsonb_build_object(
    'batch_id', p_batch_id,
    'reversed_count', v_reversed_count,
    'status', 'reverted'
  );
end;
$$;

-- 3. Bound current-month net expenses strictly to [month_start, next_month) in America/Bogota.
create or replace function public.treasury_vault_overview()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_accounts jsonb;
  v_system_accounts jsonb;
  v_totals jsonb;
  v_month_start date := date_trunc('month', (now() at time zone 'America/Bogota')::date)::date;
  v_next_month date := (date_trunc('month', (now() at time zone 'America/Bogota')::date) + interval '1 month')::date;
begin
  v_owner := treasury.assert_owner_aal2();
  perform treasury.ensure_system_accounts(v_owner, 'COP');

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'name', a.name,
    'account_type', a.account_type,
    'currency', a.currency
  ) order by a.currency asc, a.account_type asc, a.name asc), '[]'::jsonb)
  into v_system_accounts
  from treasury.accounts a
  where a.owner_id = v_owner and a.is_system;

  with balances as materialized (
    select
      p.account_id,
      coalesce(sum(p.amount_minor) filter (where je.status <> 'voided'), 0)::bigint as balance_minor,
      coalesce(sum(p.amount_minor) filter (where je.status = 'reconciled'), 0)::bigint as reconciled_minor,
      coalesce(sum(p.amount_minor) filter (where je.status = 'provisional'), 0)::bigint as provisional_minor
    from treasury.postings p
    join treasury.journal_entries je on je.id = p.journal_entry_id
    where p.owner_id = v_owner and je.owner_id = v_owner
    group by p.account_id
  ),
  real_accounts as (
    select
      a.*,
      coalesce(b.balance_minor, 0)::bigint as balance_minor,
      coalesce(b.reconciled_minor, 0)::bigint as reconciled_minor,
      coalesce(b.provisional_minor, 0)::bigint as provisional_minor
    from treasury.accounts a
    left join balances b on b.account_id = a.id
    where a.owner_id = v_owner and not a.is_system
  ),
  month_expenses as (
    select
      p.currency,
      coalesce(sum(p.amount_minor), 0)::bigint as monthly_net_expense_minor
    from treasury.postings p
    join treasury.journal_entries je on je.id = p.journal_entry_id
    join treasury.accounts a on a.id = p.account_id
    where p.owner_id = v_owner
      and je.owner_id = v_owner
      and a.owner_id = v_owner
      and a.account_type = 'expense'
      and je.status <> 'voided'
      and je.booking_date >= v_month_start
      and je.booking_date < v_next_month
    group by p.currency
  ),
  active_real as (
    select * from real_accounts where not is_archived
  ),
  currencies as (
    select distinct currency from active_real
    union
    select distinct currency from month_expenses
  )
  select (
    select coalesce(jsonb_agg(jsonb_build_object(
    'id', ra.id,
    'name', ra.name,
    'institution', ra.institution,
    'account_type', ra.account_type,
    'currency', ra.currency,
    'last4', ra.last4,
    'is_gmf_exempt', ra.is_gmf_exempt,
    'gmf_regime', ra.gmf_regime,
    'credit_limit_minor', ra.credit_limit_minor,
    'cutoff_day', ra.cutoff_day,
    'payment_due_day', ra.payment_due_day,
    'interest_rate_ea', ra.interest_rate_ea,
    'yield_rate_ea', ra.yield_rate_ea,
    'bre_b_key', ra.bre_b_key,
    'is_secondary', ra.is_secondary,
    'is_archived', ra.is_archived,
    'created_at', ra.created_at,
    'balance_minor', ra.balance_minor,
    'reconciled_minor', ra.reconciled_minor,
    'provisional_minor', ra.provisional_minor
  ) order by ra.is_archived asc, ra.is_secondary asc, ra.account_type asc, ra.name asc), '[]'::jsonb)
  from real_accounts ra
  ), coalesce(jsonb_agg(jsonb_build_object(
    'currency', c.currency,
    'liquid_cash_minor', coalesce((
      select coalesce(sum(ar.balance_minor), 0)::bigint
      from active_real ar
      where ar.currency = c.currency and ar.account_type in ('asset_bank', 'asset_wallet', 'asset_cash')
    ), 0)::bigint,
    'credit_debt_minor', coalesce((
      select coalesce(sum(greatest(0::bigint, -ar.balance_minor)), 0)::bigint
      from active_real ar
      where ar.currency = c.currency and ar.account_type in ('liability_credit_card', 'liability_loan')
    ), 0)::bigint,
    'net_worth_minor', coalesce((
      select coalesce(sum(ar.balance_minor), 0)::bigint
      from active_real ar
      where ar.currency = c.currency
        and ar.account_type in ('asset_bank', 'asset_wallet', 'asset_cash', 'liability_credit_card', 'liability_loan')
    ), 0)::bigint,
    'reconciled_net_worth_minor', coalesce((
      select coalesce(sum(ar.reconciled_minor), 0)::bigint
      from active_real ar
      where ar.currency = c.currency
        and ar.account_type in ('asset_bank', 'asset_wallet', 'asset_cash', 'liability_credit_card', 'liability_loan')
    ), 0)::bigint,
    'provisional_delta_minor', coalesce((
      select coalesce(sum(ar.provisional_minor), 0)::bigint
      from active_real ar
      where ar.currency = c.currency
        and ar.account_type in ('asset_bank', 'asset_wallet', 'asset_cash', 'liability_credit_card', 'liability_loan')
    ), 0)::bigint,
    'monthly_net_expense_minor', coalesce((
      select me.monthly_net_expense_minor from month_expenses me where me.currency = c.currency
    ), 0)::bigint
  ) order by case c.currency when 'COP' then 1 when 'USD' then 2 else 3 end), '[]'::jsonb)
  into v_accounts, v_totals
  from currencies c;

  return jsonb_build_object(
    'accounts', v_accounts,
    'system_accounts', v_system_accounts,
    'totals_by_currency', v_totals
  );
end;
$$;

-- 4. Support ios_sms as a distinct device source kind alongside ios_wallet and ios_push.
alter table treasury.ingestion_inbox
  drop constraint if exists ingestion_inbox_source_kind_check,
  add constraint ingestion_inbox_source_kind_check check (
    (source_channel = 'email_worker' and source_kind is null)
    or (source_channel = 'ios_sentinel' and (source_kind is null or source_kind in ('ios_wallet', 'ios_push', 'ios_sms')))
  );

-- 5. Hardened Sentinel enrichment and Tier-1/Tier-2 cross-source deduplication.
create or replace function treasury.sentinel_merchant_richness(p_value text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select count(distinct token)::integer
  from regexp_split_to_table(
    translate(lower(coalesce(p_value, '')), 'áéíóúüñàèìòù', 'aeiouunaeiou'),
    '[^a-z0-9]+'
  ) t(token)
  where char_length(token) >= 3
    and token !~ '^[0-9]+$'
    and token not in (
      'compra', 'pago', 'pagaste', 'transferencia', 'tarjeta', 'cuenta', 'alerta', 'aprobada',
      'aprobado', 'recibiste', 'realizaste', 'realizado', 'realizada', 'bancolombia', 'desde',
      'para', 'con', 'por', 'the', 'payment', 'purchase', 'notificacion', 'movimiento', 'aviso',
      'exitoso', 'exitosa', 'transaccion', 'enviada', 'recibida', 'envio', 'retiro', 'abono',
      'banco', 'lulo', 'nequi', 'rappicard', 'rappipay', 'global66', 'guamacard',
      'uala', 'dale'
    );
$$;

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

  update treasury.ingestion_inbox set
    institution_hint = coalesce(v_original.institution_hint, v_secondary.institution_hint),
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
        and i.source_device_id is not distinct from p_device_id
        and i.source_kind is not null
        and v_source_kind is not null
        and i.source_kind <> v_source_kind
      )
    )
    and ((i.status = 'pending' and i.amount_minor = v_amount and i.currency = v_currency)
      or (i.status = 'promoted' and detail.entry_is_active and detail.amount_minor = v_amount and detail.currency = v_currency))
    and i.occurred_at between v_occurred_at - interval '11 hours' and v_occurred_at + interval '11 hours'
    and (detail.last4 is null or v_last4 is null or detail.last4 = v_last4)
    and (i.institution_hint is null or v_institution is null or i.institution_hint = v_institution)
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

create or replace function public.treasury_sentinel_device_ingest(p_token_hash text, p_payload jsonb)
returns text
language plpgsql
security definer
set search_path = ''
as $$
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
  if coalesce(p_payload->>'source_kind', '') not in ('ios_wallet', 'ios_push', 'ios_sms') then
    raise exception 'TREASURY_INVALID_ALERT' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(918203, 1);
  if not exists (select 1 from treasury.ingestion_inbox where source_event_hash = p_payload->>'source_event_hash') then
    perform treasury.sentinel_ingest(p_payload, 'ios_sentinel', v_device.id);
    update treasury.sentinel_devices set ingested_count = ingested_count + 1 where id = v_device.id;
  end if;
  return 'accepted';
end;
$$;

-- 6. Least-privilege function grants.
revoke all on function
  treasury.sentinel_merchant_richness(text),
  treasury.sentinel_enrich(uuid, uuid),
  treasury.sentinel_ingest(jsonb, text, uuid)
  from public, anon, authenticated, service_role;

revoke all on function
  public.treasury_reverse_entry(uuid, text),
  public.treasury_revert_import_batch(uuid, text),
  public.treasury_vault_overview(),
  public.treasury_sentinel_device_ingest(text, jsonb)
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_reverse_entry(uuid, text),
  public.treasury_revert_import_batch(uuid, text),
  public.treasury_vault_overview()
  to authenticated;

grant execute on function
  public.treasury_sentinel_device_ingest(text, jsonb)
  to service_role;

commit;
