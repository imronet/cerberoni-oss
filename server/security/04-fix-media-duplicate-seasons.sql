begin;
set local search_path = '';

-- Fix symmetric season-set deduplication in request_media (@> and <@).
create or replace function homelab_private.guard_media_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform homelab_private.validate_media_payload(new.type, new.payload);
  -- These locks cover only the insert transaction, never worker processing.
  perform pg_advisory_xact_lock(193418, 1);
  perform homelab_private.record_submission(new.user_id, 'media', 12, 120);
  if (select count(*) from public.jobs where status in ('pending', 'running')) > 50
    or (select count(*) from public.jobs where user_id = new.user_id and status in ('pending', 'running')) > 5 then
    raise exception 'Cola de Media llena' using errcode = 'PT429';
  end if;

  if new.type = 'request_media' and exists (
    select 1 from public.jobs j where j.id <> new.id and j.user_id = new.user_id
      and j.status in ('pending', 'running') and j.type = 'request_media'
      and j.payload->'media_type' = new.payload->'media_type' and j.payload->'tmdb_id' = new.payload->'tmdb_id'
      and coalesce(j.payload->'seasons', '[]'::jsonb) @> coalesce(new.payload->'seasons', '[]'::jsonb)
      and coalesce(j.payload->'seasons', '[]'::jsonb) <@ coalesce(new.payload->'seasons', '[]'::jsonb)
  ) then raise exception 'Pedido duplicado' using errcode = 'PT409'; end if;

  if new.type = 'library_delete' then
    if not exists (
      select 1 from public.jobs preview
      where preview.id = (new.payload->>'preview_id')::uuid and preview.user_id = new.user_id
        and preview.type = 'library_preview' and preview.status = 'done'
        and preview.result->'media_type' = new.payload->'media_type'
        and preview.result->'title' = new.payload->'display_title'
        and preview.result->'confirmation' = new.payload->'confirmation'
        and case when jsonb_typeof(preview.result->'expires') = 'number'
          then (preview.result->>'expires')::numeric > extract(epoch from clock_timestamp()) else false end
    ) then raise exception 'Revisión inválida o vencida' using errcode = 'PT410'; end if;

    delete from homelab_private.used_delete_reviews
      where user_id = new.user_id and used_at <= now() - interval '1 day';
    insert into homelab_private.used_delete_reviews (user_id, ticket_digest)
      values (new.user_id, sha256(convert_to(new.payload->>'confirmation', 'UTF8')))
      on conflict do nothing;
    if not found then raise exception 'Revisión ya utilizada' using errcode = 'PT410'; end if;
  end if;
  return new;
end;
$$;

revoke all on function homelab_private.guard_media_submission() from public, anon, authenticated, service_role;

commit;
