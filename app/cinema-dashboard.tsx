"use client";

import Link from "next/link";
import { ChevronDown, Download, Film, RefreshCw } from "lucide-react";
import { useId, useState, type FormEvent, type ReactNode } from "react";
import { fmt } from "@/lib/i18n";
import { isActive, jobDescription, requestPayload, sameRequest, searchResults, type CreateJob } from "@/lib/jobs";
import { formatBytes, readLibraryPage } from "@/lib/library";
import type { Job, MediaResult } from "@/lib/supabase";
import { MEDIA_VIEWS } from "@/lib/workspace-navigation";
import CinemaDiscoveryCard from "./cinema-discovery-card";
import CinemaWatchingCard from "./cinema-watching-card";
import { useI18n } from "./i18n-provider";
import MediaPoster from "./media-poster";
import WorkspaceCard from "./workspace-card";
import { WorkspaceMosaic, WorkspaceStream } from "./workspace-mosaic";

type MediaActions = { jobs: Job[]; busy: boolean; createJob: CreateJob };

function MediaCard({ media, jobs, busy, createJob, canRequest }: MediaActions & { media: MediaResult; canRequest: boolean }) {
  const { t } = useI18n();
  const id = useId();
  const [seasons, setSeasons] = useState("1");
  const [error, setError] = useState<string | null>(null);
  const [sentId, setSentId] = useState<string | null>(null);
  const sentJob = jobs.find((job) => job.id === sentId);
  const sent = sentId !== null && sentJob?.status !== "failed";
  let duplicate = false;
  try { duplicate = jobs.some((job) => sameRequest(job, requestPayload(media, seasons))); } catch { /* Validation appears on submit. */ }
  const available = media.availability === "available";
  const availabilityLabels: Record<string, string> = t.cinema.availability;

  async function request(event: FormEvent) {
    event.preventDefault();
    setError(null);
    try {
      const job = await createJob("request_media", { ...requestPayload(media, seasons), display_title: media.title });
      if (job) setSentId(job.id);
    } catch (reason) { setError(reason instanceof Error ? reason.message : t.cinema.requestError); }
  }

  return <details className="cinema-result">
    <summary>
      <MediaPoster path={media.poster_path} />
      <span className="workspace-list-name">
        <strong>{media.title}</strong>
        <small>{[media.year, media.availability && availabilityLabels[media.availability]].filter(Boolean).join(" · ")}</small>
      </span>
      <ChevronDown size={15} className="activity-chevron" aria-hidden />
    </summary>
    <div className="cinema-result-detail">
      {typeof media.overview === "string" && media.overview && <p className="overview">{media.overview}</p>}
      {canRequest && <form onSubmit={request} className="request-form">
        {media.media_type === "tv" && <div className="season-field">
          <label htmlFor={id}>{t.cinema.seasonsLabel}</label>
          <input id={id} value={seasons} onChange={(event) => { setSeasons(event.target.value); setSentId(null); setError(null); }} placeholder="1, 2" aria-describedby={`${id}-hint`} disabled={busy} />
          <small id={`${id}-hint`} className="muted">{t.cinema.seasonsHint}</small>
        </div>}
        <button disabled={busy || duplicate || sent || available}>{available ? t.cinema.alreadyAvailable : duplicate || sent ? t.cinema.requestSent : t.cinema.requestAction}</button>
      </form>}
      {!canRequest && !media.overview && <p className="muted">{t.cinema.noOverview}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </div>
  </details>;
}

function SearchResultGroup({ title, items, searchJob, canRequest, ...actions }: MediaActions & {
  title: string; items: MediaResult[]; searchJob?: Job; canRequest: boolean;
}) {
  if (!items.length) return null;
  return <section className="cinema-search-group">
    <h3>{title}</h3>
    <ul className="workspace-list cinema-list">
      {items.map((media) => (
        <li key={`${searchJob?.id}-${media.media_type}-${media.tmdb_id}`}>
          <MediaCard media={media} canRequest={canRequest} {...actions} />
        </li>
      ))}
    </ul>
  </section>;
}

function CinemaDownloads({ jobs, busy, createJob }: MediaActions) {
  const { intlLocale, t } = useI18n();
  const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "short", timeStyle: "short" });
  const matches = jobs.filter((job) => job.type === "library_list" && job.payload.media_type === "download" &&
    job.payload.page === 1 && job.payload.query === "");
  const latest = matches[0];
  const loaded = matches.find((job) => job.status === "done");
  const page = readLibraryPage(loaded?.result);
  const reading = isActive(latest);
  const updated = loaded?.finished_at;
  const control = (label: string) => <button type="button" className="icon-button outline" aria-label={label} title={label}
    disabled={busy || reading} onClick={() => { void createJob("library_list", { media_type: "download", page: 1, query: "" }); }}>
    <RefreshCw size={16} aria-hidden />
  </button>;

  function list(full: boolean) {
    return <>
      {reading && <p className="muted" role="status">{t.cinema.checkingQbit}</p>}
      {latest?.status === "failed" && <p className="error" role="alert">{latest.error || t.cinema.downloadsError}</p>}
      {page ? <>
        {updated && <small className="muted">{t.cinema.checkedAt} <time dateTime={updated}>{dateTime.format(new Date(updated))}</time></small>}
        {page.items.length ? <ul className="workspace-list">
          {(full ? page.items : page.items.slice(0, 10)).map((item) => <li key={item.id}>
            <span className="activity-icon" aria-hidden="true"><Download size={16} /></span>
            <span className="workspace-list-name"><strong>{item.title}</strong><small>{typeof item.downloaded_bytes === "number"
              ? fmt(t.cinema.downloadedBytes, { size: formatBytes(item.downloaded_bytes) }) : formatBytes(item.size_bytes)}</small></span>
          </li>)}
        </ul> : <p className="muted">{t.cinema.noDownloads}</p>}
      </> : !latest && <p className="muted">{t.cinema.tapRefreshQbit}</p>}
      {loaded && !page && <p className="error">{t.cinema.qbitUnreadable}</p>}
      {full && <div className="cinema-download-actions">
        {control(t.cinema.refreshDownloadsFull)}
        <Link className="text-link" href={MEDIA_VIEWS.library.path}>{t.cinema.manageInLibrary}</Link>
      </div>}
    </>;
  }

  return <WorkspaceCard className="cinema-tile-downloads" title={t.cinema.downloadsTitle} compact fluid actions={control(t.cinema.refreshDownloads)} expanded={list(true)}>
    {list(false)}
  </WorkspaceCard>;
}

