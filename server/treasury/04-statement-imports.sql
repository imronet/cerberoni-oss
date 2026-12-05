-- CERBERONI: The Inner Sanctum -> The Treasury (Slice 2: Statement Imports & Reconciliation).
-- Adds treasury.statement_imports, active deduplication registry (supporting append-only revert + re-import),
-- and atomic batch import / revert / history RPCs.
-- Apply after server/treasury/03-vault-secondary-flag.sql.

begin;
set local search_path = '';

-- 1. Statement import batches metadata.
create table if not exists treasury.statement_imports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references auth.users(id) on delete restrict,
  account_id uuid not null references treasury.accounts(id) on delete restrict,
  source_format text not null check (source_format in ('xls', 'csv', 'pdf')),
  filename text not null check (char_length(trim(filename)) between 1 and 240),
  file_sha256 text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  period_start date,
  period_end date,
  opening_balance_minor bigint,
  closing_balance_minor bigint,
  tx_count integer not null default 0 check (tx_count >= 0),
  status text not null default 'committed' check (status in ('committed', 'reverted')),
  created_at timestamptz not null default now()
);

create index if not exists idx_treasury_statement_imports_owner_created
  on treasury.statement_imports (owner_id, created_at desc);

create index if not exists idx_treasury_statement_imports_owner_account
  on treasury.statement_imports (owner_id, account_id, created_at desc);

-- Link journal_entries.import_batch_id -> treasury.statement_imports(id) idempotently.
do $$
begin
  if not exists (
    select 1
    from pg_constraint c
    join pg_class t on t.oid = c.conrelid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = 'treasury'
      and t.relname = 'journal_entries'
      and c.conname = 'fk_treasury_journal_entries_import_batch'
  ) then
    alter table treasury.journal_entries
      add constraint fk_treasury_journal_entries_import_batch
      foreign key (import_batch_id) references treasury.statement_imports(id) on delete restrict;
  end if;
end;
$$;

create index if not exists idx_treasury_journal_entries_batch
  on treasury.journal_entries (owner_id, import_batch_id)
  where (import_batch_id is not null);

-- 2. Active deduplication registry.
-- Keeps treasury.journal_entries strictly append-only/immutable while allowing a reverted batch
-- to release its fingerprints so a corrected statement for the same period can be re-imported cleanly.
create table if not exists treasury.active_dedup_fingerprints (
  owner_id uuid not null references auth.users(id) on delete restrict,
  dedup_fingerprint text not null check (char_length(dedup_fingerprint) between 1 and 128),
  journal_entry_id uuid references treasury.journal_entries(id) on delete restrict,
  import_batch_id uuid references treasury.statement_imports(id) on delete restrict,
  created_at timestamptz not null default now(),
  primary key (owner_id, dedup_fingerprint)
);

create index if not exists idx_treasury_active_dedup_batch
  on treasury.active_dedup_fingerprints (owner_id, import_batch_id)
  where (import_batch_id is not null);

-- Replace rigid unique index on journal_entries with non-unique lookup index,
-- and backfill any pre-existing non-null fingerprints into active_dedup_fingerprints.
drop index if exists treasury.uq_treasury_journal_entries_dedup;

create index if not exists idx_treasury_journal_entries_dedup
  on treasury.journal_entries (owner_id, dedup_fingerprint)
  where (dedup_fingerprint is not null);

insert into treasury.active_dedup_fingerprints (owner_id, dedup_fingerprint, journal_entry_id, import_batch_id)
select je.owner_id, je.dedup_fingerprint, je.id, je.import_batch_id
from treasury.journal_entries je
where je.dedup_fingerprint is not null
  and je.status <> 'voided'
  and not exists (
    select 1 from treasury.journal_entries rev
    where rev.reversal_of_id = je.id and rev.owner_id = je.owner_id
  )
on conflict (owner_id, dedup_fingerprint) do nothing;

-- 3. Defense-in-depth RLS on statement_imports and active_dedup_fingerprints.
alter table treasury.statement_imports enable row level security;
alter table treasury.active_dedup_fingerprints enable row level security;

revoke all on treasury.statement_imports, treasury.active_dedup_fingerprints from public, anon, authenticated;

drop policy if exists treasury_imports_restrict_owner_aal2 on treasury.statement_imports;
create policy treasury_imports_restrict_owner_aal2
  on treasury.statement_imports
  as restrictive
  for all
  to authenticated
  using (treasury.is_owner_aal2() and owner_id = (select auth.uid()))
  with check (treasury.is_owner_aal2() and owner_id = (select auth.uid()));

