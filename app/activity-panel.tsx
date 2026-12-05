"use client";

import { ChevronDown, Film, RefreshCw, Search } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { JOB_COLUMNS } from "@/lib/jobs";
import { archiveScope, isArchiveQuery, type ArchiveScope } from "@/lib/archive-scope";
import { fmt, type Messages } from "@/lib/i18n";
import { FORMATS, MUSIC_COLUMNS, musicTitle, type MusicJob } from "@/lib/music";
import { getSupabase, type Job, type JobStatus } from "@/lib/supabase";
import { filterArchiveEntries } from "@/lib/workspace-library";
import { useI18n } from "./i18n-provider";
import TelegramDelivery from "./telegram-delivery";
import { MusicArtwork, useMusicMetadata } from "./music-preview";
import WorkspaceCard from "./workspace-card";
import WorkspaceLibrary from "./workspace-library";
import { WorkspaceComposer } from "./workspace-ui";

const PAGE_SIZE = 12;
type Filter = "all" | "active" | "failed";
type ActivityAccount = { userId: string; canMusic: boolean };
type ActivityCounts = { active: number; failed: number };
type Row = {
  id: string;
  date: string;
  status: JobStatus;
  partial: boolean;
  searchText: string;
  detail: ReactNode;
} & ({ source: "media"; title: string; query: boolean } | { source: "music"; url: string });

function rowKey(row: Pick<Row, "source" | "id">): string {
  return `${row.source}:${row.id}`;
}

// Seerr accepting a request and a download finishing are separate outcomes.
function mediaRow(job: Job, t: Messages, dayFormat: Intl.DateTimeFormat): Row {
  const report = job.result?.message;
  const partial = job.status === "done" && job.result?.complete === false;
  let summaryText = typeof report === "string" ? report : "";
  if (job.type === "request_media" && job.status === "done") summaryText = job.result?.request_status === 1 ? t.activity.pendingSeerr : t.activity.sentToSeerr;
  if (job.type === "disk_status" && typeof job.result?.free_gb === "number") summaryText = `${fmt(t.nav.freeSpaceOf, { free: job.result.free_gb, total: String(job.result.total_gb ?? "") })}.`;
  if (job.type === "search_media" && typeof job.result?.results_count === "number") summaryText = fmt(t.activity.resultsCount, { count: job.result.results_count });
  if (job.type === "library_list" && typeof job.result?.total === "number") summaryText = fmt(t.activity.titlesInQuery, { count: job.result.total });
  if (job.type === "library_preview" && typeof job.result?.title === "string") summaryText = job.result.title;
  if (!summaryText && !job.error) summaryText = t.status[job.status];
  const query = isArchiveQuery(job.type);
  const title = job.type === "search_media" ? fmt(t.activity.mediaSearch, { query: String(job.payload.query ?? "") })
    : job.type === "request_media"
      ? fmt(t.activity.mediaRequest, { title: String(job.payload.display_title || job.payload.tmdb_id || "") })
        + (Array.isArray(job.payload.seasons) ? " · " + fmt(t.activity.mediaSeasons, { seasons: job.payload.seasons.join(", ") }) : "")
      : job.type === "library_delete"
        ? fmt(t.activity.mediaDelete, { title: String(job.result?.title ?? job.payload.display_title ?? t.activity.mediaOperations.library_list) })
        : t.activity.mediaOperations[job.type];
  const statusLabel = partial ? t.status.partial : t.status[job.status];
  const dayLabel = dayFormat.format(new Date(job.created_at));
  return {
    id: job.id,
    source: "media",
    query,
    title,
    date: job.created_at,
    status: job.status,
    partial,
    searchText: [title, summaryText, job.error ?? "", statusLabel, dayLabel, query ? t.activity.sourceQueries : t.nav.sections.media].join(" "),
    detail: <>{job.error && <p className="error">{job.error}</p>}{summaryText && <p>{summaryText}</p>}</>,
  };
}

