-- CERBERONI: The Inner Sanctum -> The Treasury (Deterministic Recategorizer & Rules).
-- Adds immutable raw_description vs editable display_name on treasury.journal_entries,
-- private deterministic treasury.categorization_rules, guarded reclassification RPCs
-- (single + bounded batch), and uncategorized_only ledger filtering.
-- Apply after server/treasury/10-sentinel-rappi-family-dedup.sql. Keep treasury private.

begin;
set local search_path = '';

-- 1. Immutable raw_description, editable display_name, and reclassification audit timestamps.
alter table treasury.journal_entries
  add column if not exists raw_description text,
  add column if not exists display_name text,
  add column if not exists updated_at timestamptz,
  add column if not exists reclassified_at timestamptz;

-- Helper: deterministic category_slug derived from a system or custom category account name.
create or replace function treasury.category_slug_for_account(p_account_name text)
returns text
language sql
immutable
set search_path = ''
as $$
  select case p_account_name
    when 'Expense:Food' then 'food'
    when 'Expense:Transport' then 'transport'
    when 'Expense:Housing' then 'housing'
    when 'Expense:Utilities' then 'utilities'
    when 'Expense:Entertainment' then 'entertainment'
    when 'Expense:Health' then 'health'
    when 'Expense:Shopping' then 'shopping'
    when 'Expense:Subscriptions' then 'subscriptions'
    when 'Expense:Taxes:GMF' then 'gmf'
    when 'Expense:FinanceCharges' then 'finance_charges'
    when 'Expense:Other' then 'other'
    when 'Income:Salary' then 'salary'
    when 'Income:Other' then 'other_income'
    else nullif(left(trim(both '_' from regexp_replace(lower(coalesce(p_account_name, '')), '[^a-z0-9]+', '_', 'g')), 80), '')
  end;
$$;

-- Helper: validate single-line clean label (no control chars, no Unicode bidi overrides).
create or replace function treasury.clean_label_text(p_value text, p_max_len integer default 240)
returns text
language sql
immutable
set search_path = ''
as $$
  select case
    when p_value is not null
      and char_length(btrim(p_value)) between 1 and p_max_len
      and p_value !~ '[[:cntrl:]]'
      and p_value !~ U&'[\202A-\202E\2066-\2069]'
    then btrim(p_value)
  end;
$$;

-- Trigger: initialize raw_description and display_name cleanly on INSERT for backward compatibility.
create or replace function treasury.init_journal_entry_descriptions()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.raw_description is null or btrim(new.raw_description) = '' then
    new.raw_description := new.description;
  else
    new.raw_description := left(btrim(new.raw_description), 240);
  end if;

  if new.display_name is null or btrim(new.display_name) = '' then
    new.display_name := new.description;
  else
    new.display_name := left(btrim(new.display_name), 240);
  end if;

  if new.description is null or btrim(new.description) = '' then
    new.description := new.display_name;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_journal_entries_init_descriptions on treasury.journal_entries;
create trigger trg_journal_entries_init_descriptions
  before insert on treasury.journal_entries
  for each row
  execute function treasury.init_journal_entry_descriptions();