function CinemaRecentRequests({ jobs }: { jobs: Job[] }) {
  const { intlLocale, t } = useI18n();
  const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "short", timeStyle: "short" });
  const requests = jobs.filter((job) => job.type === "request_media");

  function list(full: boolean) {
    if (!requests.length) return <p className="muted">{t.cinema.recentRequestsEmpty}</p>;
    return <>
      <ul className="workspace-list">
        {(full ? requests : requests.slice(0, 10)).map((job) => <li key={job.id}>
          <span className="activity-icon" aria-hidden="true"><Film size={16} /></span>
          <span className="workspace-list-name">
            <strong>{jobDescription(job).replace(/^Pedido:\s*/, "")}</strong>
            <small>{t.status[job.status]} · <time dateTime={job.created_at}>{dateTime.format(new Date(job.created_at))}</time></small>
          </span>
        </li>)}
      </ul>
      {full && <Link className="text-link" href="/actividad">{t.common.viewActivity}</Link>}
    </>;
  }

  return <WorkspaceCard className="cinema-tile-downloads" title={t.cinema.recentRequestsTitle} compact fluid expanded={list(true)}>
    {list(false)}
  </WorkspaceCard>;
}

export default function CinemaDashboard({ intro, composer, searchJob, jobs, busy, createJob, canRequest, canDownloads }: {
  intro: ReactNode;
  composer?: ReactNode;
  searchJob?: Job;
  jobs: Job[];
  busy: boolean;
  createJob: CreateJob;
  canRequest: boolean;
  canDownloads: boolean;
}) {
  const { t } = useI18n();
  const pending = isActive(searchJob);
  const results = searchResults(searchJob);
  const movieResults = results.filter((item) => item.media_type === "movie");
  const seriesResults = results.filter((item) => item.media_type === "tv");
  const mediaActions = { jobs, busy, createJob, canRequest, searchJob };

  const conversation = searchJob ? <article className="chat-turn" aria-live="polite">
    <p className="chat-user">{String(searchJob.payload.query)}</p>
    <div className="chat-assistant cinema-search-turn">
      <span className={`job-status ${searchJob.status}`}>{t.status[searchJob.status]}</span>
      {pending && <p className="muted">{t.cinema.searchingHomelab}</p>}
      {searchJob.status === "failed" && <p className="error">{searchJob.error || t.cinema.searchIncomplete}</p>}
      {searchJob.status === "done" && <>
        <p>{results.length
          ? fmt(t.cinema.foundSummary, {
            movies: movieResults.length,
            movieWord: movieResults.length === 1 ? t.cinema.movieSingular : t.cinema.moviePlural,
            series: seriesResults.length,
            seriesWord: seriesResults.length === 1 ? t.cinema.seriesSingular : t.cinema.seriesPlural,
          })
          : t.cinema.noSearchMatches}</p>
        {results.length > 0 && <div className="cinema-search-results">
          <SearchResultGroup title={t.cinema.moviesHeading} items={movieResults} {...mediaActions} />
          <SearchResultGroup title={t.cinema.seriesHeading} items={seriesResults} {...mediaActions} />
        </div>}
      </>}
    </div>
  </article> : <p className="muted">{t.cinema.writeToSearch}</p>;

  return <WorkspaceMosaic className="cinema-dashboard" intro={intro} composer={composer}
    primary={<WorkspaceCard title={t.cinema.searchCardTitle} variant="stream" expanded={<WorkspaceStream>{conversation}</WorkspaceStream>}>
      <WorkspaceStream>{conversation}</WorkspaceStream>
    </WorkspaceCard>}
    side={<>
      <CinemaWatchingCard jobs={jobs} busy={busy} createJob={createJob} canRequest={canRequest} />
      <CinemaDiscoveryCard jobs={jobs} busy={busy} createJob={createJob} canRequest={canRequest} />
      {canDownloads ? <CinemaDownloads jobs={jobs} busy={busy} createJob={createJob} /> : <CinemaRecentRequests jobs={jobs} />}
    </>} />;
}
