-- Apply after 01-google-permissions.sql on Supabase with Storage enabled.
begin;
set local search_path = '';

alter table homelab_private.accounts
  add column if not exists display_name text,
  add column if not exists avatar_url text;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('avatars', 'avatars', false, 131072, array['image/webp'])
on conflict (id) do update set public = excluded.public, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- Storage grants remain scoped to a single WebP object for the current authorized identity.
create or replace function public.my_avatar_object()
returns text language sql stable security definer set search_path = '' as $$
  select case when homelab_private.google_session()
    and homelab_private.account_email((select auth.uid())) is not null
    then (select auth.uid())::text || '/avatar.webp' end;
$$;

drop policy if exists cerberoni_avatar_boundary on storage.objects;
create policy cerberoni_avatar_boundary on storage.objects as restrictive to public
  using (bucket_id <> 'avatars' or case when (select auth.role()) = 'authenticated'
    then name = (select public.my_avatar_object()) else false end)
  with check (bucket_id <> 'avatars' or case when (select auth.role()) = 'authenticated'
    then name = (select public.my_avatar_object()) else false end);

drop policy if exists cerberoni_avatar_self on storage.objects;
create policy cerberoni_avatar_self on storage.objects to authenticated
  using (bucket_id = 'avatars' and name = (select public.my_avatar_object()))
  with check (bucket_id = 'avatars' and name = (select public.my_avatar_object()));

create or replace function public.my_account_profile()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_object text := public.my_avatar_object();
  v_profile jsonb;
begin
  if v_object is null then raise sqlstate '42501'; end if;
  select jsonb_build_object('display_name', a.display_name,
    'avatar_url', case when a.avatar_url = v_object then a.avatar_url end)
  into v_profile from homelab_private.accounts a where a.email = homelab_private.account_email(auth.uid());
  return v_profile;
end;
$$;

create or replace function public.save_my_account_profile(p_display_name text, p_has_avatar boolean)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_object text := public.my_avatar_object();
  v_name text := nullif(btrim(p_display_name), '');
begin
  if v_object is null then raise sqlstate '42501'; end if;
  if p_has_avatar is null or char_length(v_name) > 64
     or v_name ~ '[[:cntrl:]]' or v_name ~ U&'[\202A-\202E\2066-\2069]' then
    raise sqlstate '22023';
  end if;
  if p_has_avatar and not exists (
    select 1 from storage.objects o where o.bucket_id = 'avatars' and o.name = v_object
  ) then raise sqlstate '22023'; end if;

  update homelab_private.accounts
  set display_name = v_name, avatar_url = case when p_has_avatar then v_object end
  where email = homelab_private.account_email(auth.uid()) and enabled;
  if not found then raise sqlstate '42501'; end if;
  return public.my_account_profile();
end;
$$;

revoke all on function public.my_avatar_object(), public.my_account_profile(),
  public.save_my_account_profile(text, boolean) from public, anon, authenticated, service_role;
grant execute on function public.my_avatar_object(), public.my_account_profile(),
  public.save_my_account_profile(text, boolean) to authenticated;
grant execute on function public.my_avatar_object() to anon;
commit;
