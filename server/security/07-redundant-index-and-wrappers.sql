-- Apply after security 06, music 12, and cinema 02. Preserve migration history.
begin;
set local search_path = '';
set local lock_timeout = '5s';

do $$
declare
  duplicate_index regclass := to_regclass('homelab_private.muse_listens_user_recent');
  retained_index regclass := to_regclass('homelab_private.muse_listens_recent');
begin
  if duplicate_index is not null and (
    retained_index is null
    or not exists (select 1 from pg_catalog.pg_index where indexrelid = retained_index and indisvalid)
    or replace(pg_get_indexdef(duplicate_index), 'muse_listens_user_recent', 'muse_listens_recent')
       is distinct from pg_get_indexdef(retained_index)
  ) then
    raise exception 'Expected identical valid Muse listening index';
  end if;

  -- PL/pgSQL calls can lack dependency records. Check installed function bodies as well.
  if exists (
    select 1 from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname not in ('pg_catalog', 'information_schema')
      and p.prosrc ~ '\m(try_start_workspace_job|cinema_letterboxd_circle_feed)\M'
  ) then
    raise exception 'A deployed function still references a legacy queue or Cinema RPC';
  end if;
end;
$$;

drop index if exists homelab_private.muse_listens_user_recent;
drop function if exists public.cinema_letterboxd_circle_feed(integer) restrict;
drop function if exists homelab_private.try_start_workspace_job() restrict;
commit;
