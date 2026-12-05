"use client";

import Link from "next/link";
import { Check, Eye, Send, Shuffle, ThumbsDown, ThumbsUp, Upload } from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import {
  parseLetterboxdCsv, readCinemaDiscoveryResult,
  type CinemaDiscoveryMetrics, type CinemaDiscoveryMode, type CinemaDiscoveryResult,
  type CinemaFeedback, type CinemaKindFilter, type CinemaRecommendation, type CinemaStatusPayload,
} from "@/lib/cinema-profile";
import { fmt } from "@/lib/i18n";
import { parseSeasons, sameRequest, type CreateJob } from "@/lib/jobs";
import { record, type DiscoveryEngine } from "@/lib/muse-recommendations";
import { getSupabase, type Job } from "@/lib/supabase";
import { SETTINGS_TABS } from "@/lib/workspace-navigation";
import { useI18n } from "./i18n-provider";
import MediaPoster from "./media-poster";
import WorkspaceCard from "./workspace-card";
import { formatCountdown, useCountdown } from "./use-countdown";

const ENGINE_LABELS = { quick: "Quick Discovery", curated: "Curated Cinema" } as const;
const MODE_KEYS: CinemaDiscoveryMode[] = ["mix", "fresh", "deep", "library"];
const KIND_KEYS: CinemaKindFilter[] = ["all", "movie", "tv"];
const IMPORT_BATCH_SIZE = 25;
type Run = CinemaDiscoveryMetrics & { fallback: boolean };

function useCinemaFeedback(items: CinemaRecommendation[] = []) {
  const { t } = useI18n();
  const [decisions, setDecisions] = useState<Record<string, CinemaFeedback>>({});
  const [pending, setPending] = useState<string[]>([]);
  const [error, setError] = useState("");
  const inFlight = useRef(new Set<string>());
  const key = items.map((item) => item.key).join(",");

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    async function load() {
      const { data } = await getSupabase().rpc("cinema_recommendation_feedback", { p_keys: key.split(",") })
        .abortSignal(controller.signal);
      const previous = record(data);
      if (!controller.signal.aborted && previous) {
        const saved: Record<string, CinemaFeedback> = {};
        for (const [entryKey, decision] of Object.entries(previous)) {
          if (decision === "more" || decision === "hide" || decision === "seen") saved[entryKey] = decision;
        }
        setDecisions((current) => ({ ...saved, ...current }));
      }
    }
    void load().catch(() => undefined);
    return () => controller.abort();
  }, [key]);

  async function send(item: CinemaRecommendation, decision: CinemaFeedback) {
    if (decisions[item.key] === decision || inFlight.current.has(item.key)) return;
    inFlight.current.add(item.key);
    setPending([...inFlight.current]);
    setError("");
    try {
      const { error: rpcError } = await getSupabase().rpc("cinema_record_feedback", {
        p_media_type: item.media_type,
        p_tmdb_id: item.tmdb_id,
        p_decision: decision,
      });
      if (rpcError) throw rpcError;
      setDecisions((current) => ({ ...current, [item.key]: decision }));
    } catch {
      setError(t.cinema.feedbackError);
    } finally {
      inFlight.current.delete(item.key);
      setPending([...inFlight.current]);
    }
  }

  return { decisions, pending, error, send };
}

