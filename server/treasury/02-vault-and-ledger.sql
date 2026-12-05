-- CERBERONI: The Inner Sanctum -> The Treasury (Slice 1: The Vault + The Ledger).
-- Append-only double-entry accounting in BIGINT minor units (cents, zero floats).
--
-- Sign convention (strictly enforced across SQL and TypeScript):
--   Debit  = positive (+amount_minor)
--   Credit = negative (-amount_minor)
--   Assets (asset_*)           : debit-normal  (+ = cash owned)
--   Liabilities (liability_*)  : credit-normal (- = debt owed; + = credit balance/overpayment)
--   Expenses (expense)         : debit-normal  (+ = expense incurred)
--   Income (income)            : credit-normal (- = income earned)
--   Equity (equity)            : credit-normal (- = opening equity)
--   Net worth per currency     = SUM(asset_balances) + SUM(liability_balances)
--
-- Apply after server/treasury/01-inner-sanctum-schema.sql.

begin;
set local search_path = '';

-- 1. The Vault + system nominal accounts.
create table if not exists treasury.accounts (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  name text not null check (char_length(trim(name)) between 1 and 120),
  institution text not null check (char_length(trim(institution)) between 1 and 120),
  account_type text not null check (account_type in (
    'asset_bank',
    'asset_wallet',
    'asset_cash',
    'liability_credit_card',
    'liability_loan',
    'income',
    'expense',
    'equity',
    'fx_trading'
  )),
  currency text not null check (currency in ('COP', 'USD', 'EUR')),
  last4 text check (last4 is null or last4 ~ '^\d{4}$'),
  is_gmf_exempt boolean not null default false,
  gmf_regime text not null default 'na' check (gmf_regime in ('exempt_350_uvt', 'bajo_monto_65_uvt', 'taxed', 'na')),
  credit_limit_minor bigint check (credit_limit_minor is null or credit_limit_minor >= 0),
  cutoff_day smallint check (cutoff_day is null or cutoff_day between 1 and 31),
  payment_due_day smallint check (payment_due_day is null or payment_due_day between 1 and 31),
  interest_rate_ea numeric(6,4) check (interest_rate_ea is null or (interest_rate_ea >= 0 and interest_rate_ea <= 2)),
  yield_rate_ea numeric(6,4) check (yield_rate_ea is null or (yield_rate_ea >= 0 and yield_rate_ea <= 2)),
  bre_b_key text check (bre_b_key is null or char_length(trim(bre_b_key)) between 1 and 120),
  is_system boolean not null default false,
  is_archived boolean not null default false,
  created_at timestamptz not null default now(),
  constraint chk_treasury_accounts_gmf_consistent check (is_gmf_exempt = (gmf_regime = 'exempt_350_uvt')),
  constraint uq_treasury_accounts_id_currency unique (id, currency)
);

-- Colombia single-account 350 UVT GMF (4x1000) exemption rule: at most one active real account per owner.
create unique index if not exists uq_treasury_accounts_single_gmf_exempt
  on treasury.accounts (owner_id)
  where (is_gmf_exempt and not is_archived and not is_system);

create unique index if not exists uq_treasury_accounts_system_name_currency
  on treasury.accounts (owner_id, name, currency)
  where (is_system);

create index if not exists idx_treasury_accounts_owner_active
  on treasury.accounts (owner_id, is_system, is_archived);

-- 2. The Ledger headers (append-only journal entries).
create table if not exists treasury.journal_entries (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  booking_date date not null,
  entry_kind text not null check (entry_kind in (
    'expense',
    'income',
    'transfer',
    'card_payment',
    'fee_or_tax',
    'fx_conversion',
    'opening_balance',
    'reversal'
  )),
  status text not null default 'provisional' check (status in ('provisional', 'reconciled', 'voided')),
  description text not null check (char_length(trim(description)) between 1 and 240),
  category_slug text check (category_slug is null or char_length(trim(category_slug)) between 1 and 80),
  source text not null default 'manual' check (source in (
    'manual',
    'xls_import',
    'pdf_import',
    'csv_import',
    'email_worker',
    'ios_sentinel'
  )),
  import_batch_id uuid,
  dedup_fingerprint text check (dedup_fingerprint is null or char_length(dedup_fingerprint) between 1 and 128),
  reversal_of_id uuid references treasury.journal_entries(id) on delete restrict,
  created_at timestamptz not null default now()
);

