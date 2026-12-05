begin;
set local search_path = '';

-- Front 1 + Front 2: Full Jellyfin library catalog sync (watched + unwatched),
-- upgraded Gate v3 homelab availability (<15 ms pure SQL), "From your library"
-- unwatched RPC, immediate post-delete item pruning, and single-use dual-token
-- confirmation guard for unified Media + qBittorrent deletion.
-- Apply after server/cinema/04-cinema-chat-and-jellyfin.sql,
-- server/chat/03-gate-v3-oracle-agent.sql, and
-- server/security/04-fix-media-duplicate-seasons.sql.

-- 1. Compact per-account Jellyfin library catalog (movies & series, watched + unwatched).
create table if not exists homelab_private.jellyfin_library_items (
  user_id uuid not null references auth.users(id) on delete cascade,
  jellyfin_item_id text not null check (char_length(jellyfin_item_id) between 1 and 80),
  media_type text not null check (media_type in ('movie', 'tv')),
  tmdb_id integer not null check (tmdb_id > 0),
  title text not null check (char_length(title) between 1 and 250),
  year text check (year is null or year ~ '^\d{4}$'),
  genres text[] not null default '{}'::text[],
  date_added timestamptz,
  is_watched boolean not null default false,
  play_count integer not null default 0 check (play_count >= 0),
  sync_token uuid,
  synced_at timestamptz not null default now(),
  primary key (user_id, media_type, tmdb_id)
);

create index if not exists jellyfin_library_by_user_unwatched
  on homelab_private.jellyfin_library_items (user_id, is_watched, date_added desc nulls last);

create index if not exists jellyfin_library_by_user_tmdb
  on homelab_private.jellyfin_library_items (user_id, tmdb_id);

alter table homelab_private.jellyfin_library_items enable row level security;
revoke all on homelab_private.jellyfin_library_items from public, anon, authenticated;

-- 2. Paginated idempotent Jellyfin library sync RPC (service_role only).
-- Accepts batches up to 250 items tagged with p_sync_token; prunes removed titles when p_final = true.
create or replace function public.cinema_sync_jellyfin_library(
  p_user uuid,
  p_rows jsonb,
  p_sync_token uuid,
  p_final boolean default true
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  entry jsonb;
  v_item_id text;
  v_type text;
  v_tmdb integer;
  v_title text;
  v_year text;
  v_genres text[];
  v_added timestamptz;
  v_watched boolean;
  v_plays integer;
  upserted integer := 0;
  pruned integer := 0;
begin
  if p_user is null or p_sync_token is null or p_rows is null
     or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) > 250 then
    raise sqlstate '22023';
  end if;

  for entry in select value from jsonb_array_elements(p_rows) loop
    v_item_id := left(trim(coalesce(entry->>'jellyfin_item_id', '')), 80);
    v_type := entry->>'media_type';
    v_tmdb := case when coalesce(entry->>'tmdb_id', '') ~ '^[1-9]\d*$' then (entry->>'tmdb_id')::integer else null end;
    v_title := left(trim(coalesce(entry->>'title', '')), 250);
    if v_item_id = '' or v_type not in ('movie', 'tv') or v_tmdb is null or v_title = '' then
      continue;
    end if;

    v_year := case when coalesce(entry->>'year', '') ~ '^\d{4}$' then entry->>'year' else null end;
    v_added := case when coalesce(entry->>'date_added', '') ~ '^\d{4}-\d{2}-\d{2}'
      then (entry->>'date_added')::timestamptz else null end;
    v_watched := coalesce((entry->>'is_watched')::boolean, false);
    v_plays := case
      when jsonb_typeof(entry->'play_count') = 'number' then greatest(0, (entry->>'play_count')::integer)
      else case when v_watched then 1 else 0 end
    end;
    v_genres := case when jsonb_typeof(entry->'genres') = 'array' then coalesce((
      select array_agg(tag) from (
        select distinct left(trim(value), 45) as tag
        from jsonb_array_elements_text(entry->'genres') as value
        where trim(value) <> '' limit 6
      ) g
    ), '{}'::text[]) else '{}'::text[] end;

    insert into homelab_private.jellyfin_library_items (
      user_id, jellyfin_item_id, media_type, tmdb_id, title, year,
      genres, date_added, is_watched, play_count, sync_token, synced_at
    )
    values (
      p_user, v_item_id, v_type, v_tmdb, v_title, v_year,
      v_genres, v_added, v_watched, v_plays, p_sync_token, now()
    )
    on conflict (user_id, media_type, tmdb_id) do update set
      jellyfin_item_id = excluded.jellyfin_item_id,
      title = excluded.title,
      year = coalesce(excluded.year, homelab_private.jellyfin_library_items.year),
      genres = case when cardinality(excluded.genres) > 0 then excluded.genres else homelab_private.jellyfin_library_items.genres end,
      date_added = coalesce(excluded.date_added, homelab_private.jellyfin_library_items.date_added),
      is_watched = excluded.is_watched,
      play_count = excluded.play_count,
      sync_token = excluded.sync_token,
      synced_at = now();

    insert into homelab_private.cinema_title_catalog (
      media_type, tmdb_id, title, release_year, genres, refreshed_at
    )
    values (v_type, v_tmdb, v_title, v_year, v_genres, now())
    on conflict (media_type, tmdb_id) do update set
      title = coalesce(homelab_private.cinema_title_catalog.title, excluded.title),
      release_year = coalesce(homelab_private.cinema_title_catalog.release_year, excluded.release_year),
      genres = case when cardinality(homelab_private.cinema_title_catalog.genres) > 0
        then homelab_private.cinema_title_catalog.genres else excluded.genres end;

    upserted := upserted + 1;
  end loop;

  if coalesce(p_final, true) then
    delete from homelab_private.jellyfin_library_items
    where user_id = p_user and sync_token is distinct from p_sync_token;
    get diagnostics pruned = row_count;

    if upserted > 0 or pruned > 0 then
      update homelab_private.cinema_discovery_runs
      set stale = true
      where user_id = p_user and not stale;
    end if;
  end if;

  return jsonb_build_object('upserted', upserted, 'pruned', pruned);