function CinemaRecommendationRow({ item, compact, numbered, feedback, jobs, busy, createJob, canRequest }: {
  item: CinemaRecommendation;
  compact: boolean;
  numbered?: number;
  feedback: ReturnType<typeof useCinemaFeedback>;
  jobs: Job[];
  busy: boolean;
  createJob: CreateJob;
  canRequest: boolean;
}) {
  const { t } = useI18n();
  const seasonsId = useId();
  const [seasons, setSeasons] = useState("1");
  const [reqError, setReqError] = useState("");
  const [sentId, setSentId] = useState<string | null>(null);
  const decision = feedback.decisions[item.key];
  const sentJob = jobs.find((job) => job.id === sentId);
  const sent = sentId !== null && sentJob?.status !== "failed";

  let duplicate = false;
  try {
    const reqPayload: Record<string, unknown> = {
      media_type: item.media_type,
      tmdb_id: item.tmdb_id,
      ...(item.media_type === "tv" ? { seasons: parseSeasons(seasons) } : {}),
    };
    duplicate = jobs.some((job) => sameRequest(job, reqPayload));
  } catch { /* Season syntax errors are reported on submit. */ }
  const requested = duplicate || sent;

  async function submitRequest(rawSeasons = seasons) {
    setReqError("");
    try {
      const nextPayload: Record<string, unknown> = {
        media_type: item.media_type,
        tmdb_id: item.tmdb_id,
        display_title: item.title,
        ...(item.media_type === "tv" ? { seasons: parseSeasons(rawSeasons) } : {}),
      };
      const job = await createJob("request_media", nextPayload);
      if (job) setSentId(job.id);
    } catch (reason) {
      setReqError(reason instanceof Error ? reason.message : t.cinema.requestError);
    }
  }

  function onSeriesSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void submitRequest(seasons);
  }

  if (decision === "hide" || decision === "seen") return null;

  const meta = [
    item.media_type === "tv" ? t.chat.series : t.chat.movie,
    item.year,
    item.rating ? `${item.rating.toFixed(1)}/10` : null,
  ].filter(Boolean).join(" · ");

  return <li>
    {numbered !== undefined && <span className="recommendation-number"><span className="sr-only">{t.cinema.recNumberPrefix}</span>{numbered}</span>}
    <MediaPoster path={item.poster_path} />
    <div className="workspace-list-name">
      <strong>
        {item.title}
        {item.in_library && <span className="cinema-library-badge">{t.cinema.inJellyfinBadge}</span>}
      </strong>
      <small>{compact ? meta : [meta, ...item.genres.slice(0, 2)].filter(Boolean).join(" · ")}</small>
      {!compact && <>
        <small>{item.reason}</small>
        {item.overview && <small className="cinema-discovery-overview">{item.overview}</small>}
        {canRequest && !item.in_library && item.media_type === "tv" && <form className="cinema-tv-request" onSubmit={onSeriesSubmit}>
          <label htmlFor={seasonsId} className="sr-only">{fmt(t.cinema.seasonsFor, { title: item.title })}</label>
          <input id={seasonsId} value={seasons} disabled={busy}
            onChange={(event) => { setSeasons(event.target.value); setSentId(null); setReqError(""); }}
            placeholder={t.cinema.seasonsPlaceholder} aria-label={fmt(t.cinema.seasonsFor, { title: item.title })} />
          <button type="submit" className="secondary compact" disabled={busy || requested}>
            {requested ? t.cinema.requestSent : t.cinema.requestAction}
          </button>
        </form>}
        {reqError && <small className="error" role="alert">{reqError}</small>}
      </>}
    </div>
    <div className="recommendation-feedback">
      <button type="button" className="icon-button outline"
        aria-label={fmt(t.cinema.moreLikeTitle, { title: item.title })} title={t.cinema.moreLikeThis}
        aria-pressed={decision === "more"} disabled={feedback.pending.includes(item.key)}
        onClick={() => { void feedback.send(item, "more"); }}><ThumbsUp size={15} aria-hidden /></button>
      <button type="button" className="icon-button outline"
        aria-label={fmt(t.cinema.markSeenTitle, { title: item.title })} title={t.cinema.alreadySeen}
        disabled={feedback.pending.includes(item.key)}
        onClick={() => { void feedback.send(item, "seen"); }}><Eye size={15} aria-hidden /></button>
      <button type="button" className="icon-button outline"
        aria-label={fmt(t.cinema.hideTitle, { title: item.title })} title={t.cinema.hide}
        disabled={feedback.pending.includes(item.key)}
        onClick={() => { void feedback.send(item, "hide"); }}><ThumbsDown size={15} aria-hidden /></button>
      {canRequest && !item.in_library && (compact || item.media_type === "movie") && <button type="button" className="icon-button outline"
        disabled={busy || requested}
        aria-label={requested ? fmt(t.cinema.alreadyRequested, { title: item.title }) : item.media_type === "tv" ? fmt(t.cinema.requestSeasonOneOf, { title: item.title }) : fmt(t.cinema.requestTitleLabel, { title: item.title })}
        title={requested ? t.cinema.requestSent : item.media_type === "tv" ? t.cinema.requestSeasonOne : t.cinema.requestMovie}
        onClick={() => { void submitRequest("1"); }}>
        {requested ? <Check size={15} aria-hidden /> : <Send size={15} aria-hidden />}
      </button>}
    </div>
  </li>;
}