-- DB-level concurrency-safe guard preventing double reversal of the same entry.
create unique index if not exists uq_treasury_journal_entries_reversal_of
  on treasury.journal_entries (reversal_of_id)
  where (reversal_of_id is not null);

create unique index if not exists uq_treasury_journal_entries_dedup
  on treasury.journal_entries (owner_id, dedup_fingerprint)
  where (dedup_fingerprint is not null);

create index if not exists idx_treasury_journal_entries_owner_date
  on treasury.journal_entries (owner_id, booking_date desc, created_at desc);

create index if not exists idx_treasury_journal_entries_owner_kind_status
  on treasury.journal_entries (owner_id, entry_kind, status);

-- 3. The Ledger legs (append-only double-entry postings).
create table if not exists treasury.postings (
  id bigserial primary key,
  journal_entry_id uuid not null references treasury.journal_entries(id) on delete restrict,
  owner_id uuid not null references auth.users(id) on delete restrict,
  account_id uuid not null,
  currency text not null check (currency in ('COP', 'USD', 'EUR')),
  amount_minor bigint not null check (amount_minor <> 0),
  constraint fk_treasury_postings_account_currency
    foreign key (account_id, currency) references treasury.accounts(id, currency) on delete restrict
);

create index if not exists idx_treasury_postings_entry
  on treasury.postings (journal_entry_id);

create index if not exists idx_treasury_postings_owner_account
  on treasury.postings (owner_id, account_id, currency);

-- 4. Defense-in-depth RLS (RESTRICTIVE + PERMISSIVE, initPlan cached via SELECT wrappers).
alter table treasury.accounts enable row level security;
alter table treasury.journal_entries enable row level security;
alter table treasury.postings enable row level security;

revoke all on treasury.accounts, treasury.journal_entries, treasury.postings from public, anon, authenticated;

drop policy if exists treasury_accounts_restrict_owner_aal2 on treasury.accounts;
create policy treasury_accounts_restrict_owner_aal2
  on treasury.accounts
  as restrictive
  for all
  to authenticated
  using (treasury.is_owner_aal2() and owner_id = (select auth.uid()))
  with check (treasury.is_owner_aal2() and owner_id = (select auth.uid()));

drop policy if exists treasury_accounts_owner_access on treasury.accounts;
create policy treasury_accounts_owner_access
  on treasury.accounts
  as permissive
  for all
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists treasury_entries_restrict_owner_aal2 on treasury.journal_entries;
create policy treasury_entries_restrict_owner_aal2
  on treasury.journal_entries
  as restrictive
  for all
  to authenticated
  using (treasury.is_owner_aal2() and owner_id = (select auth.uid()))
  with check (treasury.is_owner_aal2() and owner_id = (select auth.uid()));

drop policy if exists treasury_entries_owner_access on treasury.journal_entries;
create policy treasury_entries_owner_access
  on treasury.journal_entries
  as permissive
  for all
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists treasury_postings_restrict_owner_aal2 on treasury.postings;
create policy treasury_postings_restrict_owner_aal2
  on treasury.postings
  as restrictive
  for all
  to authenticated
  using (treasury.is_owner_aal2() and owner_id = (select auth.uid()))
  with check (treasury.is_owner_aal2() and owner_id = (select auth.uid()));

drop policy if exists treasury_postings_owner_access on treasury.postings;
create policy treasury_postings_owner_access
  on treasury.postings
  as permissive
  for all
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- 5. Mandatory integrity and append-only immutability triggers.

create or replace function treasury.enforce_postings_balanced()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entry_id uuid := coalesce(new.journal_entry_id, old.journal_entry_id);
  v_unbalanced boolean;
