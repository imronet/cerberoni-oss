begin;
set local search_path = '';

-- Phase 4.6: Unified Cinema Dashboard telemetry ("Tu cine" summary mirroring "Tu escucha").
-- Apply after server/cinema/02-cinema-letterboxd-feeds.sql.

create or replace function public.cinema_watching_summary()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  current_month date := date_trunc('month', (now() at time zone 'America/Bogota'))::date;
begin
  return (
    with recent_watched as (
      select w.media_type, w.tmdb_id, coalesce(c.title, w.title) as title,
        coalesce(c.release_year, w.release_year) as year, w.rating, w.source, w.watched_at,
        c.poster_path, c.creator, coalesce(c.genres, '{}'::text[]) as genres
      from homelab_private.cinema_watched w
      left join homelab_private.cinema_title_catalog c
        on c.media_type = w.media_type and c.tmdb_id = w.tmdb_id
      where w.user_id = account
      order by w.watched_at desc
      limit 20
    ), monthly_counts as (
      select date_trunc('month', (w.watched_at at time zone 'America/Bogota'))::date as month_start,
        count(*) as total
      from homelab_private.cinema_watched w
      where w.user_id = account
        and w.watched_at >= ((current_month - interval '6 months')::timestamp at time zone 'America/Bogota')
      group by 1
    ), genre_counts as (
      select g.genre, count(*) as total
      from homelab_private.cinema_watched w
      join homelab_private.cinema_title_catalog c
        on c.media_type = w.media_type and c.tmdb_id = w.tmdb_id
      cross join lateral unnest(c.genres) as g(genre)
      where w.user_id = account and trim(g.genre) <> ''
      group by g.genre
      order by total desc, g.genre asc
      limit 3
    ), circle_recent as (
      select e.username, e.tmdb_id, coalesce(c.title, e.title) as title,
        coalesce(c.release_year, e.release_year) as year, e.rating, e.liked, e.watched_at,
        c.poster_path
      from homelab_private.cinema_letterboxd_entries e
      join homelab_private.cinema_letterboxd_feeds f
        on f.user_id = e.user_id and f.username = e.username and f.active and f.role = 'follow'
      left join homelab_private.cinema_title_catalog c
        on c.media_type = 'movie' and c.tmdb_id = e.tmdb_id
      where e.user_id = account
      order by e.watched_at desc
      limit 12
    )
    select jsonb_build_object(
      'recent', coalesce((
        select jsonb_agg(jsonb_build_object(
          'media_type', r.media_type,
          'tmdb_id', r.tmdb_id,
          'title', r.title,
          'year', r.year,
          'rating', r.rating,
          'source', r.source,
          'watched_at', r.watched_at,
          'poster_path', r.poster_path,
          'creator', r.creator
        ) order by r.watched_at desc)
        from recent_watched r
      ), '[]'::jsonb),
      'months', (
        select jsonb_agg(jsonb_build_object(
          'month', to_char((current_month + (m.offset_m || ' months')::interval)::date, 'YYYY-MM-DD'),
          'count', coalesce(mc.total, 0)
        ) order by m.offset_m)
        from generate_series(-6, 0) as m(offset_m)
        left join monthly_counts mc on mc.month_start = (current_month + (m.offset_m || ' months')::interval)::date
      ),
      'genres', coalesce((
        select jsonb_agg(jsonb_build_object('genre', g.genre, 'count', g.total) order by g.total desc, g.genre asc)
        from genre_counts g
      ), '[]'::jsonb),
      'circle', coalesce((
        select jsonb_agg(jsonb_build_object(
          'username', cr.username,
          'tmdb_id', cr.tmdb_id,
          'title', cr.title,
          'year', cr.year,
          'rating', cr.rating,
          'liked', cr.liked,
          'watched_at', cr.watched_at,
          'poster_path', cr.poster_path
        ) order by cr.watched_at desc)
        from circle_recent cr
      ), '[]'::jsonb),
      'feeds', coalesce((
        select jsonb_agg(jsonb_build_object(
          'username', f.username,
          'role', f.role,
          'last_sync_at', f.last_sync_at,
          'sync_error', f.sync_error
        ) order by (f.role = 'self') desc, f.created_at asc)
        from homelab_private.cinema_letterboxd_feeds f
        where f.user_id = account and f.active
      ), '[]'::jsonb),
      'watched_count', (select count(*) from homelab_private.cinema_watched where user_id = account)
    )
  );
end;
$$;

revoke all on function public.cinema_watching_summary()
  from public, anon, authenticated, service_role;

grant execute on function public.cinema_watching_summary()
  to authenticated;

commit;