export default function CinemaDiscoveryCard({ jobs, busy, createJob, canRequest }: {
  jobs: Job[];
  busy: boolean;
  createJob: CreateJob;
  canRequest: boolean;
}) {
  const { t } = useI18n();
  const fileInputId = useId();
  const [mode, setMode] = useState<CinemaDiscoveryMode>("mix");
  const [kind, setKind] = useState<CinemaKindFilter>("all");
  const [engine, setEngine] = useState<DiscoveryEngine>("quick");
  const [pilot, setPilot] = useState(false);
  const [configured, setConfigured] = useState(true);
  const [runs, setRuns] = useState<Partial<Record<DiscoveryEngine, Run>>>({});
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<CinemaDiscoveryResult>();
  const [error, setError] = useState("");
  const [discovery, setDiscovery] = useState<{ status: CinemaStatusPayload; skew: number }>();
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState("");
  const [importError, setImportError] = useState("");
  const feedback = useCinemaFeedback(result?.items);

  const isFallback = Boolean(runs[engine]?.fallback && !loading);
  const activeEngine: DiscoveryEngine = isFallback ? "quick" : engine;
  const rawWait = useCountdown(discovery?.status[activeEngine], discovery?.skew);
  const discoveryWait = result?.hasPool ? 0 : rawWait;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const { data } = await getSupabase().auth.getSession();
      if (controller.signal.aborted) return;
      if (!data.session) throw new Error(t.common.reLogin);
      const params = new URLSearchParams({ engine, mode, kind, refresh: String(revision > 0) });
      const response = await fetch(`/api/cinema/recommendations?${params}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${data.session.access_token}` },
        signal: controller.signal,
      });
      const body = await response.json();
      if (controller.signal.aborted) return;
      if (body.configured === false) {
        setConfigured(false);
        setResult(undefined);
        setError("");
        return;
      }
      setConfigured(true);
      if (body.availability && typeof body.availability.now === "string") {
        setDiscovery({ status: body.availability, skew: Date.parse(body.availability.now) - Date.now() });
      }
      if (!response.ok) throw new Error(body.error || t.cinema.recsError);
      const list = readCinemaDiscoveryResult(body);
      if (!list) throw new Error(t.cinema.recsError);
      setPilot(body.pilot === true);
      if (body.metrics) {
        const run: Run = { ...body.metrics, fallback: engine === "curated" && list.engine !== "curated" };
        setRuns((current) => ({ ...current, [engine]: run }));
      }
      setResult(list);
    }
    void load().catch((reason) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : t.cinema.recsError);
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [revision, engine, mode, kind, t.cinema.recsError, t.common.reLogin]);

  function refresh() {
    if (loading || discoveryWait > 0) return;
    setError("");
    setLoading(true);
    setRevision((value) => value + 1);
  }

  function selectMode(next: CinemaDiscoveryMode) {
    if (next === mode || loading) return;
    setError("");
    setLoading(true);
    setRevision(0);
    setMode(next);
  }

  function selectKind(next: CinemaKindFilter) {
    if (next === kind || loading) return;
    setError("");
    setLoading(true);
    setRevision(0);
    setKind(next);
  }

  function toggleCurated(checked: boolean) {
    setError("");
    setLoading(true);
    setRevision(0);
    setEngine(checked ? "curated" : "quick");
  }

  async function importLetterboxd(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || importing) return;
    setImportError("");
    setImportStatus("");
    setImporting(true);
    try {
      const csvText = await file.text();
      const rows = parseLetterboxdCsv(csvText, 300);
      const { data } = await getSupabase().auth.getSession();
      if (!data.session) throw new Error(t.common.reLogin);
      let totalImported = 0;
      for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
        const chunk = rows.slice(offset, offset + IMPORT_BATCH_SIZE);
        setImportStatus(fmt(t.cinema.importingProgress, { current: Math.min(offset + chunk.length, rows.length), total: rows.length }));
        const response = await fetch("/api/cinema/import-letterboxd", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${data.session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ rows: chunk }),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || t.cinema.importBatchError);
        totalImported += Number(body.imported ?? 0);
      }
      setImportStatus(fmt(t.cinema.importDoneCinema, { count: totalImported }));
      setLoading(true);
      setRevision((value) => value + 1);
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : t.cinema.csvReadError);
      setImportStatus("");
    } finally {
      setImporting(false);
    }
  }

  const allHidden = Boolean(
    result?.items.length && result.items.every(({ key }) => {
      const decision = feedback.decisions[key];
      return decision === "hide" || decision === "seen";
    }),
  );

  function content(expanded: boolean) {
    if (!configured) {
      return <p className="muted">{t.cinema.missingTmdbEnv}</p>;
    }

    return <>
      <div className="recommendation-toolbar cinema-discovery-toolbar">
        <div className="segments discovery-modes mobile-scroll-rail" role="group" aria-label={t.cinema.discoverModeLabel}>
          {MODE_KEYS.map((key) => <button key={key} type="button" aria-pressed={mode === key} disabled={loading}
            onClick={() => selectMode(key)}>{t.cinema.modes[key]}</button>)}
        </div>
        <div className="cinema-toolbar-secondary">
          <div className="segments discovery-modes cinema-kind-segments" role="group" aria-label={t.cinema.discoverKindLabel}>
            {KIND_KEYS.map((key) => <button key={key} type="button" aria-pressed={kind === key} disabled={loading}
              onClick={() => selectKind(key)}>{t.cinema.kinds[key]}</button>)}
          </div>
          <div className="recommendation-tools">
            {pilot && mode !== "library" && <label className="discovery-switch">
              <input type="checkbox" role="switch" checked={engine === "curated"} disabled={loading}
                onChange={(event) => toggleCurated(event.target.checked)} />
              Curated
            </label>}
            <button type="button" className="icon-button outline" aria-label={t.cinema.shuffleLabel} title={t.cinema.shuffleLabel}
              disabled={loading || discoveryWait > 0} onClick={refresh}><Shuffle size={16} aria-hidden /></button>
          </div>
        </div>
      </div>
      {(discoveryWait > 0 || isFallback) && <div className="discovery-status-row">
        {discoveryWait > 0 && <small className="muted">{fmt(t.cinema.nextSelectionIn, { time: formatCountdown(discoveryWait) })}</small>}
        {isFallback && <small className="muted discovery-fallback" role="status">{t.cinema.quickFallback}</small>}
      </div>}
      {loading && <small className="muted" role="status">{t.cinema.loadingRecs}</small>}
      {error && <p className="error" role="alert">{error}</p>}
      {!loading && result?.status === "no_matches" && <p className="muted">{mode === "library" ? t.cinema.libraryEmptyHint : t.cinema.catalogShort}</p>}
      {!!result?.items.length && <>
        <ol className={expanded ? "workspace-list cinema-discovery-list" : "workspace-list cinema-discovery-list cinema-discovery-compact"}>
          {result.items.map((item) => (
            <CinemaRecommendationRow key={item.key} item={item} compact={!expanded} feedback={feedback}
              jobs={jobs} busy={busy} createJob={createJob} canRequest={canRequest} />
          ))}
        </ol>
        {allHidden && <p className="muted">{t.cinema.allHiddenShuffle}</p>}
        {feedback.error && <p className="error" role="alert">{feedback.error}</p>}
      </>}
      {expanded && <details className="discovery-metrics">
        <summary>{t.cinema.importLetterboxdSummary}</summary>
        <div className="cinema-letterboxd">
          <p className="muted">{t.cinema.importLetterboxdHint}</p>
          <div className="cinema-download-actions">
            <label htmlFor={fileInputId} className="secondary compact cinema-upload-label">
              <Upload size={14} aria-hidden />
              {importing ? t.cinema.importing : t.cinema.selectCsv}
            </label>
            <Link className="text-link" href={SETTINGS_TABS.cinema.path}>{t.cinema.manageRssInSettings}</Link>
          </div>
          <input id={fileInputId} className="sr-only" type="file" accept=".csv,text/csv" disabled={importing}
            onChange={(event) => { void importLetterboxd(event); }} />
          {importStatus && <small className="muted" role="status">{importStatus}</small>}
          {importError && <p className="error" role="alert">{importError}</p>}
        </div>
      </details>}
      {pilot && expanded && Object.keys(runs).length > 0 && <details className="discovery-metrics">
        <summary>{t.cinema.compareEngines}</summary>
        <ul className="workspace-list">
          {(Object.entries(runs) as [DiscoveryEngine, Run][]).map(([runKind, run]) => <li key={runKind}>
            <div className="workspace-list-name">
              <strong>{ENGINE_LABELS[runKind]}{run.fallback ? ` · ${t.cinema.quickSelection}` : ""}</strong>
              <small>{(run.elapsedMs / 1000).toFixed(1)} s · {run.titles} {run.titles === 1 ? t.cinema.titleSingular : t.cinema.titlePlural}</small>
              {runKind === "quick" ? <small>{t.cinema.zeroGeminiTokens}</small> : run.usage
                ? <small>{fmt(t.cinema.tokensSummary, { model: run.usage.model, input: run.usage.input, output: run.usage.output })}
                  {run.usage.thinking === null ? t.cinema.thinkingMissing : fmt(t.cinema.thinkingCount, { count: run.usage.thinking })}</small>
                : <small>{t.cinema.noNewUsage}</small>}
            </div>
          </li>)}
        </ul>
      </details>}
    </>;
  }

  return <WorkspaceCard title={t.cinema.discoverTitle} className="cinema-tile-discovery" expanded={content(true)}>{content(false)}</WorkspaceCard>;
}

export function ChatCinemaRecommendations({ items, jobs, busy, createJob, canRequest }: {
  items: CinemaRecommendation[];
  jobs: Job[];
  busy: boolean;
  createJob: CreateJob;
  canRequest: boolean;
}) {
  const { t } = useI18n();
  const feedback = useCinemaFeedback(items);
  const allHidden = items.length > 0 && items.every(({ key }) => {
    const decision = feedback.decisions[key];
    return decision === "hide" || decision === "seen";
  });
  return <>
    <ol className="workspace-list workspace-rec-grid music-recommendations cinema-discovery-list">
      {items.map((item, index) => (
        <CinemaRecommendationRow key={item.key} item={item} compact={false} numbered={index + 1}
          feedback={feedback} jobs={jobs} busy={busy} createJob={createJob} canRequest={canRequest} />
      ))}
    </ol>
    {allHidden && <p className="muted">{t.cinema.allHiddenChat}</p>}
    {feedback.error && <p className="error" role="alert">{feedback.error}</p>}
  </>;
}