begin
  select exists (
    select 1
    from treasury.postings p
    where p.journal_entry_id = v_entry_id
    group by p.currency
    having coalesce(sum(p.amount_minor), 0)::bigint <> 0
  ) into v_unbalanced;

  if v_unbalanced then
    raise exception 'UNBALANCED_JOURNAL_ENTRY' using errcode = '23514';
  end if;
  return null;
end;
$$;

drop trigger if exists trg_postings_balanced on treasury.postings;
create constraint trigger trg_postings_balanced
  after insert or update or delete on treasury.postings
  deferrable initially deferred
  for each row
  execute function treasury.enforce_postings_balanced();

create or replace function treasury.enforce_entry_has_postings()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_count integer;
begin
  select count(*) into v_count
  from treasury.postings p
  where p.journal_entry_id = new.id;

  if v_count < 2 then
    raise exception 'JOURNAL_ENTRY_MIN_POSTINGS' using errcode = '23514';
  end if;
  return null;
end;
$$;

drop trigger if exists trg_entry_has_postings on treasury.journal_entries;
create constraint trigger trg_entry_has_postings
  after insert on treasury.journal_entries
  deferrable initially deferred
  for each row
  execute function treasury.enforce_entry_has_postings();

-- Strict append-only immutability on journal_entries:
--   - DELETE is unconditionally blocked.
--   - Reconciled or voided entries are completely immutable.
--   - Provisional entries allow only forward-compatible controlled status promotion
--     (provisional -> reconciled | voided) and optional reconciliation metadata updates.
create or replace function treasury.enforce_journal_entry_immutability()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'TREASURY_APPEND_ONLY' using errcode = '42501';
  end if;

  if old.status = 'reconciled' then
    raise exception 'TREASURY_RECONCILED_IMMUTABLE' using errcode = '42501';
  end if;

  if old.status = 'voided' then
    raise exception 'TREASURY_VOIDED_IMMUTABLE' using errcode = '42501';
  end if;

  -- old.status = 'provisional': lock core financial identity fields; allow controlled promotion only.
  if new.id is distinct from old.id
     or new.owner_id is distinct from old.owner_id
     or new.booking_date is distinct from old.booking_date
     or new.entry_kind is distinct from old.entry_kind
     or new.reversal_of_id is distinct from old.reversal_of_id
     or new.created_at is distinct from old.created_at
     or new.status not in ('reconciled', 'voided') then
    raise exception 'TREASURY_PROVISIONAL_MUTATION_FORBIDDEN' using errcode = '42501';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_journal_entries_immutable on treasury.journal_entries;
create trigger trg_journal_entries_immutable
  before update or delete on treasury.journal_entries
  for each row
  execute function treasury.enforce_journal_entry_immutability();

-- Strict append-only immutability on postings: never UPDATE or DELETE postings (use reversals).
create or replace function treasury.enforce_posting_immutability()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  raise exception 'TREASURY_APPEND_ONLY' using errcode = '42501';
end;
$$;

drop trigger if exists trg_postings_immutable on treasury.postings;
create trigger trg_postings_immutable
  before update or delete on treasury.postings
  for each row
  execute function treasury.enforce_posting_immutability();