drop policy if exists treasury_imports_owner_access on treasury.statement_imports;
create policy treasury_imports_owner_access
  on treasury.statement_imports
  as permissive
  for all
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

drop policy if exists treasury_dedup_restrict_owner_aal2 on treasury.active_dedup_fingerprints;
create policy treasury_dedup_restrict_owner_aal2
  on treasury.active_dedup_fingerprints
  as restrictive
  for all
  to authenticated
  using (treasury.is_owner_aal2() and owner_id = (select auth.uid()))
  with check (treasury.is_owner_aal2() and owner_id = (select auth.uid()));

drop policy if exists treasury_dedup_owner_access on treasury.active_dedup_fingerprints;
create policy treasury_dedup_owner_access
  on treasury.active_dedup_fingerprints
  as permissive
  for all
  to authenticated
  using (owner_id = (select auth.uid()))
  with check (owner_id = (select auth.uid()));

-- Preserve unique-fingerprint enforcement for treasury_record_entry and other non-batch inserts.
-- Batch imports claim fingerprints before inserting journal entries so duplicates can be skipped.
create or replace function treasury.register_non_batch_fingerprint()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into treasury.active_dedup_fingerprints (owner_id, dedup_fingerprint, journal_entry_id)
  values (new.owner_id, new.dedup_fingerprint, new.id);
  return null;
end;
$$;

revoke all on function treasury.register_non_batch_fingerprint() from public, anon, authenticated, service_role;

drop trigger if exists trg_register_non_batch_fingerprint on treasury.journal_entries;
create trigger trg_register_non_batch_fingerprint
  after insert on treasury.journal_entries
  for each row
  when (new.import_batch_id is null and new.dedup_fingerprint is not null and new.status <> 'voided')
  execute function treasury.register_non_batch_fingerprint();

-- 4. Public RPCs (SECURITY DEFINER, set search_path = '', first statement assert_owner_aal2()).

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
    if jsonb_typeof(v_entry) <> 'object' or jsonb_typeof(v_entry->'postings') is distinct from 'array' then
      raise exception 'TREASURY_INVALID_ENTRY' using errcode = '22023';
    end if;

    if jsonb_array_length(v_entry->'postings') < 2 or jsonb_array_length(v_entry->'postings') > 16 then
      raise exception 'TREASURY_INVALID_POSTINGS_COUNT' using errcode = '22023';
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
  set tx_count = v_inserted
  where id = v_batch_id and owner_id = v_owner;

  return jsonb_build_object(
    'batch_id', v_batch_id,
    'inserted', v_inserted,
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
  v_desc text;
  v_reversed_count integer := 0;
begin
  v_owner := treasury.assert_owner_aal2();

  if p_batch_id is null then
    raise exception 'TREASURY_INVALID_BATCH' using errcode = '22023';
  end if;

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

create or replace function public.treasury_import_history(
  p_limit integer default 20
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
  v_limit integer := greatest(1, least(coalesce(p_limit, 20), 50));
  v_batches jsonb;
begin
  v_owner := treasury.assert_owner_aal2();

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', b.id,
    'account_id', b.account_id,
    'account_name', b.account_name,
    'institution', b.institution,
    'currency', b.currency,
    'source_format', b.source_format,
    'filename', b.filename,
    'file_sha256', b.file_sha256,
    'period_start', b.period_start,
    'period_end', b.period_end,
    'opening_balance_minor', b.opening_balance_minor,
    'closing_balance_minor', b.closing_balance_minor,
    'tx_count', b.tx_count,
    'status', b.status,
    'created_at', b.created_at
  ) order by b.created_at desc), '[]'::jsonb)
  into v_batches
  from (
    select
      si.*,
      a.name as account_name,
      a.institution,
      a.currency
    from treasury.statement_imports si
    join treasury.accounts a on a.id = si.account_id
    where si.owner_id = v_owner and a.owner_id = v_owner
    order by si.created_at desc
    limit v_limit
  ) b;

  return jsonb_build_object('batches', v_batches);
end;
$$;

-- 5. Least-privilege function grants.
revoke all on function
  public.treasury_import_statement_batch(jsonb),
  public.treasury_revert_import_batch(uuid, text),
  public.treasury_import_history(integer)
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_import_statement_batch(jsonb),
  public.treasury_revert_import_batch(uuid, text),
  public.treasury_import_history(integer)
  to authenticated;

commit;