end;
$$;

-- 3. Immediate post-delete prune RPC (service_role only, called by agent-worker after library_delete scope=all).
create or replace function public.cinema_prune_jellyfin_item(
  p_media_type text,
  p_tmdb_id integer
)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  removed integer := 0;
begin
  if p_media_type not in ('movie', 'tv') or p_tmdb_id is null or p_tmdb_id <= 0 then
    raise sqlstate '22023';
  end if;

  with deleted as (
    delete from homelab_private.jellyfin_library_items
    where media_type = p_media_type and tmdb_id = p_tmdb_id
    returning user_id
  )
  select count(*) into removed from deleted;

  if removed > 0 then
    update homelab_private.cinema_discovery_runs
    set stale = true
    where not stale;
  end if;

  return removed;
end;
$$;

-- 4. Upgrade Gate v3 pure-SQL availability check (<15 ms, zero Beast calls).
-- Checks full Jellyfin library (watched + unwatched), cinema_watched, and public.jobs.
create or replace function public.gate_homelab_availability(p_tmdb_ids integer[])
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account_id uuid := auth.uid();
begin
  if account_id is null or not coalesce(homelab_private.can_use_chat(), false) then
    raise sqlstate '42501';
  end if;
  if p_tmdb_ids is null or cardinality(p_tmdb_ids) not between 1 and 20 then
    raise sqlstate '22023';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'tmdb_id', req.tmdb_id,
      'status', coalesce(
        (select case when l.is_watched then 'in_jellyfin_watched' else 'in_jellyfin_unwatched' end
         from homelab_private.jellyfin_library_items l
         where l.user_id = account_id and l.tmdb_id = req.tmdb_id
         order by l.is_watched desc, l.synced_at desc
         limit 1),
        (select 'in_jellyfin_watched'
         from homelab_private.cinema_watched w
         where w.user_id = account_id and w.source = 'jellyfin' and w.tmdb_id = req.tmdb_id
         limit 1),
        (select case j.status
           when 'pending' then 'requested_pending'
           when 'running' then 'requested_running'
           when 'done' then 'requested_done'
           else 'unknown'
         end
         from public.jobs j
         where j.user_id = account_id and j.type = 'request_media'
           and j.status in ('pending', 'running', 'done')
           and coalesce(j.payload->>'tmdb_id', '') = req.tmdb_id::text
         order by j.created_at desc
         limit 1),
        'unknown'
      )
    ) order by req.ord)
    from unnest(p_tmdb_ids) with ordinality as req(tmdb_id, ord)
    where req.tmdb_id > 0
  ), '[]'::jsonb);
end;
$$;

-- 5. Unwatched Jellyfin library catalog RPC for The Cinema ("From your library" / "De tu biblioteca").
create or replace function public.cinema_library_unwatched(
  p_kind text default 'all',
  p_limit integer default 60
)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  account uuid := homelab_private.cinema_account();
  safe_limit integer := greatest(1, least(coalesce(p_limit, 60), 120));
  synced_total integer := 0;
  unwatched_total integer := 0;
  items_json jsonb := '[]'::jsonb;