function musicRow(job: MusicJob, t: Messages, timeFormat: Intl.DateTimeFormat, dayFormat: Intl.DateTimeFormat): Row {
  const results = job.result?.results ?? [];
  const partial = job.status === "done" && results.some((row) => row.status !== "done");
  const statusLabel = partial ? t.status.partial : t.status[job.status];
  const formatsText = job.formats.map((fmtItem) => FORMATS[fmtItem]).join(" · ");
  const dayLabel = dayFormat.format(new Date(job.created_at));
  return {
    id: job.id,
    source: "music",
    url: job.url,
    date: job.created_at,
    status: job.status,
    partial,
    searchText: [musicTitle(job.url), job.url, formatsText, job.error ?? "", statusLabel, dayLabel, t.nav.sections.music].join(" "),
    detail: <>
      <p><time dateTime={job.created_at}>{timeFormat.format(new Date(job.created_at))}</time></p>
      <p>{formatsText}</p>
      {results.length > 0 && <ul className="format-results">{results.map((entry) => <li key={entry.format}>
        <span>{FORMATS[entry.format]}</span><span>{entry.status === "done" ? t.status.ready : entry.status === "partial" ? t.status.partial : t.status.failed}{entry.files !== null && ` · ${entry.files} ${entry.files === 1 ? t.activity.trackSingular : t.activity.trackPlural}`}</span>
      </li>)}</ul>}
      {job.error && <p className="error">{job.error}</p>}
      <TelegramDelivery key={job.id} job={job} />
      <a className="text-link" href={job.url} target="_blank" rel="noreferrer">{t.activity.viewAppleMusic}</a>
    </>,
  };
}

function MusicActivityIdentity({ url, subtitle }: { url: string; subtitle?: ReactNode }) {
  const title = useRef<HTMLSpanElement>(null);
  const metadata = useMusicMetadata(url, title);
  return <>
    <MusicArtwork artwork={metadata?.artwork} className="activity-icon activity-cover" fallbackSize={17} />
    <span className="activity-name activity-music-title" ref={title}>
      <strong>{metadata ? `${metadata.artist} — ${metadata.title}` : musicTitle(url)}</strong>
      {subtitle && <small>{subtitle}</small>}
    </span>
  </>;
}

