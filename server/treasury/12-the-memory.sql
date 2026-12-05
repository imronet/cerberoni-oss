-- CERBERONI: The Inner Sanctum -> The Treasury (Slice 4: The Memory).
-- Adds private recurring commitments, monthly occurrences, shared-expense participant sub-ledgers,
-- informal obligations (IOUs), credit-card installment plans, sinking funds, hidden bridge system
-- accounts (Asset:InformalReceivables / Liability:InformalPayables), and 1-hop AAL2 atomic RPCs.
-- Apply after server/treasury/11-recategorizer-and-rules.sql. Keep treasury excluded from PostgREST.

begin;
set local search_path = '';

-- 1. Extend system account types for hidden bridge accounts (strictly excluded from Vault & liquid_cash_minor).
do $$
begin
  alter table treasury.accounts
    drop constraint if exists accounts_account_type_check;
  alter table treasury.accounts
    add constraint accounts_account_type_check check (account_type in (
      'asset_bank',
      'asset_wallet',
      'asset_cash',
      'asset_receivable',
      'liability_credit_card',
      'liability_loan',
      'liability_payable',
      'income',
      'expense',
      'equity',
      'fx_trading'
    ));
end;
$$;

-- Keep treasury.ensure_system_accounts idempotent and provision hidden bridge accounts per owner/currency.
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
    (p_owner, 'FX:Trading', 'System', 'fx_trading', p_currency, 'na', true),
    (p_owner, 'Asset:InformalReceivables', 'System', 'asset_receivable', p_currency, 'na', true),
    (p_owner, 'Liability:InformalPayables', 'System', 'liability_payable', p_currency, 'na', true)
  on conflict (owner_id, name, currency) where (is_system) do nothing;
end;
$$;

-- Helper: true only if journal_entry exists for owner, is not voided, is not a reversal,
-- and has not been reversed by a non-voided reversal entry.
create or replace function treasury.is_entry_active(p_owner uuid, p_entry_id uuid)
returns boolean
language sql
stable
set search_path = ''
as $$
  select exists (
    select 1
    from treasury.journal_entries je
    where je.id = p_entry_id
      and je.owner_id = p_owner
      and je.status <> 'voided'
      and je.entry_kind <> 'reversal'
      and not exists (
        select 1
        from treasury.journal_entries rev
        where rev.reversal_of_id = je.id
          and rev.owner_id = p_owner
          and rev.status <> 'voided'
      )
  );
$$;

-- Helper: deterministic share calculation in BIGINT minor units (half-up rounding for bps, minimum 1).
create or replace function treasury.compute_share_minor(
  p_base_minor bigint,
  p_share_mode text,
  p_share_value bigint
)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case
    when p_share_mode = 'fixed_minor' then greatest(1::bigint, p_share_value)
    when p_share_mode = 'bps' then greatest(1::bigint, trunc(((p_base_minor::numeric * p_share_value::numeric) + 5000::numeric) / 10000::numeric)::bigint)
    else null
  end;
$$;

-- Helper: clamp a recurring due_day (1..31) cleanly into a target period_month (e.g., 31 -> Feb 28/29).
create or replace function treasury.clamp_month_due_date(p_period_month date, p_due_day smallint)
returns date
language sql
immutable
set search_path = ''
as $$
  select (
    date_trunc('month', p_period_month)::date
    + (
      least(
        greatest(1, coalesce(p_due_day::integer, 1)),
        extract(day from (date_trunc('month', p_period_month) + interval '1 month - 1 day'))::integer
      ) - 1
    )
  );
$$;

-- 2. Private Memory tables (all BIGINT minor units, zero floats, RLS RESTRICTIVE + PERMISSIVE).

create table if not exists treasury.recurring_commitments (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  kind text not null default 'fixed' check (kind in ('fixed', 'estimated')),
  expected_amount_minor bigint not null check (expected_amount_minor > 0),
  currency text not null default 'COP' check (currency in ('COP', 'USD', 'EUR')),
  due_day smallint not null check (due_day between 1 and 31),
  default_account_id uuid,
  category_account_id uuid,
  is_shared boolean not null default false,
  fx_tolerance_bps integer not null default 500 check (fx_tolerance_bps between 0 and 5000),
  match_keywords text check (match_keywords is null or char_length(btrim(match_keywords)) between 1 and 240),
  active boolean not null default true,
  notes text check (notes is null or char_length(btrim(notes)) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fk_treasury_commitments_default_account
    foreign key (owner_id, default_account_id)
    references treasury.accounts(owner_id, id) on delete restrict,
  constraint fk_treasury_commitments_category_account
    foreign key (owner_id, category_account_id)
    references treasury.accounts(owner_id, id) on delete restrict
);

create index if not exists idx_treasury_recurring_commitments_owner_active
  on treasury.recurring_commitments (owner_id, active, due_day asc, name asc);

create table if not exists treasury.commitment_occurrences (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  commitment_id uuid not null references treasury.recurring_commitments(id) on delete cascade,
  period_month date not null check (extract(day from period_month) = 1),
  due_date date not null,
  expected_amount_minor bigint not null check (expected_amount_minor > 0),
  actual_amount_minor bigint check (actual_amount_minor is null or actual_amount_minor > 0),
  currency text not null check (currency in ('COP', 'USD', 'EUR')),
  status text not null default 'pending' check (status in ('pending', 'paid', 'skipped')),
  journal_entry_id uuid references treasury.journal_entries(id) on delete restrict,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_treasury_commitment_occurrences_period unique (owner_id, commitment_id, period_month)
);

create index if not exists idx_treasury_commitment_occurrences_owner_period
  on treasury.commitment_occurrences (owner_id, period_month, status, due_date asc);

create table if not exists treasury.shared_participants (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  commitment_id uuid not null references treasury.recurring_commitments(id) on delete cascade,
  participant_name text not null check (char_length(btrim(participant_name)) between 1 and 80),
  share_mode text not null check (share_mode in ('fixed_minor', 'bps')),
  share_value bigint not null check (
    (share_mode = 'fixed_minor' and share_value > 0)
    or (share_mode = 'bps' and share_value between 1 and 10000)
  ),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_treasury_shared_participants_commitment
  on treasury.shared_participants (owner_id, commitment_id, active);

create table if not exists treasury.shared_participant_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  occurrence_id uuid not null references treasury.commitment_occurrences(id) on delete cascade,
  participant_id uuid not null references treasury.shared_participants(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'pending_fx', 'paid', 'prepaid', 'overdue', 'waived')),
  source_currency text not null check (source_currency in ('COP', 'USD', 'EUR')),
  source_amount_minor bigint check (source_amount_minor is null or source_amount_minor > 0),
  expected_cop_minor bigint check (expected_cop_minor is null or expected_cop_minor > 0),
  settled_cop_minor bigint check (settled_cop_minor is null or settled_cop_minor > 0),
  settled_journal_entry_id uuid references treasury.journal_entries(id) on delete restrict,
  settled_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint uq_treasury_shared_participant_shares unique (owner_id, occurrence_id, participant_id)
);

create index if not exists idx_treasury_shared_participant_shares_occurrence
  on treasury.shared_participant_shares (owner_id, occurrence_id, status);