-- 2. Update immutability triggers BEFORE backfilling existing rows.
-- Preserves strict append-only guarantees while allowing:
--   - One-time idempotent backfill when old.raw_description is null.
--   - Controlled statement batch revert (existing Slice 3B invariant).
--   - Guarded reclassification (display_name, description, category_slug, updated_at, reclassified_at)
--     exclusively via public.treasury_reclassify_entry / treasury_reclassify_batch on non-void, non-reversal entries.
--   - Controlled provisional status promotion and Sentinel enrichment (preserving raw_description).
create or replace function treasury.enforce_journal_entry_immutability()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'TREASURY_APPEND_ONLY' using errcode = '42501';
  end if;

  if new.id is distinct from old.id
     or new.owner_id is distinct from old.owner_id
     or new.booking_date is distinct from old.booking_date
     or new.entry_kind is distinct from old.entry_kind
     or new.reversal_of_id is distinct from old.reversal_of_id
     or new.source is distinct from old.source
     or new.created_at is distinct from old.created_at then
    raise exception 'TREASURY_ENTRY_IDENTITY_IMMUTABLE' using errcode = '42501';
  end if;

  -- One-time backfill of raw_description / display_name from legacy description.
  if old.raw_description is null
     and new.raw_description is not null
     and new.raw_description = old.description
     and new.display_name = coalesce(old.display_name, old.description)
     and (to_jsonb(new) - array['raw_description', 'display_name'])
         = (to_jsonb(old) - array['raw_description', 'display_name']) then
    return new;
  end if;

  -- raw_description is strictly immutable once populated.
  if new.raw_description is distinct from old.raw_description then
    raise exception 'TREASURY_RAW_DESCRIPTION_IMMUTABLE' using errcode = '42501';
  end if;

  -- Existing Slice 3B statement batch revert path (reconciled -> provisional).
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

  -- Guarded reclassification path on provisional or reconciled non-void, non-reversal entries.
  if old.status in ('provisional', 'reconciled')
     and old.entry_kind <> 'reversal'
     and coalesce(current_setting('treasury.reclassifying_entry_id', true), '') = old.id::text
     and (to_jsonb(new) - array['display_name', 'description', 'category_slug', 'updated_at', 'reclassified_at'])
         = (to_jsonb(old) - array['display_name', 'description', 'category_slug', 'updated_at', 'reclassified_at']) then
    return new;
  end if;

  if old.status <> 'provisional' then
    raise exception 'TREASURY_ENTRY_IMMUTABLE' using errcode = '42501';
  end if;

  if new.status in ('reconciled', 'voided') then
    return new;
  end if;

  if new.status = 'provisional'
     and (to_jsonb(new) - array['description', 'display_name', 'original_fx_currency', 'original_fx_amount_minor', 'updated_at'])
         = (to_jsonb(old) - array['description', 'display_name', 'original_fx_currency', 'original_fx_amount_minor', 'updated_at']) then
    -- Keep display_name synchronized when Sentinel auto-enriches an unedited provisional description.
    if new.description is distinct from old.description
       and new.display_name is not distinct from old.display_name
       and old.display_name = old.description then
      new.display_name := new.description;
    end if;
    return new;
  end if;

  raise exception 'TREASURY_PROVISIONAL_MUTATION_FORBIDDEN' using errcode = '42501';
end;
$$;

-- Backfill existing rows cleanly without losing any historical description.
update treasury.journal_entries
set raw_description = description,
    display_name = coalesce(display_name, description)
where raw_description is null;

alter table treasury.journal_entries
  alter column raw_description set not null,
  alter column display_name set not null;

do $$
begin
  if not exists (
    select 1
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'treasury'
      and t.relname = 'journal_entries'
      and c.conname = 'chk_treasury_journal_entries_raw_description'
  ) then
    alter table treasury.journal_entries
      add constraint chk_treasury_journal_entries_raw_description
      check (char_length(btrim(raw_description)) between 1 and 240);
  end if;

  if not exists (
    select 1
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'treasury'
      and t.relname = 'journal_entries'
      and c.conname = 'chk_treasury_journal_entries_display_name'
  ) then
    alter table treasury.journal_entries
      add constraint chk_treasury_journal_entries_display_name
      check (char_length(btrim(display_name)) between 1 and 240);
  end if;
end;
$$;

-- Guarded posting immutability trigger:
--   - DELETE is unconditionally blocked.
--   - UPDATE is blocked EXCEPT swapping account_id between two owner-accessible category accounts
--     of the exact same account_type ('expense' or 'income') and currency during a guarded reclassification
--     on a non-void, non-reversal entry. Amounts, currencies, and all asset/liability/equity/fx legs stay immutable.
create or replace function treasury.enforce_posting_immutability()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old_acct treasury.accounts%rowtype;
  v_new_acct treasury.accounts%rowtype;
  v_entry treasury.journal_entries%rowtype;
begin
  if tg_op = 'DELETE' then
    raise exception 'TREASURY_APPEND_ONLY' using errcode = '42501';
  end if;

  if coalesce(current_setting('treasury.reclassifying_entry_id', true), '') = old.journal_entry_id::text
     and new.id = old.id
     and new.journal_entry_id = old.journal_entry_id
     and new.owner_id = old.owner_id
     and new.currency = old.currency
     and new.amount_minor = old.amount_minor
     and new.account_id is distinct from old.account_id then
    select * into v_entry
    from treasury.journal_entries je
    where je.id = old.journal_entry_id
      and je.owner_id = old.owner_id;

    select * into v_old_acct
    from treasury.accounts a
    where a.id = old.account_id
      and a.owner_id = old.owner_id;

    select * into v_new_acct
    from treasury.accounts a
    where a.id = new.account_id
      and a.owner_id = old.owner_id;

    if v_entry.id is not null
       and v_entry.status in ('provisional', 'reconciled')
       and v_entry.entry_kind in ('expense', 'income', 'fee_or_tax')
       and v_old_acct.id is not null
       and v_new_acct.id is not null
       and not v_new_acct.is_archived
       and v_old_acct.account_type in ('expense', 'income')
       and v_new_acct.account_type = v_old_acct.account_type
       and v_new_acct.currency = old.currency then
      return new;
    end if;
  end if;

  raise exception 'TREASURY_APPEND_ONLY' using errcode = '42501';