-- 6. Idempotent per-owner, per-currency system nominal account bootstrap.
create or replace function treasury.ensure_system_accounts(p_owner uuid, p_currency text default 'COP')
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_owner is null or p_currency not in ('COP', 'USD', 'EUR') then
    raise exception 'TREASURY_INVALID_BOOTSTRAP' using errcode = '22023';
  end if;

  insert into treasury.accounts (owner_id, name, institution, account_type, currency, gmf_regime, is_system)
  values
    (p_owner, 'Equity:OpeningBalances', 'System', 'equity', p_currency, 'na', true),
    (p_owner, 'Income:Salary', 'System', 'income', p_currency, 'na', true),
    (p_owner, 'Income:Other', 'System', 'income', p_currency, 'na', true),
    (p_owner, 'Expense:Food', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Transport', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Housing', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Utilities', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Entertainment', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Health', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Shopping', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Subscriptions', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Taxes:GMF', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:FinanceCharges', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'Expense:Other', 'System', 'expense', p_currency, 'na', true),
    (p_owner, 'FX:Trading', 'System', 'fx_trading', p_currency, 'na', true)
  on conflict (owner_id, name, currency) where (is_system) do nothing;
end;
$$;

-- 7. Public RPCs (all SECURITY DEFINER, set search_path = '', first statement assert_owner_aal2()).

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
    'is_archived', ra.is_archived,
    'created_at', ra.created_at,
    'balance_minor', ra.balance_minor,
    'reconciled_minor', ra.reconciled_minor,
    'provisional_minor', ra.provisional_minor
  ) order by ra.is_archived asc, ra.account_type asc, ra.name asc), '[]'::jsonb)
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
        bre_b_key = v_bre_b
    where id = v_id and owner_id = v_owner and not is_system
    returning * into v_existing;

    return jsonb_build_object('id', v_existing.id, 'created', false);
  end if;

  perform treasury.ensure_system_accounts(v_owner, v_currency);

  insert into treasury.accounts (
    owner_id, name, institution, account_type, currency, last4,
    is_gmf_exempt, gmf_regime, credit_limit_minor, cutoff_day, payment_due_day,
    interest_rate_ea, yield_rate_ea, bre_b_key, is_system, is_archived
  )
  values (
    v_owner, v_name, v_institution, v_type, v_currency, v_last4,
    v_gmf_exempt, v_gmf_regime, v_credit_limit, v_cutoff, v_due,
    v_interest, v_yield, v_bre_b, false, false
  )
  returning * into v_existing;

  -- Optional opening balance on creation.
  -- Sign convention:
  --   Assets (positive cash A > 0): Debit Asset (+A), Credit Equity:OpeningBalances (-A).
  --   Liabilities (positive starting debt D > 0): Credit Liability (-D), Debit Equity:OpeningBalances (+D).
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