create table if not exists treasury.informal_obligations (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  direction text not null check (direction in ('i_owe', 'owed_to_me')),
  counterparty text not null check (char_length(btrim(counterparty)) between 1 and 120),
  description text not null check (char_length(btrim(description)) between 1 and 240),
  currency text not null default 'COP' check (currency in ('COP', 'USD', 'EUR')),
  principal_minor bigint not null check (principal_minor > 0),
  remaining_minor bigint not null check (remaining_minor >= 0 and remaining_minor <= principal_minor),
  due_date date,
  status text not null default 'open' check (status in ('open', 'partial', 'settled', 'forgiven')),
  opening_journal_entry_id uuid references treasury.journal_entries(id) on delete restrict,
  notes text check (notes is null or char_length(btrim(notes)) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_treasury_informal_obligations_owner_status
  on treasury.informal_obligations (owner_id, direction, status, currency);

create table if not exists treasury.installment_plans (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  account_id uuid not null,
  merchant text not null check (char_length(btrim(merchant)) between 1 and 120),
  currency text not null default 'COP' check (currency in ('COP', 'USD', 'EUR')),
  total_amount_minor bigint not null check (total_amount_minor > 0),
  installment_count integer not null check (installment_count between 1 and 72),
  paid_installments integer not null default 0 check (paid_installments >= 0 and paid_installments <= installment_count),
  monthly_amount_minor bigint not null check (monthly_amount_minor > 0),
  start_month date not null check (extract(day from start_month) = 1),
  status text not null default 'active' check (status in ('active', 'paid_off', 'cancelled')),
  notes text check (notes is null or char_length(btrim(notes)) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fk_treasury_installment_plans_account
    foreign key (owner_id, account_id)
    references treasury.accounts(owner_id, id) on delete restrict
);

create index if not exists idx_treasury_installment_plans_owner_status
  on treasury.installment_plans (owner_id, status, start_month desc);

create table if not exists treasury.sinking_funds (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  name text not null check (char_length(btrim(name)) between 1 and 120),
  currency text not null default 'COP' check (currency in ('COP', 'USD', 'EUR')),
  target_minor bigint not null check (target_minor > 0),
  allocated_minor bigint not null default 0 check (allocated_minor >= 0),
  target_date date,
  priority integer not null default 100 check (priority between 1 and 10000),
  archived boolean not null default false,
  notes text check (notes is null or char_length(btrim(notes)) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_treasury_sinking_funds_owner_active
  on treasury.sinking_funds (owner_id, archived, priority asc, name asc);

-- 3. Strict least-privilege table grants and defense-in-depth RLS (RESTRICTIVE + PERMISSIVE).
do $$
declare
  v_table text;
begin
  foreach v_table in array array[
    'recurring_commitments',
    'commitment_occurrences',
    'shared_participants',
    'shared_participant_shares',
    'informal_obligations',
    'installment_plans',
    'sinking_funds'
  ] loop
    execute format('alter table treasury.%I enable row level security', v_table);
    execute format('revoke all on treasury.%I from public, anon, authenticated, service_role', v_table);

    execute format('drop policy if exists treasury_%s_restrict_owner_aal2 on treasury.%I', v_table, v_table);
    execute format(
      'create policy treasury_%s_restrict_owner_aal2 on treasury.%I as restrictive for all to authenticated using (owner_id = (select auth.uid()) and treasury.is_owner_aal2()) with check (owner_id = (select auth.uid()) and treasury.is_owner_aal2())',
      v_table, v_table
    );

    execute format('drop policy if exists treasury_%s_owner_access on treasury.%I', v_table, v_table);
    execute format(
      'create policy treasury_%s_owner_access on treasury.%I as permissive for all to authenticated using (owner_id = (select auth.uid())) with check (owner_id = (select auth.uid()))',
      v_table, v_table
    );
  end loop;
end;
$$;

-- 4. Internal helper: sync shared_participant_shares for a single occurrence cleanly.
create or replace function treasury.sync_occurrence_shares(
  p_owner uuid,
  p_occurrence_id uuid,
  p_final_cop_total_minor bigint default null
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  v_occ treasury.commitment_occurrences%rowtype;
  v_comm treasury.recurring_commitments%rowtype;
  v_base_minor bigint;
  v_part record;
  v_source_share bigint;
  v_expected_cop bigint;
  v_target_status text;
  v_existing treasury.shared_participant_shares%rowtype;
begin
  select * into v_occ
  from treasury.commitment_occurrences o
  where o.id = p_occurrence_id and o.owner_id = p_owner;
  if not found then
    return;
  end if;

  select * into v_comm
  from treasury.recurring_commitments c
  where c.id = v_occ.commitment_id and c.owner_id = p_owner;
  if not found or not v_comm.is_shared then
    return;
  end if;

  v_base_minor := coalesce(v_occ.actual_amount_minor, v_occ.expected_amount_minor);

  for v_part in
    select *
    from treasury.shared_participants sp
    where sp.owner_id = p_owner
      and sp.commitment_id = v_comm.id
      and sp.active
    order by sp.created_at asc, sp.id asc
  loop
    v_source_share := treasury.compute_share_minor(v_base_minor, v_part.share_mode, v_part.share_value);

    if v_occ.currency = 'COP' then
      v_expected_cop := v_source_share;
      v_target_status := 'pending';
    elsif p_final_cop_total_minor is not null and p_final_cop_total_minor > 0 then
      if v_part.share_mode = 'bps' then
        v_expected_cop := treasury.compute_share_minor(p_final_cop_total_minor, 'bps', v_part.share_value);
      else
        v_expected_cop := greatest(
          1::bigint,
          trunc(((p_final_cop_total_minor::numeric * v_source_share::numeric) + (v_base_minor::numeric / 2::numeric)) / v_base_minor::numeric)::bigint
        );
      end if;
      v_target_status := 'pending';
    else
      v_expected_cop := null;
      v_target_status := 'pending_fx';
    end if;

    select * into v_existing
    from treasury.shared_participant_shares s
    where s.owner_id = p_owner
      and s.occurrence_id = v_occ.id
      and s.participant_id = v_part.id;

    if not found then
      insert into treasury.shared_participant_shares (
        owner_id, occurrence_id, participant_id, status,
        source_currency, source_amount_minor, expected_cop_minor
      )
      values (
        p_owner, v_occ.id, v_part.id, v_target_status,
        v_occ.currency, v_source_share, v_expected_cop
      );
    elsif v_existing.status in ('pending', 'pending_fx') then
      if v_existing.status = 'pending' and v_existing.expected_cop_minor is not null and v_occ.currency <> 'COP' and p_final_cop_total_minor is null then
        -- Preserve already-resolved COP expectation on foreign-currency share during idempotent overview sync.
        update treasury.shared_participant_shares
        set source_currency = v_occ.currency,
            source_amount_minor = v_source_share,
            updated_at = now()
        where id = v_existing.id
          and owner_id = p_owner;
      else
        update treasury.shared_participant_shares
        set status = v_target_status,
            source_currency = v_occ.currency,
            source_amount_minor = v_source_share,
            expected_cop_minor = coalesce(v_expected_cop, case when v_target_status = 'pending_fx' then null else expected_cop_minor end),
            updated_at = now()
        where id = v_existing.id
          and owner_id = p_owner;
      end if;
    end if;
  end loop;
end;
$$;

-- 5. Public 1-hop AAL2 RPCs (all SECURITY DEFINER, set search_path = '', assert_owner_aal2() first).

create or replace function public.treasury_memory_overview(p_period_month date default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_period_month date := date_trunc('month', coalesce(p_period_month, (now() at time zone 'America/Bogota')::date))::date;
  v_occ_id uuid;
  v_summary_by_currency jsonb;
  v_primary_summary jsonb;
  v_commitments jsonb;
  v_ious jsonb;
  v_installments jsonb;
  v_funds jsonb;
begin
  v_owner := treasury.assert_owner_aal2();
  perform treasury.ensure_system_accounts(v_owner, 'COP');

  -- Idempotently materialize monthly occurrences for active commitments.
  insert into treasury.commitment_occurrences (
    owner_id, commitment_id, period_month, due_date, expected_amount_minor, currency, status
  )
  select
    v_owner,
    c.id,
    v_period_month,
    treasury.clamp_month_due_date(v_period_month, c.due_day),
    c.expected_amount_minor,
    c.currency,
    'pending'
  from treasury.recurring_commitments c
  where c.owner_id = v_owner
    and c.active
  on conflict (owner_id, commitment_id, period_month) do nothing;

  -- Idempotently materialize shared participant shares for this period's shared occurrences.
  for v_occ_id in
    select o.id
    from treasury.commitment_occurrences o
    join treasury.recurring_commitments c on c.id = o.commitment_id and c.owner_id = v_owner
    where o.owner_id = v_owner
      and o.period_month = v_period_month
      and c.is_shared
      and c.active
  loop
    perform treasury.sync_occurrence_shares(v_owner, v_occ_id, null);
  end loop;

  -- Compute per-currency Real Free Liquidity summary (strictly ignoring voided/reversed entries and hidden system accounts).
  with liquid_cash as (
    select
      a.currency,
      coalesce(sum(p.amount_minor) filter (where je.status <> 'voided'), 0)::bigint as liquid_cash_minor
    from treasury.accounts a
    left join treasury.postings p on p.account_id = a.id and p.owner_id = v_owner
    left join treasury.journal_entries je on je.id = p.journal_entry_id and je.owner_id = v_owner
    where a.owner_id = v_owner
      and not a.is_system
      and not a.is_archived
      and a.account_type in ('asset_bank', 'asset_wallet', 'asset_cash')
    group by a.currency
  ),
  sinking as (
    select
      sf.currency,
      coalesce(sum(sf.allocated_minor), 0)::bigint as reserved_sinking_funds_minor
    from treasury.sinking_funds sf
    where sf.owner_id = v_owner
      and not sf.archived
    group by sf.currency
  ),
  effective_occurrences as (
    select
      o.id,
      o.currency,
      o.expected_amount_minor,
      case
        when o.status = 'paid' and o.journal_entry_id is not null and not treasury.is_entry_active(v_owner, o.journal_entry_id)
        then 'pending'
        else o.status
      end as effective_status
    from treasury.commitment_occurrences o
    join treasury.recurring_commitments c on c.id = o.commitment_id and c.owner_id = v_owner
    where o.owner_id = v_owner
      and o.period_month = v_period_month
      and c.active
  ),
  pending_commitments as (
    select
      eo.currency,
      coalesce(sum(eo.expected_amount_minor), 0)::bigint as pending_commitments_minor
    from effective_occurrences eo
    where eo.effective_status = 'pending'
    group by eo.currency
  ),
  pending_installments as (
    select
      ip.currency,
      coalesce(sum(ip.monthly_amount_minor), 0)::bigint as pending_installments_minor
    from treasury.installment_plans ip
    where ip.owner_id = v_owner
      and ip.status = 'active'
      and ip.paid_installments < ip.installment_count
    group by ip.currency
  ),
  ious_agg as (
    select
      io.currency,
      coalesce(sum(io.remaining_minor) filter (where io.direction = 'i_owe'), 0)::bigint as i_owe_open_minor,
      coalesce(sum(io.remaining_minor) filter (where io.direction = 'owed_to_me'), 0)::bigint as owed_to_me_open_minor
    from treasury.informal_obligations io
    where io.owner_id = v_owner
      and io.status in ('open', 'partial')
    group by io.currency
  ),
  effective_shares as (
    select
      s.source_currency,
      s.source_amount_minor,
      s.expected_cop_minor,
      case
        when s.status in ('paid', 'prepaid') and s.settled_journal_entry_id is not null and not treasury.is_entry_active(v_owner, s.settled_journal_entry_id)
        then case when s.source_currency <> 'COP' and s.expected_cop_minor is null then 'pending_fx' else 'pending' end
        else s.status
      end as effective_status
    from treasury.shared_participant_shares s
    join treasury.commitment_occurrences o on o.id = s.occurrence_id and o.owner_id = v_owner
    join treasury.recurring_commitments c on c.id = o.commitment_id and c.owner_id = v_owner
    where s.owner_id = v_owner
      and o.period_month = v_period_month
      and c.active
  ),
  pending_shared as (
    select
      'COP'::text as currency,
      coalesce(sum(es.expected_cop_minor), 0)::bigint as pending_shared_receivables_minor
    from effective_shares es
    where es.effective_status in ('pending', 'overdue')
      and es.expected_cop_minor is not null
    union all
    select
      es.source_currency as currency,
      coalesce(sum(es.source_amount_minor), 0)::bigint as pending_shared_receivables_minor
    from effective_shares es
    where es.effective_status in ('pending', 'pending_fx', 'overdue')
      and es.source_currency <> 'COP'
      and es.expected_cop_minor is null
    group by es.source_currency
  ),
  pending_shared_merged as (
    select currency, coalesce(sum(pending_shared_receivables_minor), 0)::bigint as pending_shared_receivables_minor
    from pending_shared
    group by currency
  ),
  currencies as (
    select 'COP'::text as currency
    union select currency from liquid_cash
    union select currency from sinking
    union select currency from pending_commitments
    union select currency from pending_installments
    union select currency from ious_agg
    union select currency from pending_shared_merged
  ),
  combined as (
    select
      cur.currency,
      coalesce(lc.liquid_cash_minor, 0)::bigint as liquid_cash_minor,
      coalesce(sf.reserved_sinking_funds_minor, 0)::bigint as reserved_sinking_funds_minor,
      coalesce(pc.pending_commitments_minor, 0)::bigint as pending_commitments_minor,
      coalesce(pi.pending_installments_minor, 0)::bigint as pending_installments_minor,
      coalesce(ia.i_owe_open_minor, 0)::bigint as i_owe_open_minor,
      coalesce(ia.owed_to_me_open_minor, 0)::bigint as owed_to_me_open_minor,
      coalesce(ps.pending_shared_receivables_minor, 0)::bigint as pending_shared_receivables_minor
    from currencies cur
    left join liquid_cash lc on lc.currency = cur.currency
    left join sinking sf on sf.currency = cur.currency
    left join pending_commitments pc on pc.currency = cur.currency
    left join pending_installments pi on pi.currency = cur.currency
    left join ious_agg ia on ia.currency = cur.currency
    left join pending_shared_merged ps on ps.currency = cur.currency
  )
  select coalesce(jsonb_agg(jsonb_build_object(
    'currency', cb.currency,
    'liquid_cash_minor', cb.liquid_cash_minor,
    'reserved_sinking_funds_minor', cb.reserved_sinking_funds_minor,
    'pending_commitments_minor', cb.pending_commitments_minor,
    'pending_installments_minor', cb.pending_installments_minor,
    'i_owe_open_minor', cb.i_owe_open_minor,
    'owed_to_me_open_minor', cb.owed_to_me_open_minor,
    'pending_shared_receivables_minor', cb.pending_shared_receivables_minor,
    'unallocated_liquid_cash_minor', (
      cb.liquid_cash_minor
      - cb.reserved_sinking_funds_minor
      - cb.pending_commitments_minor
      - cb.i_owe_open_minor
    )::bigint
  ) order by case cb.currency when 'COP' then 1 when 'USD' then 2 else 3 end), '[]'::jsonb)
  into v_summary_by_currency
  from combined cb;

  select elem into v_primary_summary
  from jsonb_array_elements(v_summary_by_currency) elem
  where elem->>'currency' = 'COP'
  limit 1;

  -- Commitments with current-period occurrence, participants, and shares.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id,
    'name', c.name,
    'kind', c.kind,
    'expected_amount_minor', c.expected_amount_minor,
    'currency', c.currency,
    'due_day', c.due_day,
    'default_account_id', c.default_account_id,
    'default_account_name', da.name,
    'category_account_id', c.category_account_id,
    'category_account_name', ca.name,
    'category_slug', case when ca.name is not null then treasury.category_slug_for_account(ca.name) else null end,
    'is_shared', c.is_shared,
    'fx_tolerance_bps', c.fx_tolerance_bps,
    'match_keywords', c.match_keywords,
    'active', c.active,
    'notes', c.notes,
    'created_at', c.created_at,
    'updated_at', c.updated_at,
    'participants', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', sp.id,
        'participant_name', sp.participant_name,
        'share_mode', sp.share_mode,
        'share_value', sp.share_value,
        'active', sp.active
      ) order by sp.created_at asc, sp.id asc)
      from treasury.shared_participants sp
      where sp.owner_id = v_owner and sp.commitment_id = c.id and sp.active
    ), '[]'::jsonb),
    'occurrence', case when o.id is not null then jsonb_build_object(
      'id', o.id,
      'period_month', o.period_month,
      'due_date', o.due_date,
      'expected_amount_minor', o.expected_amount_minor,
      'actual_amount_minor', o.actual_amount_minor,
      'currency', o.currency,
      'status', case
        when o.status = 'paid' and o.journal_entry_id is not null and not treasury.is_entry_active(v_owner, o.journal_entry_id)
        then 'pending'
        else o.status
      end,
      'journal_entry_id', case
        when o.journal_entry_id is not null and treasury.is_entry_active(v_owner, o.journal_entry_id)
        then o.journal_entry_id
        else null
      end,
      'shares', coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', s.id,
          'participant_id', s.participant_id,
          'participant_name', sp.participant_name,
          'share_mode', sp.share_mode,
          'share_value', sp.share_value,
          'status', case
            when s.status in ('paid', 'prepaid') and s.settled_journal_entry_id is not null and not treasury.is_entry_active(v_owner, s.settled_journal_entry_id)
            then case when s.source_currency <> 'COP' and s.expected_cop_minor is null then 'pending_fx' else 'pending' end
            else s.status
          end,
          'source_currency', s.source_currency,
          'source_amount_minor', s.source_amount_minor,
          'expected_cop_minor', s.expected_cop_minor,
          'settled_cop_minor', case
            when s.settled_journal_entry_id is not null and not treasury.is_entry_active(v_owner, s.settled_journal_entry_id)
            then null
            else s.settled_cop_minor
          end,
          'settled_journal_entry_id', case
            when s.settled_journal_entry_id is not null and treasury.is_entry_active(v_owner, s.settled_journal_entry_id)
            then s.settled_journal_entry_id
            else null
          end,
          'settled_at', s.settled_at
        ) order by sp.created_at asc, sp.id asc)
        from treasury.shared_participant_shares s
        join treasury.shared_participants sp on sp.id = s.participant_id and sp.owner_id = v_owner
        where s.owner_id = v_owner and s.occurrence_id = o.id
      ), '[]'::jsonb)
    ) else null end
  ) order by c.active desc, c.due_day asc, c.name asc), '[]'::jsonb)
  into v_commitments
  from treasury.recurring_commitments c
  left join treasury.accounts da on da.id = c.default_account_id and da.owner_id = v_owner
  left join treasury.accounts ca on ca.id = c.category_account_id and ca.owner_id = v_owner
  left join treasury.commitment_occurrences o
    on o.commitment_id = c.id and o.owner_id = v_owner and o.period_month = v_period_month
  where c.owner_id = v_owner
    and (c.active or o.id is not null);

  -- Informal obligations (IOUs).
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', io.id,
    'direction', io.direction,
    'counterparty', io.counterparty,
    'description', io.description,
    'currency', io.currency,
    'principal_minor', io.principal_minor,
    'remaining_minor', io.remaining_minor,
    'due_date', io.due_date,
    'status', io.status,
    'opening_journal_entry_id', case
      when io.opening_journal_entry_id is not null and treasury.is_entry_active(v_owner, io.opening_journal_entry_id)
      then io.opening_journal_entry_id
      else null
    end,
    'notes', io.notes,
    'created_at', io.created_at,
    'updated_at', io.updated_at
  ) order by
    case when io.status in ('open', 'partial') then 0 else 1 end asc,
    io.due_date asc nulls last,
    io.created_at desc), '[]'::jsonb)
  into v_ious
  from treasury.informal_obligations io
  where io.owner_id = v_owner;

  -- Installment plans.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', ip.id,
    'account_id', ip.account_id,
    'account_name', a.name,
    'institution', a.institution,
    'merchant', ip.merchant,
    'currency', ip.currency,
    'total_amount_minor', ip.total_amount_minor,
    'installment_count', ip.installment_count,
    'paid_installments', ip.paid_installments,
    'monthly_amount_minor', ip.monthly_amount_minor,
    'start_month', ip.start_month,
    'status', ip.status,
    'notes', ip.notes,
    'created_at', ip.created_at,
    'updated_at', ip.updated_at
  ) order by
    case ip.status when 'active' then 0 when 'paid_off' then 1 else 2 end asc,
    ip.start_month desc,
    ip.merchant asc), '[]'::jsonb)
  into v_installments
  from treasury.installment_plans ip
  join treasury.accounts a on a.id = ip.account_id and a.owner_id = v_owner
  where ip.owner_id = v_owner;

  -- Sinking funds.
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', sf.id,
    'name', sf.name,
    'currency', sf.currency,
    'target_minor', sf.target_minor,
    'allocated_minor', sf.allocated_minor,
    'target_date', sf.target_date,
    'priority', sf.priority,
    'archived', sf.archived,
    'notes', sf.notes,
    'created_at', sf.created_at,
    'updated_at', sf.updated_at
  ) order by sf.archived asc, sf.priority asc, sf.name asc), '[]'::jsonb)
  into v_funds
  from treasury.sinking_funds sf
  where sf.owner_id = v_owner;

  return jsonb_build_object(
    'period_month', v_period_month,
    'summary', v_primary_summary,
    'summary_by_currency', v_summary_by_currency,
    'commitments', v_commitments,
    'informal_obligations', v_ious,
    'installment_plans', v_installments,
    'sinking_funds', v_funds
  );