end;
$$;

-- 3. Private deterministic categorization rules table.
create table if not exists treasury.categorization_rules (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  match_pattern text not null check (
    char_length(btrim(match_pattern)) between 1 and 80
    and match_pattern !~ '[[:cntrl:]]'
    and match_pattern !~ U&'[\202A-\202E\2066-\2069]'
    and treasury.ledger_search_text(match_pattern) <> ''
  ),
  match_pattern_key text generated always as (treasury.ledger_search_text(match_pattern)) stored check (match_pattern_key <> ''),
  match_kind text not null default 'contains' check (match_kind in ('contains', 'exact')),
  direction text check (direction is null or direction in ('outflow', 'inflow')),
  target_category_account_id uuid not null,
  display_name text check (
    display_name is null
    or (
      char_length(btrim(display_name)) between 1 and 120
      and display_name !~ '[[:cntrl:]]'
      and display_name !~ U&'[\202A-\202E\2066-\2069]'
    )
  ),
  priority integer not null default 100 check (priority between 1 and 10000),
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint fk_treasury_categorization_rules_target_account
    foreign key (owner_id, target_category_account_id)
    references treasury.accounts(owner_id, id) on delete restrict
);

create index if not exists idx_treasury_categorization_rules_owner_priority
  on treasury.categorization_rules (owner_id, active, priority asc, id asc);

create unique index if not exists uq_treasury_categorization_rules_owner_pattern
  on treasury.categorization_rules (owner_id, match_kind, coalesce(direction, ''), match_pattern_key);

alter table treasury.categorization_rules enable row level security;
revoke all on treasury.categorization_rules from public, anon, authenticated, service_role;

drop policy if exists treasury_categorization_rules_restrict_owner_aal2 on treasury.categorization_rules;
create policy treasury_categorization_rules_restrict_owner_aal2
  on treasury.categorization_rules
  as restrictive
  for all
  to authenticated
  using (owner_id = (select auth.uid()) and treasury.is_owner_aal2())
  with check (owner_id = (select auth.uid()) and treasury.is_owner_aal2());

drop policy if exists treasury_categorization_rules_owner_access on treasury.categorization_rules;
create policy treasury_categorization_rules_owner_access
  on treasury.categorization_rules
  as permissive
  for all
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- 4. Internal atomic reclassification helper reused by single and batch RPCs.
create or replace function treasury.reclassify_entry_internal(
  p_owner uuid,
  p_entry_id uuid,
  p_payload jsonb
)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  v_entry treasury.journal_entries%rowtype;
  v_has_display_name boolean;
  v_display_name text;
  v_has_target boolean;
  v_target_raw text;
  v_requested_target_id uuid;
  v_target_acct treasury.accounts%rowtype;
  v_resolved_target_id uuid;
  v_resolved_target_name text;
  v_cat_count integer;
  v_old_cat_id uuid;
  v_old_cat_type text;
  v_old_cat_currency text;
  v_new_slug text;
  v_now timestamptz := now();
