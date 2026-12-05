begin;
set local search_path = '';

-- Lock search_path on both Media claim wrappers while preserving the Single Global Slot.
alter function homelab_private.claim_next_job() set search_path = '';
alter function public.claim_next_job() set search_path = '';

revoke all on function public.claim_next_job(), homelab_private.claim_next_job() from public, anon, authenticated;
grant execute on function public.claim_next_job(), homelab_private.claim_next_job() to service_role;

commit;