function useActivityFeed({ userId, canMusic, filter = "all", scope = "recent", revision = 0, limit = PAGE_SIZE, includeCounts = false }: ActivityAccount & {
  filter?: Filter;
  scope?: ArchiveScope;
  revision?: number;
  limit?: number;
  includeCounts?: boolean;
}) {
  const { intlLocale, t } = useI18n();
  const [rows, setRows] = useState<Row[]>([]);
  const [counts, setCounts] = useState<ActivityCounts | null>(null);
  const [loadedKey, setLoadedKey] = useState("");
  const key = [userId, filter, scope, canMusic].join(":");
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);

  // Page the two queues, then merge the results chronologically for Activity.
  useEffect(() => {
    const timeFormat = new Intl.DateTimeFormat(intlLocale, { hour: "numeric", minute: "2-digit" });
    const dayFormat = new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "long", year: "numeric" });
    const plan = archiveScope(scope, canMusic);
    let active = true;
    let loading = false;
    async function load() {
      if (loading || document.visibilityState !== "visible") return;
      loading = true;
      try {
        const db = getSupabase();
        const buildMedia = (mode: Filter, headOnly = false) => {
          if (!plan.media) return null;
          let query = headOnly
            ? db.from("archive_media_jobs").select("id", { count: "exact", head: true }).eq("user_id", userId)
            : db.from("archive_media_jobs").select(JOB_COLUMNS).eq("user_id", userId);
          query = query.in("type", plan.media);
          if (mode === "active") query = query.in("status", ["pending", "running"]);
          else if (mode === "failed") query = query.eq("status", "failed");
          return headOnly
            ? query
            : query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1);
        };
        const buildMusic = (mode: Filter, headOnly = false) => {
          let query = headOnly
            ? db.from("music_jobs").select("id", { count: "exact", head: true }).eq("user_id", userId)
            : db.from("music_jobs").select(MUSIC_COLUMNS).eq("user_id", userId);
          if (mode === "active") query = query.in("status", ["pending", "running"]);
          else if (mode === "failed") query = query.eq("status", "failed");
          return headOnly
            ? query
            : query.order("created_at", { ascending: false }).order("id", { ascending: false }).limit(limit + 1);
        };

        const [mediaResult, musicResult, activeMedia, failedMedia, activeMusic, failedMusic] = await Promise.all([
          buildMedia(filter),
          plan.music ? buildMusic(filter) : null,
          includeCounts ? buildMedia("active", true) : null,
          includeCounts ? buildMedia("failed", true) : null,
          includeCounts && plan.music ? buildMusic("active", true) : null,
          includeCounts && plan.music ? buildMusic("failed", true) : null,
        ]);
        if ([mediaResult, musicResult, activeMedia, failedMedia, activeMusic, failedMusic].some((result) => result?.error)) throw new Error();
        if (active) {
          const output = [
            ...((mediaResult?.data ?? []) as Job[]).map((job) => mediaRow(job, t, dayFormat)),
            ...((musicResult?.data ?? []) as MusicJob[]).map((job) => musicRow(job, t, timeFormat, dayFormat)),
          ];
          setRows(output.sort((a, b) => Date.parse(b.date) - Date.parse(a.date) || b.id.localeCompare(a.id)));
          if (includeCounts) {
            setCounts({
              active: (activeMedia?.count ?? 0) + (activeMusic?.count ?? 0),
              failed: (failedMedia?.count ?? 0) + (failedMusic?.count ?? 0),
            });
          }
          setLoadedKey(key);
          setError(false);
        }
      } catch { if (active) setError(true); }
      finally { loading = false; }
    }
    void load();
    const timer = setInterval(() => { void load(); }, filter === "all" ? 5000 : 10000);
    const onVisible = () => { void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [canMusic, filter, includeCounts, intlLocale, key, limit, scope, revision, retry, t, userId]);

  const loaded = loadedKey === key;
  return { rows: loaded ? rows : [], counts: loaded ? counts : null, loaded, error, retry: () => setRetry((value) => value + 1) };
}

function ActivityList({ entries }: { entries: Row[] }) {
  const { intlLocale, t } = useI18n();
  const timeFormat = new Intl.DateTimeFormat(intlLocale, { hour: "numeric", minute: "2-digit" });
  return <div className="activity-list">{entries.map((row) => <details className="ms-row activity-item" key={`${row.source}-${row.id}`}>
    <summary className="ms-row-trigger">
      {row.source === "music" ? <MusicActivityIdentity url={row.url} subtitle={<>{t.nav.sections.music} · <time dateTime={row.date}>{timeFormat.format(new Date(row.date))}</time></>} /> : <>
        <span className="activity-icon" aria-hidden="true"><Film size={17} /></span>
        <span className="activity-name"><strong>{row.title}</strong><small>{t.nav.sections.media} · <time dateTime={row.date}>{timeFormat.format(new Date(row.date))}</time></small></span>
      </>}
      <span className="ms-row-trailing">
        <span className={`job-status ${row.partial ? "partial" : row.status}`}>{row.partial ? t.status.partial : t.status[row.status]}</span>
        <ChevronDown className="activity-chevron ms-row-chevron" size={16} aria-hidden />
      </span>
    </summary>
    <div className="ms-row-panel activity-detail">{row.detail}</div>
  </details>)}</div>;
}

function groupByDay(rows: Row[], limit: number, intlLocale: string) {
  const dayFormat = new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "long", year: "numeric" });
  const groups = new Map<string, Row[]>();
  for (const row of rows.slice(0, limit)) {
    const day = dayFormat.format(new Date(row.date));
    const group = groups.get(day) ?? [];
    group.push(row);
    groups.set(day, group);
  }
  return groups;
}