end;
$$;

create or replace function public.treasury_memory_save_commitment(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_name text;
  v_kind text;
  v_expected_minor bigint;
  v_currency text;
  v_due_day smallint;
  v_default_account_id uuid;
  v_category_account_id uuid;
  v_is_shared boolean;
  v_fx_tolerance_bps integer;
  v_match_keywords text;
  v_active boolean;
  v_notes text;
  v_saved treasury.recurring_commitments%rowtype;
  v_created boolean := false;
  v_part jsonb;
  v_part_id uuid;
  v_part_name text;
  v_share_mode text;
  v_share_value bigint;
  v_bps_total bigint := 0;
  v_kept_ids uuid[] := '{}'::uuid[];
  v_current_month date := date_trunc('month', (now() at time zone 'America/Bogota')::date)::date;
  v_occ_id uuid;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_COMMITMENT' using errcode = '22023';
  end if;

  if p_payload ? 'id' and jsonb_typeof(p_payload->'id') <> 'null' and btrim(coalesce(p_payload->>'id', '')) <> '' then
    if jsonb_typeof(p_payload->'id') <> 'string'
       or btrim(p_payload->>'id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'TREASURY_INVALID_COMMITMENT' using errcode = '22023';
    end if;
    v_id := btrim(p_payload->>'id')::uuid;
  end if;

  v_name := treasury.clean_label_text(p_payload->>'name', 120);
  v_kind := lower(btrim(coalesce(p_payload->>'kind', 'fixed')));
  v_currency := upper(btrim(coalesce(p_payload->>'currency', 'COP')));

  if v_name is null
     or v_kind not in ('fixed', 'estimated')
     or v_currency not in ('COP', 'USD', 'EUR')
     or jsonb_typeof(p_payload->'expected_amount_minor') is distinct from 'number'
     or jsonb_typeof(p_payload->'due_day') is distinct from 'number' then
    raise exception 'TREASURY_INVALID_COMMITMENT' using errcode = '22023';
  end if;

  v_expected_minor := (p_payload->>'expected_amount_minor')::bigint;
  v_due_day := (p_payload->>'due_day')::smallint;

  if v_expected_minor <= 0 or v_due_day not between 1 and 31 then
    raise exception 'TREASURY_INVALID_COMMITMENT' using errcode = '22023';
  end if;

  v_is_shared := coalesce((p_payload->>'is_shared')::boolean, false);
  v_active := coalesce((p_payload->>'active')::boolean, true);
  v_fx_tolerance_bps := case
    when p_payload ? 'fx_tolerance_bps' and jsonb_typeof(p_payload->'fx_tolerance_bps') = 'number'
    then (p_payload->>'fx_tolerance_bps')::integer
    else 500
  end;
  if v_fx_tolerance_bps not between 0 and 5000 then
    raise exception 'TREASURY_INVALID_COMMITMENT' using errcode = '22023';
  end if;

  v_match_keywords := case
    when p_payload ? 'match_keywords' and jsonb_typeof(p_payload->'match_keywords') = 'string' and btrim(p_payload->>'match_keywords') <> ''
    then treasury.clean_label_text(p_payload->>'match_keywords', 240)
    else null
  end;

  v_notes := case
    when p_payload ? 'notes' and jsonb_typeof(p_payload->'notes') = 'string' and btrim(p_payload->>'notes') <> ''
    then left(btrim(p_payload->>'notes'), 500)
    else null
  end;

  if p_payload ? 'default_account_id' and jsonb_typeof(p_payload->'default_account_id') = 'string' and btrim(p_payload->>'default_account_id') <> '' then
    v_default_account_id := btrim(p_payload->>'default_account_id')::uuid;
    if not exists (
      select 1 from treasury.accounts a
      where a.id = v_default_account_id
        and a.owner_id = v_owner
        and not a.is_system
        and not a.is_archived
    ) then
      raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
    end if;
  end if;

  if p_payload ? 'category_account_id' and jsonb_typeof(p_payload->'category_account_id') = 'string' and btrim(p_payload->>'category_account_id') <> '' then
    v_category_account_id := btrim(p_payload->>'category_account_id')::uuid;
    if not exists (
      select 1 from treasury.accounts a
      where a.id = v_category_account_id
        and a.owner_id = v_owner
        and a.account_type = 'expense'
        and not a.is_archived
    ) then
      raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
    end if;
  end if;

  if v_id is not null then
    update treasury.recurring_commitments
    set name = v_name,
        kind = v_kind,
        expected_amount_minor = v_expected_minor,
        currency = v_currency,
        due_day = v_due_day,
        default_account_id = v_default_account_id,
        category_account_id = v_category_account_id,
        is_shared = v_is_shared,
        fx_tolerance_bps = v_fx_tolerance_bps,
        match_keywords = v_match_keywords,
        active = v_active,
        notes = v_notes,
        updated_at = now()
    where id = v_id and owner_id = v_owner
    returning * into v_saved;

    if not found then
      raise exception 'TREASURY_COMMITMENT_NOT_FOUND' using errcode = 'P0002';
    end if;
  else
    insert into treasury.recurring_commitments (
      owner_id, name, kind, expected_amount_minor, currency, due_day,
      default_account_id, category_account_id, is_shared, fx_tolerance_bps,
      match_keywords, active, notes
    )
    values (
      v_owner, v_name, v_kind, v_expected_minor, v_currency, v_due_day,
      v_default_account_id, v_category_account_id, v_is_shared, v_fx_tolerance_bps,
      v_match_keywords, v_active, v_notes
    )
    returning * into v_saved;
    v_created := true;
  end if;

  -- Sync shared participants when provided or when is_shared is toggled off.
  if not v_is_shared then
    update treasury.shared_participants
    set active = false, updated_at = now()
    where owner_id = v_owner and commitment_id = v_saved.id and active;
  elsif p_payload ? 'participants' and jsonb_typeof(p_payload->'participants') = 'array' then
    for v_part in select value from jsonb_array_elements(p_payload->'participants') loop
      if jsonb_typeof(v_part) <> 'object' then
        raise exception 'TREASURY_INVALID_PARTICIPANT' using errcode = '22023';
      end if;

      v_part_name := treasury.clean_label_text(v_part->>'participant_name', 80);
      v_share_mode := lower(btrim(coalesce(v_part->>'share_mode', '')));
      if v_part_name is null
         or v_share_mode not in ('fixed_minor', 'bps')
         or jsonb_typeof(v_part->'share_value') is distinct from 'number' then
        raise exception 'TREASURY_INVALID_PARTICIPANT' using errcode = '22023';
      end if;

      v_share_value := (v_part->>'share_value')::bigint;
      if (v_share_mode = 'fixed_minor' and v_share_value <= 0)
         or (v_share_mode = 'bps' and v_share_value not between 1 and 10000) then
        raise exception 'TREASURY_INVALID_PARTICIPANT' using errcode = '22023';
      end if;

      if v_share_mode = 'bps' then
        v_bps_total := v_bps_total + v_share_value;
        if v_bps_total > 10000 then
          raise exception 'TREASURY_INVALID_PARTICIPANT' using errcode = '22023';
        end if;
      end if;

      v_part_id := case
        when v_part ? 'id' and jsonb_typeof(v_part->'id') = 'string'
             and btrim(v_part->>'id') ~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
        then btrim(v_part->>'id')::uuid
        else null
      end;

      if v_part_id is not null then
        update treasury.shared_participants
        set participant_name = v_part_name,
            share_mode = v_share_mode,
            share_value = v_share_value,
            active = true,
            updated_at = now()
        where id = v_part_id
          and owner_id = v_owner
          and commitment_id = v_saved.id
        returning id into v_part_id;
      end if;

      if v_part_id is null then
        insert into treasury.shared_participants (
          owner_id, commitment_id, participant_name, share_mode, share_value, active
        )
        values (v_owner, v_saved.id, v_part_name, v_share_mode, v_share_value, true)
        returning id into v_part_id;
      end if;

      v_kept_ids := array_append(v_kept_ids, v_part_id);
    end loop;

    update treasury.shared_participants
    set active = false, updated_at = now()
    where owner_id = v_owner
      and commitment_id = v_saved.id
      and active
      and not (id = any(v_kept_ids));
  end if;

  -- Keep current-month pending occurrence aligned with updated commitment definition.
  if v_saved.active then
    insert into treasury.commitment_occurrences (
      owner_id, commitment_id, period_month, due_date, expected_amount_minor, currency, status
    )
    values (
      v_owner, v_saved.id, v_current_month,
      treasury.clamp_month_due_date(v_current_month, v_saved.due_day),
      v_saved.expected_amount_minor, v_saved.currency, 'pending'
    )
    on conflict (owner_id, commitment_id, period_month) do update
    set due_date = case when treasury.commitment_occurrences.status = 'pending' then excluded.due_date else treasury.commitment_occurrences.due_date end,
        expected_amount_minor = case when treasury.commitment_occurrences.status = 'pending' then excluded.expected_amount_minor else treasury.commitment_occurrences.expected_amount_minor end,
        currency = case when treasury.commitment_occurrences.status = 'pending' then excluded.currency else treasury.commitment_occurrences.currency end,
        updated_at = now()
    returning id into v_occ_id;

    if v_saved.is_shared and v_occ_id is not null then
      perform treasury.sync_occurrence_shares(v_owner, v_occ_id, null);
    end if;
  end if;

  return jsonb_build_object(
    'id', v_saved.id,
    'created', v_created,
    'occurrence_id', v_occ_id
  );
end;
$$;

create or replace function public.treasury_memory_archive_commitment(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_updated uuid;
  v_current_month date := date_trunc('month', (now() at time zone 'America/Bogota')::date)::date;
begin
  v_owner := treasury.assert_owner_aal2();
  if p_id is null then
    raise exception 'TREASURY_INVALID_COMMITMENT' using errcode = '22023';
  end if;

  update treasury.recurring_commitments
  set active = false, updated_at = now()
  where id = p_id and owner_id = v_owner
  returning id into v_updated;

  if v_updated is null then
    raise exception 'TREASURY_COMMITMENT_NOT_FOUND' using errcode = 'P0002';
  end if;

  update treasury.commitment_occurrences
  set status = 'skipped', updated_at = now()
  where owner_id = v_owner
    and commitment_id = p_id
    and period_month >= v_current_month
    and status = 'pending';

  return jsonb_build_object('id', v_updated, 'active', false);
end;
$$;

create or replace function public.treasury_memory_settle_occurrence(
  p_occurrence_id uuid,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_occ treasury.commitment_occurrences%rowtype;
  v_comm treasury.recurring_commitments%rowtype;
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_action text := lower(btrim(coalesce(v_payload->>'status', 'paid')));
  v_entry_id uuid;
  v_actual_minor bigint;
  v_account_id uuid;
  v_target_acct treasury.accounts%rowtype;
  v_category_name text := 'Expense:Other';
  v_booking_date date;
  v_entry_status text;
  v_description text;
  v_final_cop_total bigint;
  v_posting_amount bigint;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_occurrence_id is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_SETTLEMENT' using errcode = '22023';
  end if;

  select * into v_occ
  from treasury.commitment_occurrences o
  where o.id = p_occurrence_id and o.owner_id = v_owner
  for update;

  if not found then
    raise exception 'TREASURY_OCCURRENCE_NOT_FOUND' using errcode = 'P0002';
  end if;

  select * into strict v_comm
  from treasury.recurring_commitments c
  where c.id = v_occ.commitment_id and c.owner_id = v_owner;

  if v_action = 'skipped' then
    update treasury.commitment_occurrences
    set status = 'skipped', updated_at = now()
    where id = v_occ.id and owner_id = v_owner;
    return jsonb_build_object('id', v_occ.id, 'status', 'skipped', 'journal_entry_id', v_occ.journal_entry_id);
  end if;

  if v_action = 'pending' then
    if v_occ.journal_entry_id is not null and treasury.is_entry_active(v_owner, v_occ.journal_entry_id) then
      raise exception 'TREASURY_OCCURRENCE_HAS_ACTIVE_ENTRY' using errcode = '22023';
    end if;
    update treasury.commitment_occurrences
    set status = 'pending', actual_amount_minor = null, journal_entry_id = null, updated_at = now()
    where id = v_occ.id and owner_id = v_owner;
    return jsonb_build_object('id', v_occ.id, 'status', 'pending', 'journal_entry_id', null);
  end if;

  if v_action <> 'paid' then
    raise exception 'TREASURY_INVALID_SETTLEMENT' using errcode = '22023';
  end if;

  if v_payload ? 'final_cop_total_minor' and jsonb_typeof(v_payload->'final_cop_total_minor') = 'number' then
    v_final_cop_total := (v_payload->>'final_cop_total_minor')::bigint;
    if v_final_cop_total <= 0 then
      raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
    end if;
  end if;

  -- Path 1: Link an existing active (non-void, non-reversed) journal entry.
  if v_payload ? 'journal_entry_id' and jsonb_typeof(v_payload->'journal_entry_id') = 'string' and btrim(v_payload->>'journal_entry_id') <> '' then
    v_entry_id := btrim(v_payload->>'journal_entry_id')::uuid;
    if not treasury.is_entry_active(v_owner, v_entry_id) then
      raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
    end if;

    if v_payload ? 'actual_amount_minor' and jsonb_typeof(v_payload->'actual_amount_minor') = 'number' then
      v_actual_minor := (v_payload->>'actual_amount_minor')::bigint;
    else
      -- Derive actual amount in occurrence currency from the linked entry (or original_fx_amount_minor).
      select coalesce(
        (select je.original_fx_amount_minor from treasury.journal_entries je
         where je.id = v_entry_id and je.owner_id = v_owner and je.original_fx_currency = v_occ.currency),
        (select sum(p.amount_minor)::bigint from treasury.postings p
         where p.journal_entry_id = v_entry_id and p.owner_id = v_owner and p.currency = v_occ.currency and p.amount_minor > 0),
        v_occ.expected_amount_minor
      ) into v_actual_minor;
    end if;

    if v_actual_minor is null or v_actual_minor <= 0 then
      raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
    end if;
  else
    -- Path 2: Atomically record a new double-entry expense via public.treasury_record_entry.
    if v_payload ? 'actual_amount_minor' and jsonb_typeof(v_payload->'actual_amount_minor') = 'number' then
      v_actual_minor := (v_payload->>'actual_amount_minor')::bigint;
    else
      v_actual_minor := v_occ.expected_amount_minor;
    end if;
    if v_actual_minor is null or v_actual_minor <= 0 then
      raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
    end if;

    v_account_id := coalesce(
      case when v_payload ? 'account_id' and jsonb_typeof(v_payload->'account_id') = 'string' and btrim(v_payload->>'account_id') <> ''
        then btrim(v_payload->>'account_id')::uuid else null end,
      v_comm.default_account_id
    );
    if v_account_id is null then
      raise exception 'TREASURY_ACCOUNT_REQUIRED' using errcode = '22023';
    end if;

    select * into v_target_acct
    from treasury.accounts a
    where a.id = v_account_id
      and a.owner_id = v_owner
      and not a.is_system
      and not a.is_archived;
    if not found then
      raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
    end if;

    if v_target_acct.currency = v_occ.currency then
      v_posting_amount := v_actual_minor;
    elsif v_target_acct.currency = 'COP' and v_occ.currency in ('USD', 'EUR') and v_final_cop_total is not null then
      v_posting_amount := v_final_cop_total;
    else
      raise exception 'TREASURY_CURRENCY_MISMATCH' using errcode = '22023';
    end if;

    if v_comm.category_account_id is not null then
      select a.name into v_category_name
      from treasury.accounts a
      where a.id = v_comm.category_account_id and a.owner_id = v_owner and a.account_type = 'expense';
    end if;
    if v_category_name is null then
      v_category_name := case when v_comm.is_shared then 'Expense:Subscriptions' else 'Expense:Other' end;
    end if;

    perform treasury.ensure_system_accounts(v_owner, v_target_acct.currency);

    v_booking_date := case
      when coalesce(v_payload->>'booking_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
      then (v_payload->>'booking_date')::date
      else (now() at time zone 'America/Bogota')::date
    end;
    v_entry_status := case
      when lower(btrim(coalesce(v_payload->>'entry_status', 'provisional'))) = 'reconciled' then 'reconciled'
      else 'provisional'
    end;
    v_description := coalesce(
      treasury.clean_label_text(v_payload->>'description', 240),
      v_comm.name
    );

    v_entry_id := (public.treasury_record_entry(jsonb_build_object(
      'booking_date', v_booking_date,
      'entry_kind', 'expense',
      'status', v_entry_status,
      'description', v_description,
      'display_name', v_description,
      'raw_description', v_description,
      'category_slug', treasury.category_slug_for_account(v_category_name),
      'source', 'manual',
      'postings', jsonb_build_array(
        jsonb_build_object('account_id', v_target_acct.id, 'currency', v_target_acct.currency, 'amount_minor', -v_posting_amount),
        jsonb_build_object('system_account_name', v_category_name, 'currency', v_target_acct.currency, 'amount_minor', v_posting_amount)
      )
    ))->>'id')::uuid;

    if v_target_acct.currency = 'COP' and v_occ.currency in ('USD', 'EUR') then
      update treasury.journal_entries
      set original_fx_currency = v_occ.currency,
          original_fx_amount_minor = v_actual_minor
      where id = v_entry_id and owner_id = v_owner and status = 'provisional';
    end if;
  end if;

  update treasury.commitment_occurrences
  set status = 'paid',
      actual_amount_minor = v_actual_minor,
      journal_entry_id = v_entry_id,
      updated_at = now()
  where id = v_occ.id and owner_id = v_owner;

  if v_comm.is_shared then
    perform treasury.sync_occurrence_shares(v_owner, v_occ.id, v_final_cop_total);
  end if;

  return jsonb_build_object(
    'id', v_occ.id,
    'status', 'paid',
    'actual_amount_minor', v_actual_minor,
    'journal_entry_id', v_entry_id
  );
end;
$$;

create or replace function public.treasury_memory_settle_shared_share(
  p_share_id uuid,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_share treasury.shared_participant_shares%rowtype;
  v_occ treasury.commitment_occurrences%rowtype;
  v_comm treasury.recurring_commitments%rowtype;
  v_part treasury.shared_participants%rowtype;
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_status text := lower(btrim(coalesce(v_payload->>'status', 'paid')));
  v_expected_cop bigint;
  v_settled_cop bigint;
  v_target_account_id uuid;
  v_target_acct treasury.accounts%rowtype;
  v_accounting_mode text := lower(btrim(coalesce(v_payload->>'accounting_mode', 'contra_expense')));
  v_expense_acct_name text;
  v_booking_date date;
  v_entry_id uuid;
  v_desc text;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_share_id is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_SHARE_SETTLEMENT' using errcode = '22023';
  end if;

  if v_status not in ('pending', 'pending_fx', 'paid', 'prepaid', 'overdue', 'waived') then
    raise exception 'TREASURY_INVALID_SHARE_SETTLEMENT' using errcode = '22023';
  end if;

  if v_accounting_mode not in ('contra_expense', 'receivable_bridge') then
    raise exception 'TREASURY_INVALID_SHARE_SETTLEMENT' using errcode = '22023';
  end if;

  select * into v_share
  from treasury.shared_participant_shares s
  where s.id = p_share_id and s.owner_id = v_owner
  for update;

  if not found then
    raise exception 'TREASURY_SHARE_NOT_FOUND' using errcode = 'P0002';
  end if;

  select * into strict v_occ
  from treasury.commitment_occurrences o
  where o.id = v_share.occurrence_id and o.owner_id = v_owner;

  select * into strict v_comm
  from treasury.recurring_commitments c
  where c.id = v_occ.commitment_id and c.owner_id = v_owner;

  select * into strict v_part
  from treasury.shared_participants p
  where p.id = v_share.participant_id and p.owner_id = v_owner;

  if v_payload ? 'expected_cop_minor' and jsonb_typeof(v_payload->'expected_cop_minor') = 'number' then
    v_expected_cop := (v_payload->>'expected_cop_minor')::bigint;
    if v_expected_cop <= 0 then
      raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
    end if;
  else
    v_expected_cop := v_share.expected_cop_minor;
  end if;

  -- Non-cash status updates (pending_fx -> pending with confirmed COP, overdue, waived).
  if v_status in ('pending', 'pending_fx', 'overdue', 'waived') then
    update treasury.shared_participant_shares
    set status = v_status,
        expected_cop_minor = coalesce(v_expected_cop, expected_cop_minor),
        updated_at = now()
    where id = v_share.id and owner_id = v_owner;

    return jsonb_build_object(
      'id', v_share.id,
      'status', v_status,
      'expected_cop_minor', v_expected_cop,
      'settled_cop_minor', v_share.settled_cop_minor,
      'settled_journal_entry_id', v_share.settled_journal_entry_id
    );
  end if;

  -- Settling as paid or prepaid.
  if v_payload ? 'settled_cop_minor' and jsonb_typeof(v_payload->'settled_cop_minor') = 'number' then
    v_settled_cop := (v_payload->>'settled_cop_minor')::bigint;
  else
    v_settled_cop := coalesce(
      v_expected_cop,
      case when v_share.source_currency = 'COP' then v_share.source_amount_minor else null end
    );
  end if;

  if v_settled_cop is null or v_settled_cop <= 0 then
    raise exception 'TREASURY_COP_AMOUNT_REQUIRED' using errcode = '22023';
  end if;

  v_entry_id := v_share.settled_journal_entry_id;

  if v_payload ? 'target_account_id' and jsonb_typeof(v_payload->'target_account_id') = 'string' and btrim(v_payload->>'target_account_id') <> '' then
    if v_entry_id is null or not treasury.is_entry_active(v_owner, v_entry_id) then
      v_target_account_id := btrim(v_payload->>'target_account_id')::uuid;
      select * into v_target_acct
      from treasury.accounts a
      where a.id = v_target_account_id
        and a.owner_id = v_owner
        and not a.is_system
        and not a.is_archived
        and a.account_type in ('asset_bank', 'asset_wallet', 'asset_cash')
        and a.currency = 'COP';
      if not found then
        raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
      end if;

      perform treasury.ensure_system_accounts(v_owner, 'COP');

      v_booking_date := case
        when coalesce(v_payload->>'booking_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
        then (v_payload->>'booking_date')::date
        else (now() at time zone 'America/Bogota')::date
      end;

      v_desc := left('Reembolso ' || v_comm.name || ' - ' || v_part.participant_name, 240);

      if v_accounting_mode = 'contra_expense' then
        if v_comm.category_account_id is not null then
          select a.name into v_expense_acct_name
          from treasury.accounts a
          where a.id = v_comm.category_account_id and a.owner_id = v_owner and a.account_type = 'expense';
        end if;
        v_expense_acct_name := coalesce(v_expense_acct_name, 'Expense:Subscriptions');

        -- Contra-expense posting: Debit Vault cash (+), Credit Expense:* (-).
        -- Never touches Income and nets owner monthly expense accurately.
        v_entry_id := (public.treasury_record_entry(jsonb_build_object(
          'booking_date', v_booking_date,
          'entry_kind', 'expense',
          'status', 'provisional',
          'description', v_desc,
          'display_name', v_desc,
          'raw_description', v_desc,
          'category_slug', treasury.category_slug_for_account(v_expense_acct_name),
          'source', 'manual',
          'postings', jsonb_build_array(
            jsonb_build_object('account_id', v_target_acct.id, 'currency', 'COP', 'amount_minor', v_settled_cop),
            jsonb_build_object('system_account_name', v_expense_acct_name, 'currency', 'COP', 'amount_minor', -v_settled_cop)
          )
        ))->>'id')::uuid;
      else
        -- Bridge receivable posting: Debit Vault cash (+), Credit Asset:InformalReceivables (-).
        v_entry_id := (public.treasury_record_entry(jsonb_build_object(
          'booking_date', v_booking_date,
          'entry_kind', 'transfer',
          'status', 'provisional',
          'description', v_desc,
          'display_name', v_desc,
          'raw_description', v_desc,
          'category_slug', 'transfer',
          'source', 'manual',
          'postings', jsonb_build_array(
            jsonb_build_object('account_id', v_target_acct.id, 'currency', 'COP', 'amount_minor', v_settled_cop),
            jsonb_build_object('system_account_name', 'Asset:InformalReceivables', 'currency', 'COP', 'amount_minor', -v_settled_cop)
          )
        ))->>'id')::uuid;
      end if;
    end if;
  end if;

  update treasury.shared_participant_shares
  set status = v_status,
      expected_cop_minor = coalesce(v_expected_cop, v_settled_cop),
      settled_cop_minor = v_settled_cop,
      settled_journal_entry_id = v_entry_id,
      settled_at = now(),
      updated_at = now()
  where id = v_share.id and owner_id = v_owner;

  return jsonb_build_object(
    'id', v_share.id,
    'status', v_status,
    'expected_cop_minor', coalesce(v_expected_cop, v_settled_cop),
    'settled_cop_minor', v_settled_cop,
    'settled_journal_entry_id', v_entry_id
  );
end;
$$;

create or replace function public.treasury_memory_save_iou(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_direction text;
  v_counterparty text;
  v_description text;
  v_currency text;
  v_principal_minor bigint;
  v_remaining_minor bigint;
  v_due_date date;
  v_notes text;
  v_status text;
  v_opening_account_id uuid;
  v_opening_entry_id uuid;
  v_saved treasury.informal_obligations%rowtype;
  v_created boolean := false;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_IOU' using errcode = '22023';
  end if;

  if p_payload ? 'id' and jsonb_typeof(p_payload->'id') = 'string' and btrim(p_payload->>'id') <> '' then
    if btrim(p_payload->>'id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'TREASURY_INVALID_IOU' using errcode = '22023';
    end if;
    v_id := btrim(p_payload->>'id')::uuid;
  end if;

  v_direction := lower(btrim(coalesce(p_payload->>'direction', '')));
  v_counterparty := treasury.clean_label_text(p_payload->>'counterparty', 120);
  v_description := treasury.clean_label_text(p_payload->>'description', 240);
  v_currency := upper(btrim(coalesce(p_payload->>'currency', 'COP')));

  if v_direction not in ('i_owe', 'owed_to_me')
     or v_counterparty is null
     or v_description is null
     or v_currency not in ('COP', 'USD', 'EUR')
     or jsonb_typeof(p_payload->'principal_minor') is distinct from 'number' then
    raise exception 'TREASURY_INVALID_IOU' using errcode = '22023';
  end if;

  v_principal_minor := (p_payload->>'principal_minor')::bigint;
  if v_principal_minor <= 0 then
    raise exception 'TREASURY_INVALID_IOU' using errcode = '22023';
  end if;

  v_due_date := case
    when coalesce(p_payload->>'due_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
    then (p_payload->>'due_date')::date
    else null
  end;

  v_notes := case
    when p_payload ? 'notes' and jsonb_typeof(p_payload->'notes') = 'string' and btrim(p_payload->>'notes') <> ''
    then left(btrim(p_payload->>'notes'), 500)
    else null
  end;

  if v_id is not null then
    select * into v_saved
    from treasury.informal_obligations io
    where io.id = v_id and io.owner_id = v_owner
    for update;

    if not found then
      raise exception 'TREASURY_IOU_NOT_FOUND' using errcode = 'P0002';
    end if;

    update treasury.informal_obligations
    set counterparty = v_counterparty,
        description = v_description,
        due_date = v_due_date,
        notes = v_notes,
        updated_at = now()
    where id = v_id and owner_id = v_owner
    returning * into v_saved;
  else
    v_remaining_minor := case
      when p_payload ? 'remaining_minor' and jsonb_typeof(p_payload->'remaining_minor') = 'number'
      then (p_payload->>'remaining_minor')::bigint
      else v_principal_minor
    end;
    if v_remaining_minor < 0 or v_remaining_minor > v_principal_minor then
      raise exception 'TREASURY_INVALID_IOU' using errcode = '22023';
    end if;

    v_status := case
      when v_remaining_minor = 0 then 'settled'
      when v_remaining_minor < v_principal_minor then 'partial'
      else 'open'
    end;

    -- Optional immediate cash movement via bridge account if opening_account_id is explicitly provided.
    if p_payload ? 'opening_account_id' and jsonb_typeof(p_payload->'opening_account_id') = 'string' and btrim(p_payload->>'opening_account_id') <> '' then
      v_opening_account_id := btrim(p_payload->>'opening_account_id')::uuid;
      if not exists (
        select 1 from treasury.accounts a
        where a.id = v_opening_account_id
          and a.owner_id = v_owner
          and not a.is_system
          and not a.is_archived
          and a.currency = v_currency
      ) then
        raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
      end if;

      perform treasury.ensure_system_accounts(v_owner, v_currency);

      if v_direction = 'owed_to_me' then
        v_opening_entry_id := (public.treasury_record_entry(jsonb_build_object(
          'booking_date', (now() at time zone 'America/Bogota')::date,
          'entry_kind', 'transfer',
          'status', 'provisional',
          'description', left('Prestamo a ' || v_counterparty || ': ' || v_description, 240),
          'category_slug', 'transfer',
          'source', 'manual',
          'postings', jsonb_build_array(
            jsonb_build_object('account_id', v_opening_account_id, 'currency', v_currency, 'amount_minor', -v_principal_minor),
            jsonb_build_object('system_account_name', 'Asset:InformalReceivables', 'currency', v_currency, 'amount_minor', v_principal_minor)
          )
        ))->>'id')::uuid;
      else
        v_opening_entry_id := (public.treasury_record_entry(jsonb_build_object(
          'booking_date', (now() at time zone 'America/Bogota')::date,
          'entry_kind', 'transfer',
          'status', 'provisional',
          'description', left('Prestamo de ' || v_counterparty || ': ' || v_description, 240),
          'category_slug', 'transfer',
          'source', 'manual',
          'postings', jsonb_build_array(
            jsonb_build_object('account_id', v_opening_account_id, 'currency', v_currency, 'amount_minor', v_principal_minor),
            jsonb_build_object('system_account_name', 'Liability:InformalPayables', 'currency', v_currency, 'amount_minor', -v_principal_minor)
          )
        ))->>'id')::uuid;
      end if;
    end if;

    insert into treasury.informal_obligations (
      owner_id, direction, counterparty, description, currency,
      principal_minor, remaining_minor, due_date, status, opening_journal_entry_id, notes
    )
    values (
      v_owner, v_direction, v_counterparty, v_description, v_currency,
      v_principal_minor, v_remaining_minor, v_due_date, v_status, v_opening_entry_id, v_notes
    )
    returning * into v_saved;
    v_created := true;
  end if;

  return jsonb_build_object(
    'id', v_saved.id,
    'created', v_created,
    'status', v_saved.status,
    'remaining_minor', v_saved.remaining_minor,
    'opening_journal_entry_id', v_saved.opening_journal_entry_id
  );
end;
$$;

create or replace function public.treasury_memory_settle_iou(
  p_iou_id uuid,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_iou treasury.informal_obligations%rowtype;
  v_payload jsonb := coalesce(p_payload, '{}'::jsonb);
  v_action text := lower(btrim(coalesce(v_payload->>'action', 'settle')));
  v_amount bigint;
  v_new_remaining bigint;
  v_new_status text;
  v_account_id uuid;
  v_entry_id uuid;
  v_booking_date date;
  v_desc text;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_iou_id is null or jsonb_typeof(v_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_IOU_SETTLEMENT' using errcode = '22023';
  end if;

  select * into v_iou
  from treasury.informal_obligations io
  where io.id = p_iou_id and io.owner_id = v_owner
  for update;

  if not found then
    raise exception 'TREASURY_IOU_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_iou.status in ('settled', 'forgiven') then
    raise exception 'TREASURY_IOU_ALREADY_CLOSED' using errcode = '22023';
  end if;

  if v_action = 'forgive' then
    update treasury.informal_obligations
    set status = 'forgiven',
        remaining_minor = 0,
        updated_at = now()
    where id = v_iou.id and owner_id = v_owner;

    return jsonb_build_object(
      'id', v_iou.id,
      'status', 'forgiven',
      'remaining_minor', 0,
      'journal_entry_id', null
    );
  end if;

  if v_action <> 'settle' then
    raise exception 'TREASURY_INVALID_IOU_SETTLEMENT' using errcode = '22023';
  end if;

  if v_payload ? 'amount_minor' and jsonb_typeof(v_payload->'amount_minor') = 'number' then
    v_amount := (v_payload->>'amount_minor')::bigint;
  else
    v_amount := v_iou.remaining_minor;
  end if;

  if v_amount is null or v_amount <= 0 or v_amount > v_iou.remaining_minor then
    raise exception 'TREASURY_INVALID_AMOUNT' using errcode = '22023';
  end if;

  if v_payload ? 'account_id' and jsonb_typeof(v_payload->'account_id') = 'string' and btrim(v_payload->>'account_id') <> '' then
    v_account_id := btrim(v_payload->>'account_id')::uuid;
    if not exists (
      select 1 from treasury.accounts a
      where a.id = v_account_id
        and a.owner_id = v_owner
        and not a.is_system
        and not a.is_archived
        and a.currency = v_iou.currency
    ) then
      raise exception 'TREASURY_ACCOUNT_NOT_FOUND' using errcode = '22023';
    end if;

    perform treasury.ensure_system_accounts(v_owner, v_iou.currency);

    v_booking_date := case
      when coalesce(v_payload->>'booking_date', '') ~ '^\d{4}-\d{2}-\d{2}$'
      then (v_payload->>'booking_date')::date
      else (now() at time zone 'America/Bogota')::date
    end;

    if v_iou.direction = 'owed_to_me' then
      v_desc := left('Cobro IOU ' || v_iou.counterparty || ': ' || v_iou.description, 240);
      -- Cash received into Vault (+), Asset:InformalReceivables credited (-). Zero Income/Expense impact.
      v_entry_id := (public.treasury_record_entry(jsonb_build_object(
        'booking_date', v_booking_date,
        'entry_kind', 'transfer',
        'status', 'provisional',
        'description', v_desc,
        'display_name', v_desc,
        'raw_description', v_desc,
        'category_slug', 'transfer',
        'source', 'manual',
        'postings', jsonb_build_array(
          jsonb_build_object('account_id', v_account_id, 'currency', v_iou.currency, 'amount_minor', v_amount),
          jsonb_build_object('system_account_name', 'Asset:InformalReceivables', 'currency', v_iou.currency, 'amount_minor', -v_amount)
        )
      ))->>'id')::uuid;
    else
      v_desc := left('Pago IOU ' || v_iou.counterparty || ': ' || v_iou.description, 240);
      -- Cash paid from Vault (-), Liability:InformalPayables debited (+). Zero Income/Expense impact.
      v_entry_id := (public.treasury_record_entry(jsonb_build_object(
        'booking_date', v_booking_date,
        'entry_kind', 'transfer',
        'status', 'provisional',
        'description', v_desc,
        'display_name', v_desc,
        'raw_description', v_desc,
        'category_slug', 'transfer',
        'source', 'manual',
        'postings', jsonb_build_array(
          jsonb_build_object('account_id', v_account_id, 'currency', v_iou.currency, 'amount_minor', -v_amount),
          jsonb_build_object('system_account_name', 'Liability:InformalPayables', 'currency', v_iou.currency, 'amount_minor', v_amount)
        )
      ))->>'id')::uuid;
    end if;
  end if;

  v_new_remaining := v_iou.remaining_minor - v_amount;
  v_new_status := case when v_new_remaining = 0 then 'settled' else 'partial' end;

  update treasury.informal_obligations
  set remaining_minor = v_new_remaining,
      status = v_new_status,
      updated_at = now()
  where id = v_iou.id and owner_id = v_owner;

  return jsonb_build_object(
    'id', v_iou.id,
    'status', v_new_status,
    'remaining_minor', v_new_remaining,
    'settled_amount_minor', v_amount,
    'journal_entry_id', v_entry_id
  );
end;
$$;

create or replace function public.treasury_memory_save_installment(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_account_id uuid;
  v_acct treasury.accounts%rowtype;
  v_merchant text;
  v_currency text;
  v_total_minor bigint;
  v_count integer;
  v_paid integer;
  v_monthly_minor bigint;
  v_start_month date;
  v_status text;
  v_notes text;
  v_saved treasury.installment_plans%rowtype;
  v_created boolean := false;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;

  if p_payload ? 'id' and jsonb_typeof(p_payload->'id') = 'string' and btrim(p_payload->>'id') <> '' then
    if btrim(p_payload->>'id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
    end if;
    v_id := btrim(p_payload->>'id')::uuid;
  end if;

  if jsonb_typeof(p_payload->'account_id') is distinct from 'string'
     or btrim(p_payload->>'account_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;
  v_account_id := btrim(p_payload->>'account_id')::uuid;

  select * into v_acct
  from treasury.accounts a
  where a.id = v_account_id
    and a.owner_id = v_owner
    and a.account_type = 'liability_credit_card'
    and not a.is_system
    and not a.is_archived;

  if not found then
    raise exception 'TREASURY_CREDIT_CARD_REQUIRED' using errcode = '22023';
  end if;

  v_merchant := treasury.clean_label_text(p_payload->>'merchant', 120);
  v_currency := upper(btrim(coalesce(p_payload->>'currency', v_acct.currency)));

  if v_merchant is null
     or v_currency not in ('COP', 'USD', 'EUR')
     or jsonb_typeof(p_payload->'total_amount_minor') is distinct from 'number'
     or jsonb_typeof(p_payload->'installment_count') is distinct from 'number' then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;

  v_total_minor := (p_payload->>'total_amount_minor')::bigint;
  v_count := (p_payload->>'installment_count')::integer;
  v_paid := case
    when p_payload ? 'paid_installments' and jsonb_typeof(p_payload->'paid_installments') = 'number'
    then (p_payload->>'paid_installments')::integer
    else 0
  end;

  if v_total_minor <= 0 or v_count not between 1 and 72 or v_paid < 0 or v_paid > v_count then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;

  if p_payload ? 'monthly_amount_minor' and jsonb_typeof(p_payload->'monthly_amount_minor') = 'number' then
    v_monthly_minor := (p_payload->>'monthly_amount_minor')::bigint;
  else
    v_monthly_minor := ((v_total_minor + v_count - 1) / v_count)::bigint;
  end if;
  if v_monthly_minor <= 0 then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;

  v_start_month := case
    when coalesce(p_payload->>'start_month', '') ~ '^\d{4}-\d{2}-\d{2}$'
    then date_trunc('month', (p_payload->>'start_month')::date)::date
    when coalesce(p_payload->>'start_month', '') ~ '^\d{4}-\d{2}$'
    then ((p_payload->>'start_month') || '-01')::date
    else date_trunc('month', (now() at time zone 'America/Bogota')::date)::date
  end;

  v_status := lower(btrim(coalesce(p_payload->>'status', 'active')));
  if v_status not in ('active', 'paid_off', 'cancelled') then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;
  if v_status <> 'cancelled' and v_paid >= v_count then
    v_status := 'paid_off';
  end if;

  v_notes := case
    when p_payload ? 'notes' and jsonb_typeof(p_payload->'notes') = 'string' and btrim(p_payload->>'notes') <> ''
    then left(btrim(p_payload->>'notes'), 500)
    else null
  end;

  if v_id is not null then
    update treasury.installment_plans
    set account_id = v_account_id,
        merchant = v_merchant,
        currency = v_currency,
        total_amount_minor = v_total_minor,
        installment_count = v_count,
        paid_installments = v_paid,
        monthly_amount_minor = v_monthly_minor,
        start_month = v_start_month,
        status = v_status,
        notes = v_notes,
        updated_at = now()
    where id = v_id and owner_id = v_owner
    returning * into v_saved;

    if not found then
      raise exception 'TREASURY_INSTALLMENT_NOT_FOUND' using errcode = 'P0002';
    end if;
  else
    insert into treasury.installment_plans (
      owner_id, account_id, merchant, currency, total_amount_minor,
      installment_count, paid_installments, monthly_amount_minor, start_month, status, notes
    )
    values (
      v_owner, v_account_id, v_merchant, v_currency, v_total_minor,
      v_count, v_paid, v_monthly_minor, v_start_month, v_status, v_notes
    )
    returning * into v_saved;
    v_created := true;
  end if;

  return jsonb_build_object(
    'id', v_saved.id,
    'created', v_created,
    'paid_installments', v_saved.paid_installments,
    'installment_count', v_saved.installment_count,
    'status', v_saved.status
  );
end;
$$;

create or replace function public.treasury_memory_advance_installment(
  p_id uuid,
  p_delta integer default 1
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_plan treasury.installment_plans%rowtype;
  v_next_paid integer;
  v_next_status text;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_id is null or p_delta is null or p_delta = 0 or abs(p_delta) > 72 then
    raise exception 'TREASURY_INVALID_INSTALLMENT' using errcode = '22023';
  end if;

  select * into v_plan
  from treasury.installment_plans ip
  where ip.id = p_id and ip.owner_id = v_owner
  for update;

  if not found then
    raise exception 'TREASURY_INSTALLMENT_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_plan.status = 'cancelled' then
    raise exception 'TREASURY_INSTALLMENT_CANCELLED' using errcode = '22023';
  end if;

  v_next_paid := greatest(0, least(v_plan.installment_count, v_plan.paid_installments + p_delta));
  v_next_status := case when v_next_paid >= v_plan.installment_count then 'paid_off' else 'active' end;

  update treasury.installment_plans
  set paid_installments = v_next_paid,
      status = v_next_status,
      updated_at = now()
  where id = v_plan.id and owner_id = v_owner;

  return jsonb_build_object(
    'id', v_plan.id,
    'paid_installments', v_next_paid,
    'installment_count', v_plan.installment_count,
    'status', v_next_status
  );
end;
$$;

create or replace function public.treasury_memory_save_sinking_fund(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_existing treasury.sinking_funds%rowtype;
  v_name text;
  v_currency text;
  v_target_minor bigint;
  v_allocated_minor bigint;
  v_delta_minor bigint;
  v_target_date date;
  v_priority integer;
  v_archived boolean;
  v_notes text;
  v_saved treasury.sinking_funds%rowtype;
  v_created boolean := false;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
  end if;

  if p_payload ? 'id' and jsonb_typeof(p_payload->'id') = 'string' and btrim(p_payload->>'id') <> '' then
    if btrim(p_payload->>'id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
    end if;
    v_id := btrim(p_payload->>'id')::uuid;
  end if;

  if v_id is not null then
    select * into v_existing
    from treasury.sinking_funds sf
    where sf.id = v_id and sf.owner_id = v_owner
    for update;

    if not found then
      raise exception 'TREASURY_SINKING_FUND_NOT_FOUND' using errcode = 'P0002';
    end if;

    v_name := case
      when p_payload ? 'name' then treasury.clean_label_text(p_payload->>'name', 120)
      else v_existing.name
    end;
    v_currency := case
      when p_payload ? 'currency' then upper(btrim(coalesce(p_payload->>'currency', '')))
      else v_existing.currency
    end;
    v_target_minor := case
      when p_payload ? 'target_minor' then
        case when jsonb_typeof(p_payload->'target_minor') = 'number' then (p_payload->>'target_minor')::bigint else -1::bigint end
      else v_existing.target_minor
    end;

    if p_payload ? 'allocation_delta_minor' then
      if jsonb_typeof(p_payload->'allocation_delta_minor') <> 'number' then
        raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
      end if;
      v_delta_minor := (p_payload->>'allocation_delta_minor')::bigint;
      v_allocated_minor := v_existing.allocated_minor + v_delta_minor;
    elsif p_payload ? 'allocated_minor' then
      if jsonb_typeof(p_payload->'allocated_minor') <> 'number' then
        raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
      end if;
      v_allocated_minor := (p_payload->>'allocated_minor')::bigint;
    else
      v_allocated_minor := v_existing.allocated_minor;
    end if;

    v_target_date := case
      when not (p_payload ? 'target_date') then v_existing.target_date
      when coalesce(p_payload->>'target_date', '') ~ '^\d{4}-\d{2}-\d{2}$' then (p_payload->>'target_date')::date
      else null
    end;
    v_priority := case
      when p_payload ? 'priority' and jsonb_typeof(p_payload->'priority') = 'number' then (p_payload->>'priority')::integer
      else v_existing.priority
    end;
    v_archived := case
      when p_payload ? 'archived' and jsonb_typeof(p_payload->'archived') = 'boolean' then (p_payload->>'archived')::boolean
      else v_existing.archived
    end;
    v_notes := case
      when not (p_payload ? 'notes') then v_existing.notes
      when jsonb_typeof(p_payload->'notes') = 'string' and btrim(p_payload->>'notes') <> '' then left(btrim(p_payload->>'notes'), 500)
      else null
    end;

    if v_name is null
       or v_currency not in ('COP', 'USD', 'EUR')
       or v_target_minor <= 0
       or v_allocated_minor < 0
       or v_priority not between 1 and 10000 then
      raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
    end if;

    update treasury.sinking_funds
    set name = v_name,
        currency = v_currency,
        target_minor = v_target_minor,
        allocated_minor = v_allocated_minor,
        target_date = v_target_date,
        priority = v_priority,
        archived = v_archived,
        notes = v_notes,
        updated_at = now()
    where id = v_id and owner_id = v_owner
    returning * into v_saved;
  else
    v_name := treasury.clean_label_text(p_payload->>'name', 120);
    v_currency := upper(btrim(coalesce(p_payload->>'currency', 'COP')));

    if v_name is null
       or v_currency not in ('COP', 'USD', 'EUR')
       or jsonb_typeof(p_payload->'target_minor') is distinct from 'number' then
      raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
    end if;

    v_target_minor := (p_payload->>'target_minor')::bigint;
    if p_payload ? 'allocated_minor' then
      if jsonb_typeof(p_payload->'allocated_minor') <> 'number' then
        raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
      end if;
      v_allocated_minor := (p_payload->>'allocated_minor')::bigint;
    else
      v_allocated_minor := 0;
    end if;

    v_target_date := case
      when coalesce(p_payload->>'target_date', '') ~ '^\d{4}-\d{2}-\d{2}$' then (p_payload->>'target_date')::date
      else null
    end;
    v_priority := case
      when p_payload ? 'priority' and jsonb_typeof(p_payload->'priority') = 'number' then (p_payload->>'priority')::integer
      else 100
    end;
    v_archived := coalesce((p_payload->>'archived')::boolean, false);
    v_notes := case
      when p_payload ? 'notes' and jsonb_typeof(p_payload->'notes') = 'string' and btrim(p_payload->>'notes') <> ''
      then left(btrim(p_payload->>'notes'), 500)
      else null
    end;

    if v_target_minor <= 0 or v_allocated_minor < 0 or v_priority not between 1 and 10000 then
      raise exception 'TREASURY_INVALID_SINKING_FUND' using errcode = '22023';
    end if;

    insert into treasury.sinking_funds (
      owner_id, name, currency, target_minor, allocated_minor, target_date, priority, archived, notes
    )
    values (
      v_owner, v_name, v_currency, v_target_minor, v_allocated_minor, v_target_date, v_priority, v_archived, v_notes
    )
    returning * into v_saved;
    v_created := true;
  end if;

  return jsonb_build_object(
    'id', v_saved.id,
    'created', v_created,
    'target_minor', v_saved.target_minor,
    'allocated_minor', v_saved.allocated_minor,
    'archived', v_saved.archived
  );
end;
$$;

-- 6. Extend Sentinel promotion wrapper (preserving all migration 08 behavior) to atomically link
--    and settle a confirmed Memory occurrence in the same transaction.
create or replace function public.treasury_sentinel_promote_with_alias(p_inbox_id uuid, p_payload jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid := treasury.assert_owner_aal2();
  v_promoted boolean;
  v_aliases jsonb;
  v_occurrence_id uuid;
  v_promoted_entry_id uuid;
begin
  if p_payload ? 'remember_card' and jsonb_typeof(p_payload->'remember_card') is distinct from 'boolean' then
    raise sqlstate '22023';
  end if;

  if p_payload ? 'memory_occurrence_id' and jsonb_typeof(p_payload->'memory_occurrence_id') <> 'null' then
    if jsonb_typeof(p_payload->'memory_occurrence_id') <> 'string'
       or btrim(p_payload->>'memory_occurrence_id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise sqlstate '22023';
    end if;
    v_occurrence_id := btrim(p_payload->>'memory_occurrence_id')::uuid;
  end if;

  v_promoted := public.treasury_sentinel_promote(p_inbox_id, p_payload - 'remember_card' - 'memory_occurrence_id');

  if v_promoted and p_payload->'remember_card' = 'true'::jsonb then
    select coalesce(jsonb_agg(jsonb_build_object('kind', hint.kind, 'value', hint.value)), '[]'::jsonb)
    into v_aliases
    from treasury.ingestion_inbox i
    cross join lateral (values
      ('last4', i.account_hint_last4),
      ('wallet_name', i.wallet_card_name),
      ('product_hint', i.account_product_hint)
    ) hint(kind, value)
    where i.id = p_inbox_id
      and treasury.card_identity_text(hint.value) is not null
      and (hint.kind <> 'last4' or hint.value ~ '^[0-9]{4}$');
    perform treasury.write_card_aliases(v_owner, (p_payload->>'account_id')::uuid, v_aliases, false);
  end if;

  if v_promoted and v_occurrence_id is not null then
    select i.promoted_entry_id into v_promoted_entry_id
    from treasury.ingestion_inbox i
    where i.id = p_inbox_id;

    if v_promoted_entry_id is not null then
      perform public.treasury_memory_settle_occurrence(
        v_occurrence_id,
        jsonb_build_object(
          'status', 'paid',
          'journal_entry_id', v_promoted_entry_id
        )
      );
    end if;
  end if;

  return v_promoted;
end;
$$;

-- 7. Least-privilege function grants.
revoke all on function
  treasury.ensure_system_accounts(uuid, text),
  treasury.is_entry_active(uuid, uuid),
  treasury.compute_share_minor(bigint, text, bigint),
  treasury.clamp_month_due_date(date, smallint),
  treasury.sync_occurrence_shares(uuid, uuid, bigint)
  from public, anon, authenticated, service_role;

revoke all on function
  public.treasury_memory_overview(date),
  public.treasury_memory_save_commitment(jsonb),
  public.treasury_memory_archive_commitment(uuid),
  public.treasury_memory_settle_occurrence(uuid, jsonb),
  public.treasury_memory_settle_shared_share(uuid, jsonb),
  public.treasury_memory_save_iou(jsonb),
  public.treasury_memory_settle_iou(uuid, jsonb),
  public.treasury_memory_save_installment(jsonb),
  public.treasury_memory_advance_installment(uuid, integer),
  public.treasury_memory_save_sinking_fund(jsonb),
  public.treasury_sentinel_promote_with_alias(uuid, jsonb)
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_memory_overview(date),
  public.treasury_memory_save_commitment(jsonb),
  public.treasury_memory_archive_commitment(uuid),
  public.treasury_memory_settle_occurrence(uuid, jsonb),
  public.treasury_memory_settle_shared_share(uuid, jsonb),
  public.treasury_memory_save_iou(jsonb),
  public.treasury_memory_settle_iou(uuid, jsonb),
  public.treasury_memory_save_installment(jsonb),
  public.treasury_memory_advance_installment(uuid, integer),
  public.treasury_memory_save_sinking_fund(jsonb),
  public.treasury_sentinel_promote_with_alias(uuid, jsonb)
  to authenticated;

commit;
