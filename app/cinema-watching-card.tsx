"use client";

import Link from "next/link";
import { Check, Film, RefreshCw, Send } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { fmt } from "@/lib/i18n";
import { sameRequest, type CreateJob } from "@/lib/jobs";
import { getSupabase, type Job } from "@/lib/supabase";
import { SETTINGS_TABS } from "@/lib/workspace-navigation";
import { useI18n } from "./i18n-provider";
import MediaPoster from "./media-poster";
import WorkspaceCard from "./workspace-card";
import WorkspaceMediaItem from "./workspace-media-item";

type WatchedEntry = {
  media_type: "movie" | "tv";
  tmdb_id: number;
  title: string;
  year: string | null;
  rating: number | null;
  source: "feedback" | "letterboxd" | "jellyfin";
  watched_at: string;
  poster_path: string | null;
  creator: string | null;
};

type MonthBucket = { month: string; count: number };
type GenreCount = { genre: string; count: number };

type CircleEntry = {
  username: string;
  tmdb_id: number;
  title: string;
  year: string | null;
  rating: number | null;
  liked: boolean;
  watched_at: string;
  poster_path: string | null;
};

type FeedMeta = {
  username: string;
  role: "self" | "follow";
  last_sync_at: string | null;
  sync_error: string | null;
};

type WatchingSummary = {
  recent: WatchedEntry[];
  months: MonthBucket[];
  genres: GenreCount[];
  circle: CircleEntry[];
  feeds: FeedMeta[];
  watched_count: number;
};

const SOURCE_LABELS: Record<WatchedEntry["source"], string> = {
  letterboxd: "Letterboxd",
  jellyfin: "Jellyfin",
  feedback: "The Cinema",
};
const STALE_SYNC_MS = 6 * 60 * 60 * 1000;

function genreInitials(genre: string, intlLocale: string) {
  return genre.split(/[\s,]+/).filter(Boolean).slice(0, 2)
    .map((word) => Array.from(word)[0]).join("").toLocaleUpperCase(intlLocale);
}

function WatchingMonths({ months }: { months: MonthBucket[] }) {
  const { intlLocale, t } = useI18n();
  const monthShort = new Intl.DateTimeFormat(intlLocale, { month: "short", timeZone: "UTC" });
  const monthLong = new Intl.DateTimeFormat(intlLocale, { month: "long", year: "numeric", timeZone: "UTC" });
  const titleCount = (count: number) => `${count.toLocaleString(intlLocale)} ${count === 1 ? t.cinema.titleSingular : t.cinema.titlePlural}`;
  const max = Math.max(1, ...months.map(({ count }) => count));
  const total = months.reduce((sum, { count }) => sum + count, 0);
  return <section className="listening-week">
    <div className="listening-section-heading">
      <h3>{t.cinema.lastSevenMonths}</h3>
      <small>{titleCount(total)}</small>
    </div>
    <ol className="listening-week-bars">{months.map(({ month, count }) => {
      const date = new Date(`${month}T00:00:00Z`);
      return <li key={month} title={`${monthLong.format(date)} · ${titleCount(count)}`}>
        <span className="sr-only">{monthLong.format(date)} · {titleCount(count)}</span>
        <span className="listening-week-track" aria-hidden="true">
          <span data-empty={count === 0 || undefined} style={{ "--listening-bar": `${(count / max) * 100}%` } as CSSProperties} />
        </span>
        <time dateTime={month} aria-hidden="true">{monthShort.format(date).replace(/\.$/, "")}</time>
      </li>;
    })}</ol>
  </section>;
}