begin
  if p_entry_id is null or p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_RECLASSIFY' using errcode = '22023';
  end if;

  v_has_display_name := p_payload ? 'display_name' and jsonb_typeof(p_payload->'display_name') <> 'null';
  if v_has_display_name then
    if jsonb_typeof(p_payload->'display_name') <> 'string' then
      raise exception 'TREASURY_INVALID_RECLASSIFY' using errcode = '22023';
    end if;
    v_display_name := treasury.clean_label_text(p_payload->>'display_name', 240);
    if v_display_name is null then
      raise exception 'TREASURY_INVALID_RECLASSIFY' using errcode = '22023';
    end if;
  end if;

  v_has_target := p_payload ? 'target_category_account_id' and jsonb_typeof(p_payload->'target_category_account_id') <> 'null';
  if v_has_target then
    if jsonb_typeof(p_payload->'target_category_account_id') <> 'string' then
      raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
    end if;
    v_target_raw := btrim(p_payload->>'target_category_account_id');
    if v_target_raw !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
    end if;
    v_requested_target_id := v_target_raw::uuid;
  end if;

  if not v_has_display_name and not v_has_target then
    raise exception 'TREASURY_INVALID_RECLASSIFY' using errcode = '22023';
  end if;

  select * into v_entry
  from treasury.journal_entries je
  where je.id = p_entry_id
    and je.owner_id = p_owner
  for update;

  if not found then
    raise exception 'TREASURY_ENTRY_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_entry.status = 'voided'
     or v_entry.entry_kind = 'reversal'
     or exists (
       select 1
       from treasury.journal_entries rev
       where rev.reversal_of_id = v_entry.id
         and rev.owner_id = p_owner
     ) then
    raise exception 'TREASURY_CANNOT_RECLASSIFY_ENTRY' using errcode = '22023';
  end if;

  if v_has_target then
    if v_entry.entry_kind not in ('expense', 'income', 'fee_or_tax') then
      raise exception 'TREASURY_ENTRY_NOT_CATEGORIZABLE' using errcode = '22023';
    end if;

    select
      count(*)::integer,
      min(cat.account_id::text)::uuid,
      min(cat.account_type),
      min(cat.currency)
    into v_cat_count, v_old_cat_id, v_old_cat_type, v_old_cat_currency
    from (
      select distinct p.account_id, a.account_type, p.currency
      from treasury.postings p
      join treasury.accounts a on a.id = p.account_id and a.owner_id = p_owner
      where p.journal_entry_id = v_entry.id
        and p.owner_id = p_owner
        and a.account_type in ('expense', 'income')
    ) cat;

    if v_cat_count <> 1 or v_old_cat_id is null then
      raise exception 'TREASURY_ENTRY_NOT_CATEGORIZABLE' using errcode = '22023';
    end if;

    select * into v_target_acct
    from treasury.accounts a
    where a.id = v_requested_target_id
      and a.owner_id = p_owner
      and not a.is_archived;

    if not found
       or v_target_acct.account_type not in ('expense', 'income')
       or v_target_acct.account_type <> v_old_cat_type then
      raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
    end if;

    if v_target_acct.currency = v_old_cat_currency then
      v_resolved_target_id := v_target_acct.id;
      v_resolved_target_name := v_target_acct.name;
    elsif v_target_acct.is_system then
      perform treasury.ensure_system_accounts(p_owner, v_old_cat_currency);
      select a.id, a.name
      into v_resolved_target_id, v_resolved_target_name
      from treasury.accounts a
      where a.owner_id = p_owner
        and a.is_system
        and a.name = v_target_acct.name
        and a.currency = v_old_cat_currency
        and a.account_type = v_old_cat_type
        and not a.is_archived;
      if v_resolved_target_id is null then
        raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
      end if;
    else
      raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
    end if;

    v_new_slug := treasury.category_slug_for_account(v_resolved_target_name);
  end if;

  perform set_config('treasury.reclassifying_entry_id', v_entry.id::text, true);

  if v_resolved_target_id is not null and v_resolved_target_id <> v_old_cat_id then
    update treasury.postings
    set account_id = v_resolved_target_id
    where journal_entry_id = v_entry.id
      and owner_id = p_owner
      and account_id = v_old_cat_id
      and currency = v_old_cat_currency;

    update treasury.statement_reconciliations
    set offset_account_id = v_resolved_target_id
    where entry_id = v_entry.id
      and owner_id = p_owner
      and offset_account_id = v_old_cat_id;
  end if;

  update treasury.journal_entries
  set display_name = coalesce(v_display_name, display_name),
      description = coalesce(v_display_name, description),
      category_slug = coalesce(v_new_slug, category_slug),
      updated_at = v_now,
      reclassified_at = v_now
  where id = v_entry.id
    and owner_id = p_owner
  returning * into v_entry;

  perform set_config('treasury.reclassifying_entry_id', '', true);

  return jsonb_build_object(
    'id', v_entry.id,
    'display_name', v_entry.display_name,
    'raw_description', v_entry.raw_description,
    'category_slug', v_entry.category_slug,
    'target_category_account_id', coalesce(v_resolved_target_id, v_old_cat_id),
    'updated_at', v_entry.updated_at,
    'reclassified_at', v_entry.reclassified_at
  );
