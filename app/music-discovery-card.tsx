"use client";

import Link from "next/link";
import { Shuffle } from "lucide-react";
import { useEffect, useState } from "react";
import { fmt } from "@/lib/i18n";
import {
  readDiscoveryResult, type DiscoveryEngine, type DiscoveryMetrics, type DiscoveryMode, type DiscoveryResult, type DiscoveryStatus,
} from "@/lib/muse-recommendations";
import { musicFavoriteUrl, musicQueueCanFit, type MusicQueueActions } from "@/lib/music";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";
import { MusicRecommendationList, useRecommendationFeedback } from "./music-recommendations";
import WorkspaceCard from "./workspace-card";
import { useMosaicExpansion } from "./workspace-mosaic";
import { formatCountdown, useCountdown } from "./use-countdown";

const ENGINE_LABELS = { quick: "Quick Discovery", curated: "Curated Discovery" } as const;
const MODE_KEYS: DiscoveryMode[] = ["mix", "artists", "deep"];
type Run = DiscoveryMetrics & { fallback: boolean };

export default function MusicDiscoveryCard({ onPrepare, queue }: { onPrepare: (url: string) => void; queue: MusicQueueActions }) {
  const { t } = useI18n();
  const mosaic = useMosaicExpansion();
  const [mode, setMode] = useState<DiscoveryMode>("mix");
  const [engine, setEngine] = useState<DiscoveryEngine>("quick");
  const [pilot, setPilot] = useState(false);
  const [runs, setRuns] = useState<Partial<Record<DiscoveryEngine, Run>>>({});
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<DiscoveryResult>();
  const [error, setError] = useState("");
  const [discovery, setDiscovery] = useState<{ status: DiscoveryStatus; skew: number }>();
  const feedback = useRecommendationFeedback(result?.items, result?.feedbackContext);
  const availableTracks = new Map((result?.items ?? []).flatMap(({ id, appleUrl }) => {
    const canonical = appleUrl && musicFavoriteUrl(appleUrl);
    return appleUrl && canonical && feedback.decisions[id] !== "hide" && !queue.queued.includes(canonical) ? [[canonical, appleUrl] as const] : [];
  }));
  const urls = [...availableTracks.values()];
  const isFallback = Boolean(runs[engine]?.fallback && !loading);
  const activeEngine: DiscoveryEngine = isFallback ? "quick" : engine;
  const rawWait = useCountdown(discovery?.status[activeEngine], discovery?.skew);
  const discoveryWait = result?.hasPool ? 0 : rawWait;
  const singleWait = useCountdown(queue.status?.ready[0], queue.skew);
  const batchWait = useCountdown(queue.status?.ready[urls.length - 1], queue.skew);
  const capacity = (count: number) => Boolean(queue.status && musicQueueCanFit(queue.status, count));
  const sendReady = queue.ready && !queue.sending && Boolean(queue.status);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      const { data } = await getSupabase().auth.getSession();
      if (controller.signal.aborted) return;
      if (!data.session) throw new Error(t.common.reLogin);
      const params = new URLSearchParams({ engine, mode, refresh: String(revision > 0) });
      const response = await fetch(`/api/music/recommendations?${params}`, {
        method: "POST", headers: { Authorization: `Bearer ${data.session.access_token}` }, signal: controller.signal,
      });
      const body = await response.json();
      if (controller.signal.aborted) return;
      if (body.availability && typeof body.availability.now === "string") {
        setDiscovery({ status: body.availability, skew: Date.parse(body.availability.now) - Date.now() });
      }
      if (!response.ok) throw new Error(body.error || t.cinema.recsError);
      const list = readDiscoveryResult(body);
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
  }, [revision, engine, mode, t.cinema.recsError, t.common.reLogin]);

  function refresh() {
    if (loading || discoveryWait > 0) return;
    setError("");
    setLoading(true);
    setRevision((value) => value + 1);
  }

  function selectMode(next: DiscoveryMode) {
    if (next === mode || loading) return;
    setError("");
    setResult(undefined);
    setLoading(true);
    setRevision(0);
    setMode(next);
  }

  function toggleCurated(checked: boolean) {
    setError("");
    setResult(undefined);
    setLoading(true);
    setRevision(0);
    setEngine(checked ? "curated" : "quick");
  }

  function content(expanded: boolean) {
    return <>
      <div className="recommendation-toolbar">
        <div className="segments discovery-modes" role="group" aria-label={t.music.discoverModeLabel}>
          {MODE_KEYS.map((key) => <button key={key} type="button" aria-pressed={mode === key} disabled={loading}
            onClick={() => selectMode(key)}>{t.music.modes[key]}</button>)}
        </div>
        <div className="recommendation-tools">
          {pilot && <label className="discovery-switch">
            <input type="checkbox" role="switch" checked={engine === "curated"} disabled={loading}
              onChange={(event) => toggleCurated(event.target.checked)} />
            Curated
          </label>}
          <button type="button" className="icon-button outline" aria-label={t.cinema.shuffleLabel} title={t.cinema.shuffleLabel}
            disabled={loading || discoveryWait > 0} onClick={refresh}><Shuffle size={16} aria-hidden /></button>
        </div>
      </div>
      {(discoveryWait > 0 || isFallback) && <div className="discovery-status-row">
        {discoveryWait > 0 && <small className="muted">{fmt(t.cinema.nextSelectionIn, { time: formatCountdown(discoveryWait) })}</small>}
        {isFallback && <small className="muted discovery-fallback" role="status">{t.cinema.quickFallback}</small>}
      </div>}
      {loading && <small className="muted" role="status">{t.cinema.loadingRecs}</small>}
      {loading && !result?.items.length && (
        <ul className="discovery-skeleton" aria-hidden="true">
          {[0, 1, 2].map((index) => (
            <li key={index} className="discovery-skeleton-row">
              <span className="discovery-skeleton-art" />
              <span className="discovery-skeleton-lines">
                <span className="discovery-skeleton-line is-title" />
                <span className="discovery-skeleton-line is-sub" />
              </span>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {!loading && result?.status === "no_profile" && <p className="muted">
        {t.music.noProfileBeforeLink}<Link className="text-link" href="/ajustes/the-muse">{t.music.noProfileLink}</Link>{t.music.noProfileAfterLink}
      </p>}
      {!loading && result?.status === "no_matches" && <p className="muted">{t.cinema.catalogShort}</p>}
      {urls.length > 0 && !loading && <div className="discovery-send">
        <button type="button" className="secondary compact" disabled={!sendReady || batchWait > 0 || !capacity(urls.length)}
          onClick={() => queue.send(urls)}>{t.music.sendAllTracks}</button>
        <div className="discovery-send-meta">
          <small className="muted">
            {urls.length} {urls.length === 1 ? t.music.trackAvailableSingular : t.music.trackAvailablePlural} · {queue.formats || t.music.chooseFormatShort} · {t.music.authNotice}
          </small>
          {singleWait > 0 && <small className="muted">{fmt(t.music.nextOrderIn, { time: formatCountdown(singleWait) })}</small>}
          {urls.length > 1 && batchWait > singleWait && <small className="muted">{fmt(t.music.batchAvailableIn, { time: formatCountdown(batchWait) })}</small>}
          {queue.status && (!capacity(1) || !capacity(urls.length)) && <small className="muted">{t.music.waitQueueSpace}</small>}
          {queue.formats.includes("FLAC") && !queue.ready && <small className="muted">{t.music.confirmFlacInBar}</small>}
        </div>
      </div>}
      {!!result?.items.length && (
        <div className={loading ? "discovery-results-loading" : undefined} aria-busy={loading || undefined}>
          <MusicRecommendationList feedback={feedback} onPrepare={(source) => {
              mosaic?.setActiveCard(null);
              onPrepare(source);
            }}
            items={result.items} compact={!expanded} send={{ ready: sendReady && !singleWait && capacity(1), queued: queue.queued, run: queue.send }} />
        </div>
      )}
      {pilot && expanded && Object.keys(runs).length > 0 && <details className="discovery-metrics">
        <summary>{t.cinema.compareEngines}</summary>
        <ul className="workspace-list">
          {(Object.entries(runs) as [DiscoveryEngine, Run][]).map(([kind, run]) => <li key={kind}>
            <div className="workspace-list-name">
              <strong>{ENGINE_LABELS[kind]}{run.fallback ? ` · ${t.cinema.quickSelection}` : ""}</strong>
              <small>{(run.elapsedMs / 1000).toFixed(1)} s · {fmt(t.music.songsCount, { count: run.recordings })} · {fmt(t.music.artistsCount, { count: run.artists })} · {fmt(t.music.verifiedLinks, { count: run.verified })}</small>
              {run.newArtists !== undefined && <small>{fmt(t.music.newArtistsCount, { count: run.newArtists })}</small>}
              {kind === "quick" ? <small>{t.cinema.zeroGeminiTokens}</small> : run.usage
                ? <small>{fmt(t.cinema.tokensSummary, { model: run.usage.model, input: run.usage.input, output: run.usage.output })}
                  {run.usage.thinking === null ? t.cinema.thinkingMissing : fmt(t.cinema.thinkingCount, { count: run.usage.thinking })}</small>
                : <small>{t.cinema.noNewUsage}</small>}
            </div>
          </li>)}
        </ul>
      </details>}
    </>;
  }

  return <WorkspaceCard title={t.music.discoverTitle} className="music-tile-discovery" expanded={content(true)}>{content(false)}</WorkspaceCard>;
}
