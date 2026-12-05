-- CERBERONI: The Inner Sanctum -> The Treasury (Slice 0: Security Foundation).
-- Creates private schema `treasury` (must remain EXCLUDED from PostgREST Exposed schemas),
-- defense-in-depth owner + AAL2 verification helpers, and server-side AAL2 check RPC.
-- Apply after server/cerberoni/04-inner-sanctum-mfa.sql.

begin;
set local search_path = '';

create schema if not exists treasury;

revoke all on schema treasury from public, anon, authenticated;
grant usage on schema treasury to service_role;

-- Fast boolean predicate for RESTRICTIVE RLS policies and internal checks.
-- Requires Google OAuth session, active owner (is_admin = true in homelab_private.accounts),
-- JWT aal = 'aal2', and at least one verified MFA factor in auth.mfa_factors.
create or replace function treasury.is_owner_aal2()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    (select auth.uid()) is not null
    and homelab_private.google_session()
    and exists (
      select 1
      from homelab_private.accounts a
      where a.email = homelab_private.account_email((select auth.uid()))
        and a.enabled
        and a.is_admin
    )
    and coalesce((select auth.jwt() ->> 'aal'), '') = 'aal2'
    and exists (
      select 1
      from auth.mfa_factors f
      where f.user_id = (select auth.uid())
        and f.status = 'verified'
    );
$$;

-- Mandatory first statement for every public.treasury_* SECURITY DEFINER RPC.
-- Separates owner authorization (42501 / TREASURY_FORBIDDEN) from step-up MFA (PT428 / TREASURY_AAL2_REQUIRED).
create or replace function treasury.assert_owner_aal2()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null
     or not homelab_private.google_session()
     or not exists (
       select 1
       from homelab_private.accounts a
       where a.email = homelab_private.account_email(v_uid)
         and a.enabled
         and a.is_admin
     ) then
    raise exception 'TREASURY_FORBIDDEN' using errcode = '42501';
  end if;

  if coalesce((select auth.jwt() ->> 'aal'), '') <> 'aal2'
     or not exists (
       select 1
       from auth.mfa_factors f
       where f.user_id = v_uid
         and f.status = 'verified'
     ) then
    raise exception 'TREASURY_AAL2_REQUIRED' using errcode = 'PT428';
  end if;

  return v_uid;
end;
$$;

-- Lightweight verification RPC used by Next.js /api/treasury/* server guards.
create or replace function public.treasury_check_aal2()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_owner uuid;
begin
  v_owner := treasury.assert_owner_aal2();
  return jsonb_build_object('ok', true, 'owner_id', v_owner);
end;
$$;

revoke all on function
  treasury.is_owner_aal2(),
  treasury.assert_owner_aal2()
  from public, anon, authenticated, service_role;

revoke all on function
  public.treasury_check_aal2()
  from public, anon, authenticated, service_role;

grant execute on function
  public.treasury_check_aal2()
  to authenticated;

commit;
