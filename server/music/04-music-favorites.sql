begin;

create table if not exists public.music_favorites (
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  url text not null check (url ~ '^https://music\.apple\.com/[a-z]{2}/(album|song)/[0-9]{1,16}$'),
  source_url text not null check (
    char_length(source_url) <= 2048 and source_url ~ '^https://music\.apple\.com/[a-z]{2}/(album|song)/([^/?#[:space:]]+/)?[0-9]+/?([?#][^[:space:]]*)?$'
  ),
  created_at timestamptz not null default now(),
  primary key (user_id, url)
);

alter table public.music_favorites enable row level security;
revoke all on public.music_favorites from public, anon, authenticated;
grant select, delete on public.music_favorites to authenticated;
grant insert (url, source_url) on public.music_favorites to authenticated;

drop policy if exists music_favorites_owner on public.music_favorites;
create policy music_favorites_owner on public.music_favorites for all to authenticated
  using (user_id = (select auth.uid()) and (select homelab_private.current_user_can_download_music()))
  with check (user_id = (select auth.uid()) and (select homelab_private.current_user_can_download_music()));

commit;
