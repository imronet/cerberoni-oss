-- CERBERONI: The Inner Sanctum -> The Treasury (Slice 1.1: Vault Secondary Accounts Flag).
-- Zero-downtime additive migration adding is_secondary to treasury.accounts and a 1-click toggle RPC.
-- Apply after server/treasury/02-vault-and-ledger.sql.

begin;
set local search_path = '';

alter table treasury.accounts
  add column if not exists is_secondary boolean not null default false;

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
begin
  v_owner := treasury.assert_owner_aal2();
  perform treasury.ensure_system_accounts(v_owner, 'COP');

  with balances as (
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
  )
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
  into v_accounts
  from real_accounts ra;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'name', a.name,
    'account_type', a.account_type,
    'currency', a.currency
  ) order by a.currency asc, a.account_type asc, a.name asc), '[]'::jsonb)
  into v_system_accounts
  from treasury.accounts a
  where a.owner_id = v_owner and a.is_system;

  with balances as (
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
      and je.booking_date >= date_trunc('month', (now() at time zone 'America/Bogota')::date)::date
    group by p.currency
  ),
  active_real as (
    select
      a.currency,
      a.account_type,
      coalesce(b.balance_minor, 0)::bigint as balance_minor,
      coalesce(b.reconciled_minor, 0)::bigint as reconciled_minor,
      coalesce(b.provisional_minor, 0)::bigint as provisional_minor
    from treasury.accounts a
    left join balances b on b.account_id = a.id
    where a.owner_id = v_owner and not a.is_system and not a.is_archived
  ),
  currencies as (
    select distinct currency from active_real
    union
    select distinct currency from month_expenses
  )
  select coalesce(jsonb_agg(jsonb_build_object(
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
  into v_totals
  from currencies c;

  return jsonb_build_object(
    'accounts', v_accounts,
    'system_accounts', v_system_accounts,
    'totals_by_currency', v_totals
  );
end;
$$;

create or replace function public.treasury_save_account(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_name text;
  v_institution text;
  v_type text;
  v_currency text;
  v_last4 text;
  v_gmf_exempt boolean;
  v_gmf_regime text;
  v_credit_limit bigint;
  v_cutoff smallint;
  v_due smallint;
  v_interest numeric(6,4);
  v_yield numeric(6,4);
  v_bre_b text;
  v_has_secondary boolean;
  v_is_secondary boolean;
  v_opening_minor bigint;
  v_existing treasury.accounts%rowtype;
  v_equity_id uuid;
  v_entry_id uuid;
  v_signed_account_minor bigint;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_PAYLOAD' using errcode = '22023';
  end if;

  v_id := case when nullif(trim(coalesce(p_payload->>'id', '')), '') is not null
    then (p_payload->>'id')::uuid else null end;
  v_name := left(trim(coalesce(p_payload->>'name', '')), 120);
  v_institution := left(trim(coalesce(p_payload->>'institution', '')), 120);
  v_type := trim(coalesce(p_payload->>'account_type', ''));
  v_currency := upper(trim(coalesce(p_payload->>'currency', 'COP')));
  v_last4 := nullif(trim(coalesce(p_payload->>'last4', '')), '');
  v_gmf_exempt := coalesce((p_payload->>'is_gmf_exempt')::boolean, false);
  v_gmf_regime := trim(coalesce(p_payload->>'gmf_regime', case when v_gmf_exempt then 'exempt_350_uvt' else 'na' end));
  v_credit_limit := case when p_payload ? 'credit_limit_minor' and p_payload->'credit_limit_minor' is not null
    and jsonb_typeof(p_payload->'credit_limit_minor') = 'number'
    then (p_payload->>'credit_limit_minor')::bigint else null end;
  v_cutoff := case when p_payload ? 'cutoff_day' and jsonb_typeof(p_payload->'cutoff_day') = 'number'
    then (p_payload->>'cutoff_day')::smallint else null end;
  v_due := case when p_payload ? 'payment_due_day' and jsonb_typeof(p_payload->'payment_due_day') = 'number'
    then (p_payload->>'payment_due_day')::smallint else null end;
  v_interest := case when p_payload ? 'interest_rate_ea' and jsonb_typeof(p_payload->'interest_rate_ea') = 'number'
    then (p_payload->>'interest_rate_ea')::numeric(6,4) else null end;
  v_yield := case when p_payload ? 'yield_rate_ea' and jsonb_typeof(p_payload->'yield_rate_ea') = 'number'
    then (p_payload->>'yield_rate_ea')::numeric(6,4) else null end;
  v_bre_b := nullif(left(trim(coalesce(p_payload->>'bre_b_key', '')), 120), '');
  v_has_secondary := p_payload ? 'is_secondary' and jsonb_typeof(p_payload->'is_secondary') = 'boolean';
  v_is_secondary := case when v_has_secondary then (p_payload->>'is_secondary')::boolean else false end;
  v_opening_minor := case when p_payload ? 'opening_balance_minor' and jsonb_typeof(p_payload->'opening_balance_minor') = 'number'
    then (p_payload->>'opening_balance_minor')::bigint else 0::bigint end;

  if v_name = '' or v_institution = ''
     or v_type not in ('asset_bank', 'asset_wallet', 'asset_cash', 'liability_credit_card', 'liability_loan')
     or v_currency not in ('COP', 'USD', 'EUR')
     or (v_last4 is not null and v_last4 !~ '^\d{4}$')
     or v_gmf_regime not in ('exempt_350_uvt', 'bajo_monto_65_uvt', 'taxed', 'na')
     or (v_credit_limit is not null and v_credit_limit < 0)
     or (v_cutoff is not null and v_cutoff not between 1 and 31)
     or (v_due is not null and v_due not between 1 and 31) then
    raise exception 'TREASURY_INVALID_ACCOUNT' using errcode = '22023';
  end if;

  if v_gmf_regime = 'exempt_350_uvt' then
    v_gmf_exempt := true;
  elsif v_gmf_exempt then
    v_gmf_regime := 'exempt_350_uvt';
  end if;

  if v_id is not null then
    select * into v_existing
    from treasury.accounts
    where id = v_id and owner_id = v_owner and not is_system;
    if not found then
      raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = 'P0002';
    end if;

    update treasury.accounts
    set name = v_name,
        institution = v_institution,
        last4 = v_last4,
        is_gmf_exempt = v_gmf_exempt,
        gmf_regime = v_gmf_regime,
        credit_limit_minor = v_credit_limit,
        cutoff_day = v_cutoff,
        payment_due_day = v_due,
        interest_rate_ea = v_interest,
        yield_rate_ea = v_yield,
        bre_b_key = v_bre_b,
        is_secondary = case when v_has_secondary then v_is_secondary else v_existing.is_secondary end
    where id = v_id and owner_id = v_owner and not is_system
    returning * into v_existing;

    return jsonb_build_object('id', v_existing.id, 'created', false);
  end if;

  perform treasury.ensure_system_accounts(v_owner, v_currency);

  insert into treasury.accounts (
    owner_id, name, institution, account_type, currency, last4,
    is_gmf_exempt, gmf_regime, credit_limit_minor, cutoff_day, payment_due_day,
    interest_rate_ea, yield_rate_ea, bre_b_key, is_secondary, is_system, is_archived
  )
  values (
    v_owner, v_name, v_institution, v_type, v_currency, v_last4,
    v_gmf_exempt, v_gmf_regime, v_credit_limit, v_cutoff, v_due,
    v_interest, v_yield, v_bre_b, v_is_secondary, false, false
  )
  returning * into v_existing;

  if v_opening_minor <> 0 then
    select id into strict v_equity_id
    from treasury.accounts
    where owner_id = v_owner
      and is_system
      and name = 'Equity:OpeningBalances'
      and currency = v_currency;

    if v_type in ('liability_credit_card', 'liability_loan') then
      v_signed_account_minor := -v_opening_minor;
    else
      v_signed_account_minor := v_opening_minor;
    end if;

    insert into treasury.journal_entries (
      owner_id, booking_date, entry_kind, status, description, category_slug, source
    )
    values (
      v_owner, (now() at time zone 'America/Bogota')::date, 'opening_balance', 'reconciled',
      left('Saldo inicial: ' || v_name, 240), 'opening_balance', 'manual'
    )
    returning id into v_entry_id;

    insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
    values
      (v_entry_id, v_owner, v_existing.id, v_currency, v_signed_account_minor),
      (v_entry_id, v_owner, v_equity_id, v_currency, -v_signed_account_minor);
  end if;

  return jsonb_build_object('id', v_existing.id, 'created', true);
end;
$$;

create or replace function public.treasury_set_account_secondary(
  p_account_id uuid,
  p_secondary boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_updated uuid;
begin
  v_owner := treasury.assert_owner_aal2();
  if p_account_id is null or p_secondary is null then
    raise exception 'TREASURY_INVALID_ACCOUNT' using errcode = '22023';
  end if;

  update treasury.accounts
  set is_secondary = p_secondary
  where id = p_account_id and owner_id = v_owner and not is_system
  returning id into v_updated;

  if v_updated is null then
    raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = 'P0002';
  end if;

  return jsonb_build_object('id', v_updated, 'is_secondary', p_secondary);
end;
$$;

revoke all on function
  public.treasury_vault_overview(),
  public.treasury_save_account(jsonb),
  public.treasury_set_account_secondary(uuid, boolean)
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_vault_overview(),
  public.treasury_save_account(jsonb),
  public.treasury_set_account_secondary(uuid, boolean)
  to authenticated;

commit;
