-- Apply after 06-sentinel-ios-and-merge.sql. Keep the offset RPC for existing clients.
begin;
set local search_path = '';

create or replace function treasury.ledger_search_text(p_value text)
returns text language sql immutable set search_path = '' as $$
  select trim(regexp_replace(
    lower(regexp_replace(normalize(coalesce(p_value, ''), NFKD), U&'[\0300-\036F]', '', 'g')),
    '[^a-z0-9]+', ' ', 'g'
  ));
$$;

create or replace function treasury.ledger_page_postings(p_entry uuid, p_reversal uuid, p_owner uuid)
returns jsonb language sql stable set search_path = '' as $$
  select case when exists (
    select 1 from treasury.statement_reconciliations s
    where s.owner_id = p_owner and s.entry_id = coalesce(p_reversal, p_entry) and s.delta_minor <> 0
  ) then treasury.statement_candidate_postings(p_entry, p_owner) else coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', p.id, 'account_id', p.account_id, 'account_name', a.name, 'institution', a.institution,
      'account_type', a.account_type, 'is_system', a.is_system, 'currency', p.currency, 'amount_minor', p.amount_minor
    ) order by a.is_system, p.id)
    from treasury.postings p join treasury.accounts a on a.id = p.account_id
    where p.journal_entry_id = p_entry and p.owner_id = p_owner and a.owner_id = p_owner
  ), '[]'::jsonb) end;
$$;

create or replace function public.treasury_ledger_page(
  p_limit integer default 30,
  p_account_id uuid default null,
  p_entry_kind text default null,
  p_status text default null,
  p_query text default null,
  p_labels jsonb default '{}'::jsonb,
  p_before_date date default null,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_limit integer := greatest(1, least(coalesce(p_limit, 30), 100));
  v_query text;
  v_page jsonb;
begin
  v_owner := treasury.assert_owner_aal2();
  if num_nonnulls(p_before_date, p_before_created_at, p_before_id) not in (0, 3)
     or (p_entry_kind is not null and p_entry_kind not in (
       'expense', 'income', 'transfer', 'card_payment', 'fee_or_tax', 'fx_conversion', 'opening_balance', 'reversal'
     ))
     or (p_status is not null and p_status not in ('provisional', 'reconciled', 'voided'))
     or length(p_query) > 100
     or (p_labels is not null and (jsonb_typeof(p_labels) <> 'object' or octet_length(p_labels::text) > 8192)) then
    raise exception 'TREASURY_INVALID_FILTER' using errcode = '22023';
  end if;
  v_query := nullif(treasury.ledger_search_text(p_query), '');

  with filtered as not materialized (
    select j.*
    from treasury.journal_entries j
    where j.owner_id = v_owner
      and (p_entry_kind is null or j.entry_kind = p_entry_kind)
      and (p_status is null or j.status = p_status)
      and (p_account_id is null or exists (
        select 1 from treasury.postings p
        where p.journal_entry_id = j.id and p.owner_id = v_owner and p.account_id = p_account_id
      ))
      and (v_query is null or strpos(treasury.ledger_search_text(concat_ws(' ',
        j.description, p_labels->'categories'->>j.category_slug, j.category_slug,
        to_char(j.booking_date, 'YYYY-MM-DD'), coalesce(p_labels->'kinds'->>j.entry_kind, j.entry_kind),
        (
          select string_agg(concat_ws(' ', leg->>'account_name', leg->>'institution',
            case when leg->>'is_system' = 'true'
              then coalesce(p_labels->'accounts'->>(leg->>'account_name'), p_labels->>'system') end
          ), ' ' order by ord)
          from jsonb_array_elements(treasury.ledger_page_postings(j.id, j.reversal_of_id, v_owner)) with ordinality as legs(leg, ord)
        )
      )), v_query) > 0)
  ), windowed as materialized (
    select f.* from filtered f
    where p_before_id is null or (f.booking_date, f.created_at, f.id) < (p_before_date, p_before_created_at, p_before_id)
    order by f.booking_date desc, f.created_at desc, f.id desc
    limit v_limit + 1
  ), page as materialized (
    select * from windowed
    order by booking_date desc, created_at desc, id desc
    limit v_limit
  )
  select jsonb_build_object(
    'total', case when p_before_id is null then (select count(*) from filtered) end,
    'next_cursor', case when (select count(*) from windowed) > v_limit then (
      select jsonb_build_object('booking_date', booking_date, 'created_at', created_at, 'id', id)
      from page order by booking_date, created_at, id limit 1
    ) end,
    'entries', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'booking_date', f.booking_date, 'entry_kind', f.entry_kind, 'status', f.status,
        'description', f.description, 'category_slug', f.category_slug, 'source', f.source,
        'reversal_of_id', f.reversal_of_id, 'created_at', f.created_at,
        'is_reversed', exists (
          select 1 from treasury.journal_entries r where r.reversal_of_id = f.id and r.owner_id = v_owner
        ),
        'postings', treasury.ledger_page_postings(f.id, f.reversal_of_id, v_owner)
      ) order by f.booking_date desc, f.created_at desc, f.id desc) from page f
    ), '[]'::jsonb)
  ) into v_page;
  return v_page;
end;
$$;

create or replace function public.treasury_opening_balance_date(p_account_id uuid)
returns date language plpgsql stable security definer set search_path = '' as $$
declare
  v_owner uuid;
  v_date date;
begin
  v_owner := treasury.assert_owner_aal2();
  select j.booking_date into v_date
  from treasury.journal_entries j
  where j.owner_id = v_owner and j.entry_kind = 'opening_balance' and j.status <> 'voided'
    and exists (
      select 1 from treasury.postings p
      where p.journal_entry_id = j.id and p.owner_id = v_owner and p.account_id = p_account_id
    )
    and not exists (
      select 1 from treasury.journal_entries r where r.reversal_of_id = j.id and r.owner_id = v_owner
    )
  order by j.booking_date desc, j.created_at desc, j.id desc
  limit 1;
  return v_date;
end;
$$;

revoke all on function treasury.ledger_search_text(text), treasury.ledger_page_postings(uuid, uuid, uuid)
  from public, anon, authenticated, service_role;
revoke all on function public.treasury_ledger_page(integer, uuid, text, text, text, jsonb, date, timestamptz, uuid),
  public.treasury_opening_balance_date(uuid) from public, anon, authenticated, service_role;
grant execute on function public.treasury_ledger_page(integer, uuid, text, text, text, jsonb, date, timestamptz, uuid),
  public.treasury_opening_balance_date(uuid) to authenticated;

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
      and je.booking_date >= date_trunc('month', (now() at time zone 'America/Bogota')::date)::date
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

commit;
