"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Search, SlidersHorizontal, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { getSupabase, type JobStatus } from "@/lib/supabase";
import { fmt } from "@/lib/i18n";
import { queueError } from "@/lib/jobs";
import { BRAND } from "@/lib/branding";
import { readAppleSearchInput } from "@/lib/apple-music-ranking";
import type { AppleCatalogResult } from "@/lib/apple-music-catalog";
import {
  FORMATS, REQUEST_FORMATS, MUSIC_COLUMNS, conflictsWithLossless, isMusicLink, musicFavoriteUrl, musicQueueCanFit,
  validMusicFormats, type RequestFormat, type MusicJob, type MusicSubmissionStatus,
} from "@/lib/music";
import { useI18n } from "./i18n-provider";
import { FlacConfirmation, MusicPreparedOrder } from "./music-preview";
import WorkspacePopover from "./workspace-popover";
import MusicDashboard from "./music-dashboard";
import MusicCatalogResults, { type MusicCatalogSearch } from "./music-catalog-results";
import { WorkspaceComposer, WorkspaceFlow, WorkspaceWelcome } from "./workspace-ui";
import { formatCountdown, useCountdown } from "./use-countdown";
import { useWorkspaceTransientSlot } from "./use-workspace-transient-slot";

type MusicSlot = { kind: "search"; search: MusicCatalogSearch } | { kind: "prepared"; url: string };

function removeMusicHandoff(current = new URL(window.location.href)) {
  if (!current.searchParams.has("enlace")) return;
  current.searchParams.delete("enlace");
  window.history.replaceState(null, "", current.pathname + current.search + current.hash);
}