begin
  if p_kind is null or p_kind not in ('all', 'movie', 'tv') then
    raise sqlstate '22023';
  end if;

  select count(*), count(*) filter (where not l.is_watched)
    into synced_total, unwatched_total
  from homelab_private.jellyfin_library_items l
  where l.user_id = account
    and (p_kind = 'all' or l.media_type = p_kind);

  select coalesce(jsonb_agg(jsonb_build_object(
    'jellyfin_item_id', row_data.jellyfin_item_id,
    'media_type', row_data.media_type,
    'tmdb_id', row_data.tmdb_id,
    'title', row_data.title,
    'year', row_data.year,
    'genres', row_data.genres,
    'date_added', row_data.date_added,
    'poster_path', row_data.poster_path,
    'creator', row_data.creator,
    'keywords', row_data.keywords,
    'vote_average', row_data.vote_average,
    'vote_count', row_data.vote_count
  )), '[]'::jsonb)
  into items_json
  from (
    select
      l.jellyfin_item_id,
      l.media_type,
      l.tmdb_id,
      coalesce(c.title, l.title) as title,
      coalesce(c.release_year, l.year) as year,
      case when cardinality(c.genres) > 0 then to_jsonb(c.genres) else to_jsonb(l.genres) end as genres,
      l.date_added,
      c.poster_path,
      c.creator,
      coalesce(to_jsonb(c.keywords), '[]'::jsonb) as keywords,
      c.vote_average,
      c.vote_count
    from homelab_private.jellyfin_library_items l
    left join homelab_private.cinema_title_catalog c
      on c.media_type = l.media_type and c.tmdb_id = l.tmdb_id
    where l.user_id = account
      and not l.is_watched
      and (p_kind = 'all' or l.media_type = p_kind)
      and not exists (
        select 1 from homelab_private.cinema_watched w
        where w.user_id = account and w.media_type = l.media_type and w.tmdb_id = l.tmdb_id
      )
      and not exists (
        select 1 from homelab_private.cinema_discovery_feedback f
        where f.user_id = account and f.media_type = l.media_type and f.tmdb_id = l.tmdb_id
          and f.decision in ('hide', 'seen')
      )
    order by l.date_added desc nulls last, l.title asc
    limit safe_limit
  ) row_data;

  return jsonb_build_object(
    'synced_total', synced_total,
    'unwatched_total', unwatched_total,
    'items', items_json
  );
end;
$$;

-- 6. Extend library_delete submission guard for dual signed tokens (library-only OR library+torrents).
-- Both tokens belonging to the same preview are atomically marked used on redemption (single-use review).
create or replace function homelab_private.guard_media_submission()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  preview_result jsonb;
  sibling_token text;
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
    select preview.result into preview_result
    from public.jobs preview
    where preview.id = (new.payload->>'preview_id')::uuid and preview.user_id = new.user_id
      and preview.type = 'library_preview' and preview.status = 'done'
      and preview.result->'media_type' = new.payload->'media_type'
      and preview.result->'title' = new.payload->'display_title'
      and (
        preview.result->'confirmation' = new.payload->'confirmation'
        or (
          preview.result ? 'confirmation_with_torrents'
          and preview.result->'confirmation_with_torrents' = new.payload->'confirmation'
        )
      )
      and case when jsonb_typeof(preview.result->'expires') = 'number'
        then (preview.result->>'expires')::numeric > extract(epoch from clock_timestamp()) else false end;

    if preview_result is null then
      raise exception 'Revisión inválida o vencida' using errcode = 'PT410';
    end if;

    delete from homelab_private.used_delete_reviews
      where user_id = new.user_id and used_at <= now() - interval '1 day';
    insert into homelab_private.used_delete_reviews (user_id, ticket_digest)
      values (new.user_id, sha256(convert_to(new.payload->>'confirmation', 'UTF8')))
      on conflict do nothing;
    if not found then
      raise exception 'Revisión ya utilizada' using errcode = 'PT410';
    end if;

    -- Also consume the sibling token from the same preview so a single review cannot be redeemed twice.
    if preview_result ? 'confirmation_with_torrents' and jsonb_typeof(preview_result->'confirmation_with_torrents') = 'string' then
      sibling_token := case
        when preview_result->>'confirmation' = new.payload->>'confirmation'
          then preview_result->>'confirmation_with_torrents'
        else preview_result->>'confirmation'
      end;
      if sibling_token is not null and sibling_token <> '' and sibling_token <> new.payload->>'confirmation' then
        insert into homelab_private.used_delete_reviews (user_id, ticket_digest)
          values (new.user_id, sha256(convert_to(sibling_token, 'UTF8')))
          on conflict do nothing;
      end if;
    end if;
  end if;
  return new;
end;
$$;

revoke all on function
  public.cinema_sync_jellyfin_library(uuid, jsonb, uuid, boolean),
  public.cinema_prune_jellyfin_item(text, integer),
  public.gate_homelab_availability(integer[]),
  public.cinema_library_unwatched(text, integer),
  homelab_private.guard_media_submission()
  from public, anon, authenticated, service_role;

grant execute on function
  public.cinema_sync_jellyfin_library(uuid, jsonb, uuid, boolean),
  public.cinema_prune_jellyfin_item(text, integer)
  to service_role;

grant execute on function
  public.gate_homelab_availability(integer[]),
  public.cinema_library_unwatched(text, integer)
  to authenticated;

commit;