end;
$$;

-- 5. Public 1-hop RPCs for reclassification and deterministic categorization rules.

create or replace function public.treasury_reclassify_entry(
  p_entry_id uuid,
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  v_owner := treasury.assert_owner_aal2();
  return treasury.reclassify_entry_internal(v_owner, p_entry_id, p_payload);
end;
$$;

create or replace function public.treasury_reclassify_batch(
  p_entry_ids uuid[],
  p_payload jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_seen uuid[] := '{}'::uuid[];
  v_updated uuid[] := '{}'::uuid[];
begin
  v_owner := treasury.assert_owner_aal2();

  if p_entry_ids is null
     or cardinality(p_entry_ids) < 1
     or cardinality(p_entry_ids) > 100 then
    raise exception 'TREASURY_INVALID_BATCH_SIZE' using errcode = '22023';
  end if;

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_RECLASSIFY' using errcode = '22023';
  end if;

  foreach v_id in array p_entry_ids loop
    if v_id is null then
      raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
    end if;
    if v_id = any(v_seen) then
      continue;
    end if;
    v_seen := array_append(v_seen, v_id);
    perform treasury.reclassify_entry_internal(v_owner, v_id, p_payload);
    v_updated := array_append(v_updated, v_id);
  end loop;

  return jsonb_build_object(
    'updated_count', coalesce(cardinality(v_updated), 0),
    'entry_ids', to_jsonb(v_updated)
  );
end;
$$;

create or replace function public.treasury_categorization_rules_list()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_rules jsonb;
begin
  v_owner := treasury.assert_owner_aal2();

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id,
    'match_pattern', r.match_pattern,
    'match_kind', r.match_kind,
    'direction', r.direction,
    'target_category_account_id', r.target_category_account_id,
    'target_category_account_name', a.name,
    'target_category_account_type', a.account_type,
    'target_category_currency', a.currency,
    'target_category_slug', treasury.category_slug_for_account(a.name),
    'display_name', r.display_name,
    'priority', r.priority,
    'active', r.active,
    'created_at', r.created_at,
    'updated_at', r.updated_at
  ) order by r.priority asc, (r.match_kind = 'exact') desc, char_length(r.match_pattern_key) desc, r.created_at asc, r.id asc), '[]'::jsonb)
  into v_rules
  from treasury.categorization_rules r
  join treasury.accounts a on a.id = r.target_category_account_id and a.owner_id = v_owner
  where r.owner_id = v_owner;

  return jsonb_build_object('rules', v_rules);
end;
$$;