export default function MusicPanel({ visible }: { visible: boolean }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [formats, setFormats] = useState<RequestFormat[]>(["mp3"]);
  const [flacConfirmed, setFlacConfirmed] = useState(false);
  const [jobs, setJobs] = useState<MusicJob[]>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState(false);
  const [notice, setNotice] = useState("");
  const [queue, setQueue] = useState<{ status: MusicSubmissionStatus; skew: number }>();
  const [queueRevision, refreshQueue] = useState(0);
  const searchRequest = useRef<AbortController | null>(null);
  const pathname = usePathname();
  const handoff = useSearchParams().get("enlace");
  const cancelSearch = useCallback(() => {
    searchRequest.current?.abort();
    searchRequest.current = null;
  }, []);
  const { value: slot, show: showSlot, dismiss: clearSlot } =
    useWorkspaceTransientSlot<MusicSlot>(visible ? pathname : null, cancelSearch);
  const showPrepared = useCallback((url: string) => {
    cancelSearch();
    setQuery("");
    setError("");
    setFlacConfirmed(false);
    showSlot({ kind: "prepared", url });
  }, [cancelSearch, showSlot]);
  const submitting = useRef(false);
  const previous = useRef(new Map<string, JobStatus>());
  const wantsFlac = formats.includes("flac");
  const ready = validMusicFormats(formats) && (!wantsFlac || flacConfirmed);
  const preparedUrl = slot?.kind === "prepared" ? slot.url : null;
  const url = preparedUrl ?? query;
  const input = url.trim();
  const submitWait = useCountdown(queue?.status.ready[0], queue?.skew);
  const queueFull = Boolean(queue && !musicQueueCanFit(queue.status, 1));

  useLayoutEffect(() => {
    if (!visible || !handoff) return;
    const current = new URL(window.location.href);
    if (current.searchParams.get("enlace") !== handoff) return;
    const prepared = readAppleSearchInput(handoff);
    if (prepared?.kind === "url") showPrepared(prepared.url);
    else clearSlot();
    // Consuming the query string keeps the same slot key so the preview stays open.
    removeMusicHandoff(current);
  }, [clearSlot, handoff, showPrepared, visible]);

  useEffect(() => {
    if (!visible) return;
    const controller = new AbortController();
    async function load() {
      if (document.visibilityState !== "visible") return;
      const { data, error } = await getSupabase().rpc("music_submission_status").abortSignal(controller.signal);
      if (!controller.signal.aborted && !error && data) {
        const status = data as MusicSubmissionStatus;
        setQueue({ status, skew: Date.parse(status.now) - Date.now() });
      }
    }
    void load().catch(() => undefined);
    const timer = setInterval(() => { void load().catch(() => undefined); }, 8000);
    const onVisible = () => { void load().catch(() => undefined); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [visible, queueRevision]);

  const hasActiveJobs = jobs.some((job) => job.status === "pending" || job.status === "running");
  const shouldPollJobs = visible || hasActiveJobs;

  // Compare consecutive reads so reopening the page does not replay old notices.
  // Pause polling when hidden and idle, or whenever the browser tab is in the background.
  useEffect(() => {
    if (!shouldPollJobs) return;
    let active = true;
    let loading = false;
    async function load() {
      if (loading || document.visibilityState !== "visible") return;
      loading = true;
      try {
        const { data, error } = await getSupabase().from("music_jobs")
          .select(MUSIC_COLUMNS).order("created_at", { ascending: false }).limit(10);
        if (error) throw error;
        if (!active) return;
        const rows = (data ?? []) as MusicJob[];
        const finished = rows.find((job) => {
          const before = previous.current.get(job.id);
          return (before === "pending" || before === "running") && (job.status === "done" || job.status === "failed");
        });
        previous.current = new Map(rows.map((job) => [job.id, job.status]));
        if (finished) setNotice(finished.status === "done" ? t.music.jobFinishedDone : t.music.jobFinishedFailed);
        setJobs(rows);
        setLoadError(false);
      } catch { if (active) setLoadError(true); }
      finally { loading = false; }
    }
    void load();
    const timer = setInterval(() => { void load(); }, 5000);
    const onVisible = () => { void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [shouldPollJobs, t.music.jobFinishedDone, t.music.jobFinishedFailed]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    cancelSearch();
    const parsed = readAppleSearchInput(input);
    if (!parsed) {
      setError("");
      setCatalog({ status: "error", message: t.music.catalogInvalid });
      return;
    }
    if (parsed.kind === "text") {
      await searchCatalog(input);
      return;
    }
    if (submitWait > 0 || queueFull) return;
    if (await submitJobs([parsed.url])) {
      clearSlot();
      removeMusicHandoff();
      setQuery("");
      setFlacConfirmed(false);
      focusComposer();
    }
  }

  function focusComposer() {
    requestAnimationFrame(() => document.getElementById("music-url")?.focus({ preventScroll: true }));
  }

  function dismissTransient() {
    if (preparedUrl) removeMusicHandoff();
    clearSlot();
    focusComposer();
  }

  function editInput(value: string) {
    const parsed = readAppleSearchInput(value);
    if (parsed?.kind === "url") {
      showPrepared(parsed.url);
      return;
    }
    if (preparedUrl || searchRequest.current) clearSlot();
    setError("");
    setQuery(value);
    setFlacConfirmed(false);
  }

  function prepareOrder(value: string) {
    editInput(value);
    focusComposer();
  }

  function setCatalog(search: MusicCatalogSearch) {
    showSlot({ kind: "search", search });
  }

  async function searchCatalog(query: string) {
    const controller = new AbortController();
    searchRequest.current = controller;
    setCatalog({ status: "loading" });
    setError("");
    setNotice("");
    try {
      const { data } = await getSupabase().auth.getSession();
      if (controller.signal.aborted) return;
      if (!data.session) {
        setCatalog({ status: "error", message: t.common.reLogin });
        return;
      }
      const response = await fetch("/api/music/search", {
        method: "POST",
        headers: { Authorization: `Bearer ${data.session.access_token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ query }),
        signal: controller.signal,
      });
      const result = await response.json() as AppleCatalogResult | { status: string };
      if (controller.signal.aborted) return;
      if (response.ok && result.status === "ok" && "items" in result) {
        setCatalog({ status: "results", items: result.items.slice(0, 4) });
        return;
      }
      const messages: Record<string, string> = {
        empty: t.music.catalogEmpty,
        invalid_input: t.music.catalogInvalid,
        unauthenticated: t.common.reLogin,
        forbidden: t.music.catalogForbidden,
        quota_exceeded: t.music.catalogQuota,
        catalog_unavailable: t.music.catalogUnavailable,
      };
      setCatalog({
        status: result.status === "empty" ? "empty" : "error",
        message: messages[result.status] ?? t.music.catalogServiceError,
      });
    } catch {
      if (!controller.signal.aborted) setCatalog({ status: "error", message: t.music.catalogServiceError });
    } finally {
      if (searchRequest.current === controller) {
        searchRequest.current = null;
      }
    }
  }

  async function submitJobs(urls: string[]) {
    if (submitting.current || !ready) return false;
    const unique = urls.filter((value, index) => urls.findIndex((other) => musicFavoriteUrl(other) === musicFavoriteUrl(value)) === index);
    if (!unique.length || unique.length > 5 || unique.some((value) => !isMusicLink(value))) {
      setError(t.music.invalidLinksError);
      return false;
    }
    submitting.current = true;
    setSending(true);
    setError("");
    setNotice("");
    try {
      const { data, error } = await getSupabase().from("music_jobs")
        .insert(unique.map((url) => ({ url, formats, authorized: true, ...(wantsFlac ? { flac_confirmed: flacConfirmed } : {}) })))
        .select(MUSIC_COLUMNS);
      if (error) {
        if (error.code === "PT429" && Number.isFinite(Date.parse(error.details))) {
          setQueue((current) => current ? {
            ...current, status: { ...current.status, ready: current.status.ready.map((date, index) =>
              index === unique.length - 1 ? error.details : date) },
          } : current);
        }
        throw new Error(queueError(error, t.music.submitOrderError));
      }
      const added = data as MusicJob[];
      for (const job of added) previous.current.set(job.id, job.status);
      setJobs((current) => [...added, ...current.filter((row) => !added.some(({ id }) => id === row.id))].slice(0, 10));
      setNotice(added.length === 1 ? t.music.singleQueued : fmt(t.music.batchQueued, { count: added.length }));
      return true;
    } catch (error) {
      setError(error instanceof Error ? error.message : t.music.submitFailed);
      return false;
    } finally {
      submitting.current = false;
      setSending(false);
      refreshQueue((value) => value + 1);
    }
  }

  const formatSummary = formats.map((fmtItem) => FORMATS[fmtItem]).join(" → ");

  const noticeBar = notice && <div className="notice notice-action" role="status">
    <span>{notice}</span>
    <Link className="text-link" href="/actividad">{t.common.viewActivity}</Link>
    <button className="icon-button" type="button" title={t.music.closeNotice} aria-label={t.music.closeNotice} onClick={() => setNotice("")}>
      <X size={16} />
    </button>
  </div>;

  const dock = <WorkspaceComposer onSubmit={submit} label={t.music.catalogInput} action={preparedUrl ? t.music.sendToQueue : t.music.catalogSearch}
    inlineEnd={<WorkspacePopover label={t.music.formatsButton} enabled={visible}
      trigger={<><SlidersHorizontal size={16} aria-hidden /><span>{formats.length}</span></>}>
      <fieldset aria-describedby="music-lossless-choice">
        <legend className="sr-only">{t.music.outputFormatsLegend}</legend>
        {(Object.keys(REQUEST_FORMATS) as RequestFormat[]).map((format) => <label key={format} className="format-option">
          <input type="checkbox" checked={formats.includes(format)} disabled={conflictsWithLossless(formats, format)}
            onChange={(event) => {
              setFormats(event.target.checked ? [...formats, format] : formats.filter((selected) => selected !== format));
              if (format === "flac") setFlacConfirmed(false);
            }} />
          <span>{REQUEST_FORMATS[format]}</span><small>{t.music.formatDetails[format]}</small>
        </label>)}
      </fieldset>
      <p className="muted dock-hint" id="music-lossless-choice">{t.music.losslessChoiceHint}</p>
      <p className="muted dock-hint">{t.music.authNotice}</p>
    </WorkspacePopover>}
    icon={preparedUrl ? undefined : Search} descriptionId={preparedUrl ? "music-authorization" : undefined}
    disabled={sending || !input || Boolean(preparedUrl && (!ready || submitWait > 0 || queueFull))} field={{
      id: "music-url", type: "text", maxLength: 2048, placeholder: t.music.catalogInput,
      required: true, value: url, onChange: (event) => editInput(event.target.value),
      "aria-describedby": preparedUrl ? "music-format-summary" : undefined,
  }}>
    {noticeBar}
    {loadError && <p className="error" role="alert">{t.music.lastJobError}</p>}
    {error && <p className="error" role="alert">{error}</p>}
    {wantsFlac && <FlacConfirmation checked={flacConfirmed} onChange={setFlacConfirmed} required={Boolean(preparedUrl)} />}
    {preparedUrl && submitWait > 0 && <p className="muted dock-hint">{fmt(t.music.nextOrderIn, { time: formatCountdown(submitWait) })}</p>}
    {preparedUrl && submitWait === 0 && queueFull && <p className="muted dock-hint">{t.music.queueBusyHint}</p>}
    {preparedUrl && <div className="dock-order-summary muted dock-hint">
      <span id="music-format-summary" role="status">{sending ? t.music.sending : formatSummary || t.music.chooseFormat}</span>
      <span id="music-authorization" className="sr-only">{t.music.authNotice}</span>
    </div>}
  </WorkspaceComposer>;

  return <>
    {!visible && noticeBar}
    <WorkspaceFlow id="music-title" title={t.music.title} visible={visible}>
      {visible && <MusicDashboard jobs={jobs} composer={dock} queue={{
        status: queue?.status ?? null, skew: queue?.skew ?? 0, formats: formatSummary, ready, sending,
        queued: jobs.filter((job) => (job.status === "pending" || job.status === "running") &&
          job.formats.length === formats.length && formats.every((format) => job.formats.includes(format)))
          .flatMap((job) => musicFavoriteUrl(job.url) ?? []),
        send: (urls) => { void submitJobs(urls); },
      }} onPrepare={prepareOrder}
        transient={slot?.kind === "search" ? <MusicCatalogResults search={slot.search} onSelect={prepareOrder} onDismiss={dismissTransient} />
          : slot?.kind === "prepared" ? <MusicPreparedOrder url={slot.url} formats={formats} onDismiss={dismissTransient} /> : null}
        intro={<WorkspaceWelcome symbol="muse" title={BRAND.musicWelcome} description={t.music.welcomeDescription} />} />}
    </WorkspaceFlow>
  </>;
}