function ActivityPlaceholder({ error, loaded, empty, filter, onRetry }: {
  error: boolean;
  loaded: boolean;
  empty: boolean;
  filter: Filter;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  if (error) return <div className="activity-notice">
    <p className="error" role="alert">{t.activity.loadError}</p>
    <button type="button" className="secondary compact" onClick={onRetry}>{t.common.retry}</button>
  </div>;
  if (!loaded) return <p className="muted" role="status">{t.activity.loading}</p>;
  if (!empty) return null;
  return <p className="muted">{filter === "active" ? t.activity.emptyActive : filter === "failed" ? t.activity.emptyFailed : t.activity.emptyAll}</p>;
}

export function RecentActivity(props: ActivityAccount) {
  const { intlLocale, t } = useI18n();
  const [limit, setLimit] = useState(PAGE_SIZE);
  const { rows, loaded, error, retry } = useActivityFeed({ ...props, limit });
  const groups = groupByDay(rows, limit, intlLocale);
  const placeholder = <ActivityPlaceholder error={error} loaded={loaded} empty={!rows.length} filter="all" onRetry={retry} />;

  return <WorkspaceCard title={t.activity.recentTitle} compact={rows.length <= 2} fluid expanded={<>
    {placeholder}
    {[...groups].map(([day, entries]) => <div className="activity-group" key={day}>
      <h3>{day}</h3><ActivityList entries={entries} />
    </div>)}
    {rows.length > limit && <button type="button" className="secondary load-more" onClick={() => setLimit((count) => count + PAGE_SIZE)}>{t.activity.loadMore}</button>}
  </>}>
    {placeholder}
    {rows.length > 0 && <ActivityList entries={rows.slice(0, 10)} />}
  </WorkspaceCard>;
}

export default function ActivityPanel(props: ActivityAccount) {
  const { intlLocale, t } = useI18n();
  const [filter, setFilter] = useState<Filter>("all");
  const [sourceFilter, setSourceFilter] = useState<Exclude<ArchiveScope, "recent">>("all");
  const scope = !props.canMusic && sourceFilter === "music" ? "all" : sourceFilter;
  const [query, setQuery] = useState("");
  const [revision, refresh] = useState(0);
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const { rows, counts, loaded, error, retry } = useActivityFeed({
    ...props, filter, scope, revision, limit, includeCounts: true,
  });

  const dayFormat = useMemo(
    () => new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "long", year: "numeric" }),
    [intlLocale],
  );
  const timeFormat = useMemo(
    () => new Intl.DateTimeFormat(intlLocale, { hour: "numeric", minute: "2-digit" }),
    [intlLocale],
  );

  const pagedRows = useMemo(() => rows.slice(0, limit), [rows, limit]);
  const visibleRows = useMemo(
    () => filterArchiveEntries(pagedRows, { source: "all", query }),
    [pagedRows, query],
  );

  useEffect(() => {
    if (selectedKey && !visibleRows.some((entry) => rowKey(entry) === selectedKey)) {
      setSelectedKey(null);
    }
  }, [selectedKey, visibleRows]);

  const tabs = [
    { id: "all" as const, label: t.activity.filterAll },
    { id: "active" as const, label: t.activity.filterActive, badge: counts?.active },
    { id: "failed" as const, label: t.activity.filterFailed, badge: counts?.failed },
  ];
  const sourcePills = [
    { id: "all" as const, label: t.activity.sourceAll },
    { id: "media" as const, label: t.activity.sourceMedia },
    ...(props.canMusic ? [{ id: "music" as const, label: t.activity.sourceMusic }] : []),
    { id: "queries" as const, label: t.activity.sourceQueries },
  ];

  const visibleCount = visibleRows.length;
  const telemetry = !loaded
    ? undefined
    : fmt(t.activity.telemetryCounts, {
        total: visibleCount,
        unit: visibleCount === 1 ? t.activity.jobSingular : t.activity.jobPlural,
        active: counts?.active ?? 0,
      });

  const composer = <WorkspaceComposer
    onSubmit={(event) => { event.preventDefault(); }}
    label={t.activity.filterQueryLabel}
    icon={Search}
    action={t.activity.filterQueryAction}
    field={{
      id: "archive-query",
      type: "search",
      placeholder: t.activity.filterQueryPlaceholder,
      maxLength: 100,
      value: query,
      onChange: (event) => setQuery(event.target.value),
    }}
  />;

  const hasLocalFilter = Boolean(query.trim()) || scope !== "all";
  const emptyMessage = hasLocalFilter
    ? t.activity.emptyFiltered
    : filter === "active"
      ? t.activity.emptyActive
      : filter === "failed"
        ? t.activity.emptyFailed
        : t.activity.emptyAll;

  return <WorkspaceLibrary
    id="activity-title"
    title={t.activity.title}
    mode="list"
    tabs={sourcePills}
    activeTab={scope}
    onTabChange={(next) => { setSourceFilter(next); setLimit(PAGE_SIZE); setSelectedKey(null); }}
    tabsLabel={t.activity.sourceLabel}
    sorts={tabs}
    activeSort={filter}
    onSortChange={(next) => { setFilter(next); setLimit(PAGE_SIZE); setSelectedKey(null); }}
    sortsLabel={t.activity.filterLabel}
    scrollHeader
    headerActions={
      <button
        type="button"
        className="icon-button outline workspace-library-sync-btn"
        aria-label={t.activity.refresh}
        title={t.activity.refresh}
        onClick={() => refresh((tick) => tick + 1)}
      >
        <RefreshCw size={14} aria-hidden />
      </button>
    }
    telemetry={telemetry}
    items={visibleRows}
    getKey={rowKey}
    getGroupLabel={(row) => dayFormat.format(new Date(row.date))}
    selectedKey={selectedKey}
    onSelect={setSelectedKey}
    closeLabel={t.common.close}
    detailTitle={(row) => row.source === "media" ? row.title : musicTitle(row.url)}
    composer={composer}
    loading={!loaded && !error}
    loadingState={<p className="muted workspace-library-empty" role="status">{t.activity.loading}</p>}
    headerNotice={error ? (
      <div className="activity-notice">
        <p className="error" role="alert">{t.activity.loadError}</p>
        <button type="button" className="secondary compact" onClick={retry}>{t.common.retry}</button>
      </div>
    ) : undefined}
    emptyState={!error ? <p className="muted workspace-library-empty">{emptyMessage}</p> : undefined}
    footer={rows.length > limit ? (
      <div className="archive-footer">
        <button type="button" className="secondary load-more" onClick={() => setLimit((count) => count + PAGE_SIZE)}>
          {t.activity.loadMore}
        </button>
      </div>
    ) : undefined}
    renderRow={(row, { selected, onToggle, buttonRef }) => (
      <button
        ref={buttonRef}
        type="button"
        className="workspace-library-row"
        data-selected={selected || undefined}
        aria-expanded={selected}
        onClick={onToggle}
      >
        {row.source === "music" ? (
          <MusicActivityIdentity
            url={row.url}
            subtitle={<>{t.nav.sections.music} · <time dateTime={row.date}>{timeFormat.format(new Date(row.date))}</time></>}
          />
        ) : <>
          <span className="activity-icon" aria-hidden="true"><Film size={17} /></span>
          <span className="activity-name">
            <strong>{row.title}</strong>
            <small>{row.query ? t.activity.sourceQueries : t.nav.sections.media} · <time dateTime={row.date}>{timeFormat.format(new Date(row.date))}</time></small>
          </span>
        </>}
        <span className={`job-status ${row.partial ? "partial" : row.status}`}>
          {row.partial ? t.status.partial : t.status[row.status]}
        </span>
        <ChevronDown className="activity-chevron workspace-library-row-chevron" size={16} aria-hidden />
      </button>
    )}
    renderDetail={(row) => (
      <div className="archive-row-detail">
        <div className="archive-row-detail-heading">
          <h3>{row.source === "media" ? row.title : musicTitle(row.url)}</h3>
          <span className={`job-status ${row.partial ? "partial" : row.status}`}>
            {row.partial ? t.status.partial : t.status[row.status]}
          </span>
        </div>
        <div className="archive-row-detail-body">{row.detail}</div>
      </div>
    )}
  />;
}