create or replace function public.treasury_categorization_rule_save(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_id uuid;
  v_pattern text;
  v_pattern_key text;
  v_match_kind text;
  v_direction text;
  v_target_raw text;
  v_target_id uuid;
  v_target_acct treasury.accounts%rowtype;
  v_display_name text;
  v_priority integer;
  v_active boolean;
  v_saved treasury.categorization_rules%rowtype;
  v_created boolean := false;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_payload is null or jsonb_typeof(p_payload) <> 'object' then
    raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
  end if;

  if p_payload ? 'id' and jsonb_typeof(p_payload->'id') <> 'null' then
    if jsonb_typeof(p_payload->'id') <> 'string'
       or btrim(p_payload->>'id') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
    end if;
    v_id := btrim(p_payload->>'id')::uuid;
  end if;

  if jsonb_typeof(p_payload->'match_pattern') is distinct from 'string' then
    raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
  end if;
  v_pattern := treasury.clean_label_text(p_payload->>'match_pattern', 80);
  v_pattern_key := treasury.ledger_search_text(v_pattern);
  if v_pattern is null or v_pattern_key = '' then
    raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
  end if;

  v_match_kind := lower(btrim(coalesce(p_payload->>'match_kind', 'contains')));
  if v_match_kind not in ('contains', 'exact') then
    raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
  end if;

  if p_payload ? 'direction' and jsonb_typeof(p_payload->'direction') <> 'null' then
    v_direction := nullif(lower(btrim(p_payload->>'direction')), '');
    if v_direction is not null and v_direction not in ('outflow', 'inflow') then
      raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
    end if;
  else
    v_direction := null;
  end if;

  if jsonb_typeof(p_payload->'target_category_account_id') is distinct from 'string' then
    raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
  end if;
  v_target_raw := btrim(p_payload->>'target_category_account_id');
  if v_target_raw !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
  end if;
  v_target_id := v_target_raw::uuid;

  select * into v_target_acct
  from treasury.accounts a
  where a.id = v_target_id
    and a.owner_id = v_owner
    and not a.is_archived;

  if not found or v_target_acct.account_type not in ('expense', 'income') then
    raise exception 'TREASURY_INVALID_CATEGORY_ACCOUNT' using errcode = '22023';
  end if;

  if (v_direction = 'outflow' and v_target_acct.account_type <> 'expense')
     or (v_direction = 'inflow' and v_target_acct.account_type <> 'income') then
    raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
  end if;

  if p_payload ? 'display_name' and jsonb_typeof(p_payload->'display_name') <> 'null' then
    if jsonb_typeof(p_payload->'display_name') <> 'string' then
      raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
    end if;
    if btrim(p_payload->>'display_name') = '' then
      v_display_name := null;
    else
      v_display_name := treasury.clean_label_text(p_payload->>'display_name', 120);
      if v_display_name is null then
        raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
      end if;
    end if;
  else
    v_display_name := null;
  end if;

  if p_payload ? 'priority' and jsonb_typeof(p_payload->'priority') <> 'null' then
    if jsonb_typeof(p_payload->'priority') <> 'number'
       or p_payload->>'priority' !~ '^[0-9]+$' then
      raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
    end if;
    v_priority := (p_payload->>'priority')::integer;
    if v_priority not between 1 and 10000 then
      raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
    end if;
  else
    v_priority := 100;
  end if;

  if p_payload ? 'active' and jsonb_typeof(p_payload->'active') <> 'null' then
    if jsonb_typeof(p_payload->'active') <> 'boolean' then
      raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
    end if;
    v_active := (p_payload->>'active')::boolean;
  else
    v_active := true;
  end if;

  if v_id is not null then
    update treasury.categorization_rules
    set match_pattern = v_pattern,
        match_kind = v_match_kind,
        direction = v_direction,
        target_category_account_id = v_target_acct.id,
        display_name = v_display_name,
        priority = v_priority,
        active = v_active,
        updated_at = now()
    where id = v_id
      and owner_id = v_owner
    returning * into v_saved;

    if not found then
      raise exception 'TREASURY_RULE_NOT_FOUND' using errcode = 'P0002';
    end if;
  else
    select * into v_saved
    from treasury.categorization_rules r
    where r.owner_id = v_owner
      and r.match_kind = v_match_kind
      and coalesce(r.direction, '') = coalesce(v_direction, '')
      and r.match_pattern_key = v_pattern_key;

    if found then
      update treasury.categorization_rules
      set match_pattern = v_pattern,
          target_category_account_id = v_target_acct.id,
          display_name = v_display_name,
          priority = v_priority,
          active = v_active,
          updated_at = now()
      where id = v_saved.id
        and owner_id = v_owner
      returning * into v_saved;
    else
      insert into treasury.categorization_rules (
        owner_id, match_pattern, match_kind, direction,
        target_category_account_id, display_name, priority, active
      )
      values (
        v_owner, v_pattern, v_match_kind, v_direction,
        v_target_acct.id, v_display_name, v_priority, v_active
      )
      returning * into v_saved;
      v_created := true;
    end if;
  end if;

  return jsonb_build_object(
    'created', v_created,
    'rule', jsonb_build_object(
      'id', v_saved.id,
      'match_pattern', v_saved.match_pattern,
      'match_kind', v_saved.match_kind,
      'direction', v_saved.direction,
      'target_category_account_id', v_saved.target_category_account_id,
      'target_category_account_name', v_target_acct.name,
      'target_category_account_type', v_target_acct.account_type,
      'target_category_currency', v_target_acct.currency,
      'target_category_slug', treasury.category_slug_for_account(v_target_acct.name),
      'display_name', v_saved.display_name,
      'priority', v_saved.priority,
      'active', v_saved.active,
      'created_at', v_saved.created_at,
      'updated_at', v_saved.updated_at
    )
  );
end;
$$;

create or replace function public.treasury_categorization_rule_delete(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_deleted boolean;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_id is null then
    raise exception 'TREASURY_INVALID_RULE' using errcode = '22023';
  end if;

  delete from treasury.categorization_rules
  where id = p_id
    and owner_id = v_owner;

  v_deleted := found;
  return jsonb_build_object('id', p_id, 'deleted', v_deleted);
end;
$$;

-- 6. Preserve raw_description and display_name cleanly in entry creation RPCs (backward compatible).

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
  v_raw_description text;
  v_display_name text;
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
  v_display_name := coalesce(nullif(left(trim(coalesce(p_payload->>'display_name', '')), 240), ''), v_description);
  v_raw_description := coalesce(nullif(left(trim(coalesce(p_payload->>'raw_description', '')), 240), ''), v_description);
  v_category := nullif(left(trim(coalesce(p_payload->>'category_slug', '')), 80), '');
  v_source := trim(coalesce(p_payload->>'source', 'manual'));
  v_dedup := nullif(left(trim(coalesce(p_payload->>'dedup_fingerprint', '')), 128), '');

  if v_kind not in ('expense', 'income', 'transfer', 'card_payment', 'fee_or_tax', 'fx_conversion', 'opening_balance')
     or v_status not in ('provisional', 'reconciled')
     or v_display_name = ''
     or v_raw_description = ''
     or v_source not in ('manual', 'xls_import', 'pdf_import', 'csv_import', 'email_worker', 'ios_sentinel') then
    raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
  end if;

  insert into treasury.journal_entries (
    owner_id, booking_date, entry_kind, status, description, raw_description, display_name, category_slug, source, dedup_fingerprint
  )
  values (
    v_owner, v_booking_date, v_kind, v_status, v_display_name, v_raw_description, v_display_name, v_category, v_source, v_dedup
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

create or replace function public.treasury_sentinel_promote(p_inbox_id uuid, p_payload jsonb)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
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
  v_raw_description text;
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

  v_raw_description := coalesce(nullif(left(trim(coalesce(v_alert.merchant_or_desc, '')), 240), ''), v_description);

  v_entry_id := (public.treasury_record_entry(jsonb_build_object(
    'booking_date', v_date,
    'entry_kind', v_kind,
    'status', 'provisional',
    'description', v_description,
    'display_name', v_description,
    'raw_description', v_raw_description,
    'category_slug', v_category,
    'source', v_alert.source_channel,
    'postings', jsonb_build_array(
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
  v_raw_description text;
  v_display_name text;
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
    v_display_name := coalesce(nullif(left(trim(coalesce(v_entry->>'display_name', '')), 240), ''), v_description);
    v_raw_description := coalesce(nullif(left(trim(coalesce(v_entry->>'raw_description', '')), 240), ''), v_description);
    v_category := nullif(left(trim(coalesce(v_entry->>'category_slug', '')), 80), '');
    v_source := trim(coalesce(v_entry->>'source', v_source_format || '_import'));
    v_dedup := nullif(left(trim(coalesce(v_entry->>'dedup_fingerprint', '')), 128), '');

    if v_kind not in ('expense', 'income', 'transfer', 'card_payment', 'fee_or_tax', 'fx_conversion')
       or v_display_name = ''
       or v_raw_description = ''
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
      owner_id, booking_date, entry_kind, status, description, raw_description, display_name, category_slug, source, import_batch_id, dedup_fingerprint
    )
    values (
      v_owner, v_booking_date, v_kind, 'reconciled', v_display_name, v_raw_description, v_display_name, v_category, v_source, v_batch_id, v_dedup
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

-- 7. Update Ledger read/cursor RPCs: return raw_description + display_name, search across both,
--    and support p_uncategorized_only filtering (replacing the 9-arg overload cleanly).

drop function if exists public.treasury_ledger_page(integer, uuid, text, text, text, jsonb, date, timestamptz, uuid);

create or replace function public.treasury_ledger_page(
  p_limit integer default 30,
  p_account_id uuid default null,
  p_entry_kind text default null,
  p_status text default null,
  p_query text default null,
  p_labels jsonb default '{}'::jsonb,
  p_before_date date default null,
  p_before_created_at timestamptz default null,
  p_before_id uuid default null,
  p_uncategorized_only boolean default false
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
  v_query text;
  v_uncategorized boolean := coalesce(p_uncategorized_only, false);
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
      and (not v_uncategorized or (
        j.status <> 'voided'
        and j.entry_kind in ('expense', 'income', 'fee_or_tax')
        and not exists (
          select 1 from treasury.journal_entries rev
          where rev.reversal_of_id = j.id and rev.owner_id = v_owner
        )
        and (
          j.category_slug is null
          or j.category_slug in ('other', 'other_income', 'uncategorized')
          or exists (
            select 1
            from treasury.postings p
            join treasury.accounts a on a.id = p.account_id and a.owner_id = v_owner
            where p.journal_entry_id = j.id
              and p.owner_id = v_owner
              and a.is_system
              and a.name in ('Expense:Other', 'Income:Other')
          )
        )
      ))
      and (v_query is null or strpos(treasury.ledger_search_text(concat_ws(' ',
        j.display_name, j.raw_description, j.description,
        p_labels->'categories'->>j.category_slug, j.category_slug,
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
        'description', f.description, 'raw_description', f.raw_description, 'display_name', f.display_name,
        'category_slug', f.category_slug, 'source', f.source,
        'reversal_of_id', f.reversal_of_id, 'created_at', f.created_at,
        'updated_at', f.updated_at, 'reclassified_at', f.reclassified_at,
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

-- Keep legacy offset RPC in lockstep with treasury_ledger_page entry shape and search semantics.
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
  v_query text := nullif(treasury.ledger_search_text(p_query), '');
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
        or strpos(treasury.ledger_search_text(concat_ws(' ', je.display_name, je.raw_description, je.description, je.category_slug)), v_query) > 0
        or exists (
          select 1
          from treasury.postings p
          join treasury.accounts a on a.id = p.account_id
          where p.journal_entry_id = je.id
            and p.owner_id = v_owner
            and a.owner_id = v_owner
            and strpos(treasury.ledger_search_text(concat_ws(' ', a.name, a.institution)), v_query) > 0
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
        or strpos(treasury.ledger_search_text(concat_ws(' ', je.display_name, je.raw_description, je.description, je.category_slug)), v_query) > 0
        or exists (
          select 1
          from treasury.postings p
          join treasury.accounts a on a.id = p.account_id
          where p.journal_entry_id = je.id
            and p.owner_id = v_owner
            and a.owner_id = v_owner
            and strpos(treasury.ledger_search_text(concat_ws(' ', a.name, a.institution)), v_query) > 0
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
    'raw_description', f.raw_description,
    'display_name', f.display_name,
    'category_slug', f.category_slug,
    'source', f.source,
    'reversal_of_id', f.reversal_of_id,
    'is_reversed', exists (
      select 1 from treasury.journal_entries rev
      where rev.reversal_of_id = f.id and rev.owner_id = v_owner
    ),
    'created_at', f.created_at,
    'updated_at', f.updated_at,
    'reclassified_at', f.reclassified_at,
    'postings', treasury.ledger_page_postings(f.id, f.reversal_of_id, v_owner)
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

-- 8. Least-privilege function grants.
revoke all on function
  treasury.category_slug_for_account(text),
  treasury.clean_label_text(text, integer),
  treasury.init_journal_entry_descriptions(),
  treasury.enforce_journal_entry_immutability(),
  treasury.enforce_posting_immutability(),
  treasury.reclassify_entry_internal(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;

revoke all on function
  public.treasury_reclassify_entry(uuid, jsonb),
  public.treasury_reclassify_batch(uuid[], jsonb),
  public.treasury_categorization_rules_list(),
  public.treasury_categorization_rule_save(jsonb),
  public.treasury_categorization_rule_delete(uuid),
  public.treasury_record_entry(jsonb),
  public.treasury_sentinel_promote(uuid, jsonb),
  public.treasury_import_statement_batch(jsonb),
  public.treasury_ledger_page(integer, uuid, text, text, text, jsonb, date, timestamptz, uuid, boolean),
  public.treasury_ledger_list(integer, integer, uuid, text, text, text)
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_reclassify_entry(uuid, jsonb),
  public.treasury_reclassify_batch(uuid[], jsonb),
  public.treasury_categorization_rules_list(),
  public.treasury_categorization_rule_save(jsonb),
  public.treasury_categorization_rule_delete(uuid),
  public.treasury_record_entry(jsonb),
  public.treasury_sentinel_promote(uuid, jsonb),
  public.treasury_import_statement_batch(jsonb),
  public.treasury_ledger_page(integer, uuid, text, text, text, jsonb, date, timestamptz, uuid, boolean),
  public.treasury_ledger_list(integer, integer, uuid, text, text, text)
  to authenticated;

commit;