export default function CinemaWatchingCard({ jobs, busy, createJob, canRequest }: {
  jobs: Job[];
  busy: boolean;
  createJob: CreateJob;
  canRequest: boolean;
}) {
  const { intlLocale, t } = useI18n();
  const dateShort = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium" });
  const titleCount = (count: number) => `${count.toLocaleString(intlLocale)} ${count === 1 ? t.cinema.titleSingular : t.cinema.titlePlural}`;
  const [summary, setSummary] = useState<WatchingSummary | null>();
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState("");
  const [sentIds, setSentIds] = useState<Record<number, string>>({});
  const autoSynced = useRef(false);
  const syncingRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const { data, error: rpcError } = await getSupabase().rpc("cinema_watching_summary");
      if (rpcError?.code === "PGRST202") {
        setSummary(null);
        return null;
      }
      if (rpcError || !data) throw new Error();
      const parsed = data as WatchingSummary;
      setSummary(parsed);
      setError("");
      return parsed;
    } catch {
      setError(t.cinema.cinemaActivityError);
      return null;
    } finally {
      setLoading(false);
    }
  }, [t.cinema.cinemaActivityError]);

  const syncFeeds = useCallback(async () => {
    if (syncingRef.current) return;
    syncingRef.current = true;
    setSyncing(true);
    setError("");
    try {
      const { data } = await getSupabase().auth.getSession();
      if (!data.session) return;
      const response = await fetch("/api/cinema/sync-letterboxd", {
        method: "POST",
        headers: { Authorization: `Bearer ${data.session.access_token}`, "Content-Type": "application/json" },
        body: "{}",
      });
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(typeof body?.error === "string" ? body.error : t.cinema.settings.syncError);
      }
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t.cinema.settings.syncError);
    } finally {
      syncingRef.current = false;
      setSyncing(false);
    }
  }, [load, t.cinema.settings.syncError]);

  useEffect(() => {
    void load().then((loaded) => {
      if (!loaded || autoSynced.current || !loaded.feeds.length) return;
      const now = Date.now();
      const stale = loaded.feeds.some((feed) => !feed.last_sync_at || now - Date.parse(feed.last_sync_at) > STALE_SYNC_MS);
      if (stale) {
        autoSynced.current = true;
        void syncFeeds();
      }
    });
  }, [load, syncFeeds]);

  async function requestMovie(entry: CircleEntry) {
    setError("");
    try {
      const job = await createJob("request_media", {
        media_type: "movie",
        tmdb_id: entry.tmdb_id,
        display_title: entry.title,
      });
      if (job) setSentIds((current) => ({ ...current, [entry.tmdb_id]: job.id }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t.cinema.requestError);
    }
  }

  const latest = summary?.recent[0];
  const hasFeeds = Boolean(summary?.feeds.length);
  const followedCount = summary?.feeds.filter((feed) => feed.role === "follow").length ?? 0;
  const settingsLink = <Link className="text-link" href={SETTINGS_TABS.cinema.path}>{t.cinema.configureLetterboxd}</Link>;

  const syncControl = hasFeeds ? <button type="button" className="icon-button outline"
    aria-label={t.cinema.syncLetterboxdLabel} title={t.cinema.syncLetterboxd}
    disabled={syncing} onClick={() => { void syncFeeds(); }}>
    <RefreshCw size={16} className={syncing ? "spinning" : undefined} aria-hidden />
  </button> : undefined;

  const placeholder = error ? <p className="error" role="status">{error}</p>
    : loading ? <p className="muted" role="status">{t.cinema.loadingCinema}</p>
    : summary === null ? <p className="muted">{t.cinema.applySummaryMigration}</p>
    : !latest && !summary?.circle.length ? <p className="muted">{t.cinema.linkCinemaHint}</p>
    : null;

  const overview = (expanded: boolean) => latest && <>
    <section className="listening-latest">
      <div className="listening-section-heading">
        <h3>{t.cinema.lastWatched}</h3>
        <small>{SOURCE_LABELS[latest.source]}</small>
      </div>
      <div className="listening-track">
        <WorkspaceMediaItem scale="compact" ratio="poster" artwork={<MediaPoster path={latest.poster_path} />}>
        <div className="workspace-list-name">
          <strong>{latest.title}</strong>
          <small>{[latest.creator, latest.year, latest.rating ? `${latest.rating}/5` : null].filter(Boolean).join(" · ") || t.chat.movie}</small>
          <small><time dateTime={latest.watched_at}>{dateShort.format(new Date(latest.watched_at))}</time></small>
        </div>
        </WorkspaceMediaItem>
      </div>
    </section>
    {(Boolean(summary?.months?.length) || Boolean(summary?.genres.length)) && <div className="listening-columns">
      {!!summary?.months?.length && <WatchingMonths months={summary.months} />}
      {!!summary?.genres.length && <section className="listening-top">
        <div className="listening-section-heading">
          <h3>{t.cinema.topGenres}</h3>
          <small>{titleCount(summary.watched_count)}</small>
        </div>
        <ul className="workspace-list listening-artists">{summary.genres.slice(0, expanded ? undefined : 3).map(({ genre, count }) => <li key={genre}>
          <span className="listening-artist-icon activity-icon" aria-hidden="true">{genreInitials(genre, intlLocale)}</span>
          <span className="workspace-list-name">{genre}</span>
          <small>{titleCount(count)}</small>
        </li>)}</ul>
      </section>}
    </div>}
  </>;

  function content(expanded: boolean) {
    const recentRest = summary?.recent.slice(1, expanded ? undefined : 3) ?? [];
    const circleItems = summary?.circle.slice(0, expanded ? undefined : 2) ?? [];
    const showCircle = expanded || circleItems.length > 0 || !latest;

    return <>
      {syncing && <small className="muted" role="status">{t.cinema.syncingRss}</small>}
      {placeholder}
      {overview(expanded)}
      {summary && (showCircle || recentRest.length > 0) && <div className="listening-columns">
        {showCircle && <section className="listening-collection">
          <div className="listening-section-heading">
            <h3>{t.cinema.letterboxdCircle}</h3>
            {followedCount > 0 && <small>{followedCount} {followedCount === 1 ? t.cinema.accountSingular : t.cinema.accountPlural}</small>}
          </div>
          {circleItems.length ? <ul className="workspace-list">
            {circleItems.map((entry) => {
              const sentJob = sentIds[entry.tmdb_id] ? jobs.find((job) => job.id === sentIds[entry.tmdb_id]) : undefined;
              const sent = Boolean(sentIds[entry.tmdb_id] && sentJob?.status !== "failed");
              const duplicate = jobs.some((job) => sameRequest(job, { media_type: "movie", tmdb_id: entry.tmdb_id }));
              const requested = duplicate || sent;
              const sub = [`@${entry.username}`, entry.year, entry.rating ? `${entry.rating}/5` : null, entry.liked ? t.cinema.favorite : null]
                .filter(Boolean).join(" · ");
              return <li key={`${entry.username}-${entry.tmdb_id}`}>
                <span className="cinema-watching-thumb"><MediaPoster path={entry.poster_path} /></span>
                <span className="workspace-list-name">
                  <strong>{entry.title}</strong>
                  <small>{sub}</small>
                </span>
                {canRequest && <button type="button" className="icon-button outline"
                  disabled={busy || requested}
                  aria-label={requested ? fmt(t.cinema.alreadyRequested, { title: entry.title }) : fmt(t.cinema.requestTitleLabel, { title: entry.title })}
                  title={requested ? t.cinema.requestSent : t.cinema.requestMovie}
                  onClick={() => { void requestMovie(entry); }}>
                  {requested ? <Check size={15} aria-hidden /> : <Send size={15} aria-hidden />}
                </button>}
              </li>;
            })}
          </ul> : <p className="muted">{t.cinema.followRssHint}</p>}
        </section>}
        {recentRest.length > 0 && <section className="listening-collection">
          <div className="listening-section-heading">
            <h3>{t.cinema.recentWatched}</h3>
          </div>
          <ul className="workspace-list">
            {recentRest.map((entry) => <li key={`${entry.media_type}-${entry.tmdb_id}`}>
              {entry.poster_path
                ? <span className="cinema-watching-thumb"><MediaPoster path={entry.poster_path} /></span>
                : <span className="activity-icon" aria-hidden="true"><Film size={15} /></span>}
              <span className="workspace-list-name">
                <strong>{entry.title}</strong>
                <small>{[entry.year, entry.rating ? `${entry.rating}/5` : null, expanded ? SOURCE_LABELS[entry.source] : null].filter(Boolean).join(" · ") || t.cinema.watchedLabel}</small>
                {expanded && <small><time dateTime={entry.watched_at}>{dateShort.format(new Date(entry.watched_at))}</time></small>}
              </span>
            </li>)}
          </ul>
        </section>}
      </div>}
      {(expanded || (!latest && !loading)) && settingsLink}
    </>;
  }

  return <WorkspaceCard title={t.cinema.yourCinemaTitle} className="music-tile-listening cinema-tile-watching" actions={syncControl} expanded={content(true)}>
    {content(false)}
  </WorkspaceCard>;
}