create or replace function public.treasury_archive_account(
  p_account_id uuid,
  p_archived boolean default true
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
  if p_account_id is null or p_archived is null then
    raise exception 'TREASURY_INVALID_ACCOUNT' using errcode = '22023';
  end if;

  update treasury.accounts
  set is_archived = p_archived,
      is_gmf_exempt = case when p_archived then false else is_gmf_exempt end,
      gmf_regime = case when p_archived and gmf_regime = 'exempt_350_uvt' then 'taxed' else gmf_regime end
  where id = p_account_id and owner_id = v_owner and not is_system
  returning id into v_updated;

  if v_updated is null then
    raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = 'P0002';
  end if;

  return jsonb_build_object('id', v_updated, 'is_archived', p_archived);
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
    'postings', coalesce((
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
    ), '[]'::jsonb)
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

create or replace function public.treasury_record_entry(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_booking_date date;
  v_kind text;
  v_status text;
  v_description text;
  v_category text;
  v_source text;
  v_dedup text;
  v_entry_id uuid;
  v_leg jsonb;
  v_account_id uuid;
  v_sys_name text;
  v_currency text;
  v_amount bigint;
  v_leg_count integer := 0;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object'
     or jsonb_typeof(p_payload->'postings') <> 'array' then
    raise exception 'TREASURY_INVALID_PAYLOAD' using errcode = '22023';
  end if;

  if jsonb_array_length(p_payload->'postings') < 2 or jsonb_array_length(p_payload->'postings') > 16 then
    raise exception 'TREASURY_INVALID_POSTINGS_COUNT' using errcode = '22023';
  end if;

  v_booking_date := case
    when coalesce(p_payload->>'booking_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
    then (p_payload->>'booking_date')::date
    else (now() at time zone 'America/Bogota')::date
  end;
  v_kind := trim(coalesce(p_payload->>'entry_kind', ''));
  v_status := trim(coalesce(p_payload->>'status', 'provisional'));
  v_description := left(trim(coalesce(p_payload->>'description', '')), 240);
  v_category := nullif(left(trim(coalesce(p_payload->>'category_slug', '')), 80), '');
  v_source := trim(coalesce(p_payload->>'source', 'manual'));
  v_dedup := nullif(left(trim(coalesce(p_payload->>'dedup_fingerprint', '')), 128), '');

  if v_kind not in ('expense', 'income', 'transfer', 'card_payment', 'fee_or_tax', 'fx_conversion', 'opening_balance')
     or v_status not in ('provisional', 'reconciled')
     or v_description = ''
     or v_source not in ('manual', 'xls_import', 'pdf_import', 'csv_import', 'email_worker', 'ios_sentinel') then
    raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
  end if;

  insert into treasury.journal_entries (
    owner_id, booking_date, entry_kind, status, description, category_slug, source, dedup_fingerprint
  )
  values (
    v_owner, v_booking_date, v_kind, v_status, v_description, v_category, v_source, v_dedup
  )
  returning id into v_entry_id;

  for v_leg in select value from jsonb_array_elements(p_payload->'postings') loop
    v_currency := upper(trim(coalesce(v_leg->>'currency', '')));
    if v_currency not in ('COP', 'USD', 'EUR') then
      raise exception 'TREASURY_INVALID_CURRENCY' using errcode = '22023';
    end if;

    if jsonb_typeof(v_leg->'amount_minor') <> 'number' then
      raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
    end if;
    v_amount := (v_leg->>'amount_minor')::bigint;
    if v_amount = 0 then
      raise exception 'TREASURY_ZERO_AMOUNT' using errcode = '22023';
    end if;

    v_sys_name := nullif(trim(coalesce(v_leg->>'system_account_name', '')), '');
    if v_sys_name is not null then
      perform treasury.ensure_system_accounts(v_owner, v_currency);
      select a.id into v_account_id
      from treasury.accounts a
      where a.owner_id = v_owner
        and a.is_system
        and a.name = v_sys_name
        and a.currency = v_currency;
      if v_account_id is null then
        raise exception 'TREASURY_SYSTEM_ACCOUNT_NOT_FOUND' using errcode = '22023';
      end if;
    else
      v_account_id := (v_leg->>'account_id')::uuid;
      if not exists (
        select 1 from treasury.accounts a
        where a.id = v_account_id
          and a.owner_id = v_owner
          and a.currency = v_currency
          and not a.is_archived
      ) then
        raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
      end if;
    end if;

    insert into treasury.postings (journal_entry_id, owner_id, account_id, currency, amount_minor)
    values (v_entry_id, v_owner, v_account_id, v_currency, v_amount);

    v_leg_count := v_leg_count + 1;
  end loop;

  if v_leg_count < 2 then
    raise exception 'JOURNAL_ENTRY_MIN_POSTINGS' using errcode = '23514';
  end if;

  return jsonb_build_object('id', v_entry_id, 'postings_count', v_leg_count);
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

-- 8. Least-privilege function grants.
revoke all on function
  treasury.enforce_postings_balanced(),
  treasury.enforce_entry_has_postings(),
  treasury.enforce_journal_entry_immutability(),
  treasury.enforce_posting_immutability(),
  treasury.ensure_system_accounts(uuid, text)
  from public, anon, authenticated, service_role;

revoke all on function
  public.treasury_vault_overview(),
  public.treasury_save_account(jsonb),
  public.treasury_archive_account(uuid, boolean),
  public.treasury_ledger_list(integer, integer, uuid, text, text, text),
  public.treasury_record_entry(jsonb),
  public.treasury_reverse_entry(uuid, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_vault_overview(),
  public.treasury_save_account(jsonb),
  public.treasury_archive_account(uuid, boolean),
  public.treasury_ledger_list(integer, integer, uuid, text, text, text),
  public.treasury_record_entry(jsonb),
  public.treasury_reverse_entry(uuid, text)
  to authenticated;

commit;
