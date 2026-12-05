"use client";

import Link from "next/link";
import { Check, ExternalLink, Eye, RefreshCw, Search, ThumbsDown, ThumbsUp, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { can, LIBRARY_APPS, type Access } from "@/lib/access";
import { fmt } from "@/lib/i18n";
import { isActive, JOB_COLUMNS, type CreateJob } from "@/lib/jobs";
import { formatBytes, readDeletePreview, readLibraryPage, type LibraryItem } from "@/lib/library";
import { getSupabase, type Job } from "@/lib/supabase";
import {
  buildJellyfinDetailsUrl,
  filterAndSortLibraryItems,
  matchArrLibraryItem,
  type CinemaCatalogItem,
  type LibraryFeedbackState,
  type LibrarySortMode,
} from "@/lib/workspace-library";
import { SETTINGS_TABS } from "@/lib/workspace-navigation";
import { useI18n } from "./i18n-provider";
import MediaPoster from "./media-poster";
import WorkspaceLibrary from "./workspace-library";
import { WorkspaceComposer } from "./workspace-ui";

type MediaTab = "movie" | "tv";

function itemKey(item: { media_type: "movie" | "tv"; tmdb_id: number }): string {
  return `${item.media_type}:${item.tmdb_id}`;
}

// Poll an active review or deletion job until its worker publishes a terminal result.
function useWatchedJob(seed: Job | null, userId: string) {
  const { t } = useI18n();
  const [job, setJob] = useState(seed);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setJob(seed); setError(null); }, [seed]);
  useEffect(() => {
    if (!job || !isActive(job)) return;
    let active = true;
    let reading = false;
    const id = job.id;
    async function poll() {
      if (reading || document.visibilityState !== "visible") return;
      reading = true;
      try {
        const { data, error } = await getSupabase().from("jobs").select(JOB_COLUMNS)
          .eq("user_id", userId).eq("id", id).maybeSingle();
        if (error || !data) throw new Error();
        if (active) { setJob(data as Job); setError(null); }
      } catch { if (active) setError(t.library.statusUpdateError); }
      finally { reading = false; }
    }
    const timer = setInterval(() => { void poll(); }, 3000);
    const onVisible = () => { if (document.visibilityState === "visible") void poll(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", onVisible); };
  }, [job?.id, job?.status, t.library.statusUpdateError, userId]);
  return { job, error };
}

// The preview is a signed snapshot. A fresh review is needed after it expires.
function DeleteReview({ seed, userId, busy, createJob, onClose }: {
  seed: Job;
  userId: string;
  busy: boolean;
  createJob: CreateJob;
  onClose: (deletedAll: boolean) => void;
}) {
  const { t } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const sending = useRef(false);
  const { job: review, error: reviewError } = useWatchedJob(seed, userId);
  const [deleteSeed, setDeleteSeed] = useState<Job | null>(null);
  const { job: deletion, error: deletionError } = useWatchedJob(deleteSeed, userId);
  const [typed, setTyped] = useState("");
  const [attempted, setAttempted] = useState(false);
  const [deleteTorrents, setDeleteTorrents] = useState(true);
  const [clockPerf, setClockPerf] = useState(0);
  const [anchor, setAnchor] = useState<{ id: string; at: number; ttlMs: number } | null>(null);
  const preview = review?.status === "done" ? readDeletePreview(review.result) : null;
  const matchedTorrents = preview?.matched_torrents ?? [];
  const safeTorrents = matchedTorrents.filter((entry) => entry.safe_to_delete);
  const sharedTorrents = matchedTorrents.filter((entry) => entry.shared_pack);
  const canUnifiedDelete = Boolean(preview?.can_delete_torrents && preview.confirmation_with_torrents && safeTorrents.length > 0);
  const effectiveUnified = canUnifiedDelete && deleteTorrents;

  useEffect(() => {
    if (!review || !preview || anchor?.id === review.id) return;
    const finishedMs = review.finished_at ? Date.parse(review.finished_at) : Number.NaN;
    const referenceMs = Number.isFinite(finishedMs) ? finishedMs : Date.now();
    const ttlMs = Math.max(0, preview.expires * 1000 - referenceMs);
    const nowPerf = performance.now();
    setClockPerf(nowPerf);
    setAnchor({ id: review.id, at: nowPerf, ttlMs });
    setDeleteTorrents(Boolean(preview.can_delete_torrents && preview.confirmation_with_torrents));
  }, [review, preview, anchor?.id]);

  const expired = !!preview && !!anchor && anchor.id === review?.id && clockPerf - anchor.at >= anchor.ttlMs;
  const deleting = isActive(deletion);
  const deletedAll = Boolean(deletion?.status === "done" && preview?.scope === "all");

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    const tick = () => { if (document.visibilityState === "visible") setClockPerf(performance.now()); };
    const timer = setInterval(tick, 5000);
    document.addEventListener("visibilitychange", tick);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", tick); element?.close(); };
  }, []);

  async function confirm(event: FormEvent) {
    event.preventDefault();
    const nowExpired = !!anchor && anchor.id === review?.id && performance.now() - anchor.at >= anchor.ttlMs;
    if (sending.current || attempted || !review || !preview || expired || nowExpired || deleteSeed || typed !== preview.title) return;
    sending.current = true;
    setAttempted(true);
    try {
      const confirmationToken = effectiveUnified && preview.confirmation_with_torrents
        ? preview.confirmation_with_torrents
        : preview.confirmation;
      const job = await createJob("library_delete", {
        media_type: preview.media_type,
        preview_id: review.id,
        confirmation: confirmationToken,
        display_title: typed,
      });
      if (job) setDeleteSeed(job);
    } finally { sending.current = false; }
  }

  return <dialog ref={dialog} className="delete-dialog" aria-labelledby="delete-heading"
    onCancel={(event) => { event.preventDefault(); if (!deleting && !busy) onClose(deletedAll); }}>
    <h2 id="delete-heading">{t.library.reviewFilesTitle}</h2>
    {isActive(review ?? undefined) && <p role="status">{t.library.checkingServerFiles}</p>}
    {review?.status === "failed" && <p className="error" role="alert">{review.error || t.library.reviewFailed}</p>}
    {review?.status === "done" && !preview && <p className="error">{t.library.invalidReviewFormat}</p>}
    {reviewError && <p className="error" role="alert">{reviewError}</p>}
    {preview && <>
      <h3>{preview.title}</h3>
      <p>{preview.scope === "all"
        ? t.library.fullMediaScope
        : fmt(t.library.seasonsScope, { seasons: preview.seasons.map((number) => number === 0 ? t.library.specials : number).join(", ") })}</p>
      <p>{fmt(t.library.sizeSummary, { size: formatBytes(preview.size_bytes), count: preview.file_count, scope: t.library.scopeLibrary })}</p>
      {matchedTorrents.length > 0 && <section className="delete-torrents-box" aria-label={fmt(t.library.matchedTorrentsHeading, { count: matchedTorrents.length })}>
        <p className="delete-torrents-title">{fmt(t.library.matchedTorrentsHeading, { count: matchedTorrents.length })}</p>
        <ul className="delete-torrent-list">
          {matchedTorrents.map((torrent) => <li key={torrent.hash}>
            <div className="delete-torrent-meta">
              <strong>{torrent.name}</strong>
              <small className="muted">{formatBytes(torrent.size_bytes)} · {t.library.matchSourceLabels[torrent.match_source]}</small>
            </div>
            {torrent.shared_pack && <span className="delete-torrent-badge">{t.library.sharedPackBadge}</span>}
          </li>)}
        </ul>
        {sharedTorrents.length > 0 && <p className="muted">{t.library.sharedPackWarning}</p>}
        {canUnifiedDelete && !deleteSeed && <label className="delete-torrent-toggle">
          <input type="checkbox" checked={deleteTorrents} disabled={busy || expired}
            onChange={(event) => setDeleteTorrents(event.target.checked)} />
          <span>{t.library.deleteTorrentsToggle}</span>
        </label>}
        {!canUnifiedDelete && safeTorrents.length > 0 && !preview.can_delete_torrents && <p className="muted">{t.library.noQbitDeletePermission}</p>}
        {typeof preview.reclaimed_library_only_bytes === "number" && typeof preview.reclaimed_with_torrents_bytes === "number" && <p className="delete-reclaim-summary">
          {effectiveUnified
            ? fmt(t.library.reclaimedWithTorrents, { size: formatBytes(preview.reclaimed_with_torrents_bytes) })
            : fmt(t.library.reclaimedLibraryOnly, { size: formatBytes(preview.reclaimed_library_only_bytes) })}
        </p>}
      </section>}
      <p className="muted">{preview.notice}</p>
      {!canUnifiedDelete && <p className="muted">{t.library.unmonitoredHint}</p>}
      {!deleteSeed && <form onSubmit={confirm}>
        <label htmlFor="confirm-title">{t.library.confirmTitleLabel}</label>
        <input id="confirm-title" value={typed} onChange={(event) => setTyped(event.target.value)} autoComplete="off" spellCheck={false} disabled={busy || expired} />
        {expired && <p className="error">{t.library.reviewExpired}</p>}
        <p className="error">{t.library.irreversibleWarning}</p>
        <button className="danger" disabled={busy || attempted || expired || typed !== preview.title}>
          {effectiveUnified ? t.library.deleteUnifiedAction : t.library.deleteLibraryAction}
        </button>
        {attempted && !deleteSeed && !busy && <p className="error" role="alert">{t.library.deleteSubmitError}</p>}
      </form>}
    </>}
    {deleting && <p role="status">{t.library.deletingStatus}</p>}
    {deletion?.status === "done" && <div role="status">
      <p className={deletion.result?.complete ? "" : "error"}>{String(deletion.result?.message ?? t.library.serverResponded)}</p>
      <p>{fmt(t.library.diskBeforeAfter, { before: String(deletion.result?.free_before_gb ?? "—"), after: String(deletion.result?.free_after_gb ?? "—") })}</p>
      <p className="muted">{String(deletion.result?.notice ?? "")}</p>
    </div>}
    {deletion?.status === "failed" && <p className="error" role="alert">{deletion.error} {t.library.deleteFailedHint}</p>}
    {deletionError && <p className="error" role="alert">{deletionError}</p>}
    <button className="secondary dialog-close" disabled={deleting || busy} onClick={() => onClose(deletedAll)}>{t.common.close}</button>
  </dialog>;
}

function formatRuntime(minutes: number | null, label: string): string | null {
  if (!minutes || minutes <= 0) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0 && m > 0) return `${h}h ${m}m`;
  if (h > 0) return `${h}h`;
  return fmt(label, { minutes });
}

export default function LibraryPanel({ userId, busy, createJob, access }: {
  userId: string;
  busy: boolean;
  createJob: CreateJob;
  access: Access;
}) {
  const { t } = useI18n();
  const [tab, setTab] = useState<MediaTab>("movie");
  const [sort, setSort] = useState<LibrarySortMode>("recent");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [items, setItems] = useState<CinemaCatalogItem[]>([]);
  const [jellyfinWebUrl, setJellyfinWebUrl] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [migrationMissing, setMigrationMissing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [syncWait, setSyncWait] = useState<{ baseline: string | null; startedAt: number } | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [pendingKeys, setPendingKeys] = useState<Record<string, boolean>>({});
  const [loadingDetailKey, setLoadingDetailKey] = useState<string | null>(null);

  // On-demand delete bridge state (touches The Beast ONLY when user clicks Delete).
  const [arrCache, setArrCache] = useState<Partial<Record<MediaTab, LibraryItem[]>>>({});
  const [lookupSeed, setLookupSeed] = useState<{ job: Job; target: CinemaCatalogItem; filtered: boolean } | null>(null);
  const [seasonPicker, setSeasonPicker] = useState<{ arrItem: LibraryItem; catalogItem: CinemaCatalogItem; selected: number[] } | null>(null);
  const [reviewState, setReviewState] = useState<{ job: Job; catalogKey: string } | null>(null);
  const { job: lookupJob, error: lookupError } = useWatchedJob(lookupSeed?.job ?? null, userId);

  const hydratedPostersRef = useRef(false);
  const fetchedDetailsRef = useRef(new Set<string>());
  const lastSyncAtRef = useRef<string | null>(null);
  const lastLoadedPerfRef = useRef(0);

  const loadCatalog = useCallback(async (options?: { silent?: boolean; hydrateMissing?: boolean }): Promise<string | null> => {
    if (!options?.silent) setLoading(true);
    setLoadError(null);
    setMigrationMissing(false);
    try {
      const { data, error } = await getSupabase().rpc("cinema_library_catalog");
      if (error?.code === "PGRST202") {
        setMigrationMissing(true);
        setItems([]);
        return null;
      }
      if (error || !data || typeof data !== "object") throw new Error(t.library.queryError);
      const payload = data as { items?: unknown; jellyfin_web_url?: string | null; last_sync_at?: string | null };
      const rows = Array.isArray(payload.items) ? (payload.items as CinemaCatalogItem[]) : [];
      const nextSyncAt = typeof payload.last_sync_at === "string" && payload.last_sync_at ? payload.last_sync_at : null;
      lastSyncAtRef.current = nextSyncAt;
      lastLoadedPerfRef.current = performance.now();
      setItems(rows);
      if (typeof payload.jellyfin_web_url === "string" && payload.jellyfin_web_url) {
        setJellyfinWebUrl(payload.jellyfin_web_url);
      }

      // Fetch server-only JELLYFIN_WEB_URL fallback + hydrate missing grid posters (max 12 per load).
      if (!hydratedPostersRef.current || options?.hydrateMissing) {
        hydratedPostersRef.current = true;
        const missing = rows.filter((entry) => !entry.poster_path).slice(0, 12);
        const { data: sessionData } = await getSupabase().auth.getSession();
        const token = sessionData.session?.access_token;
        if (token && (missing.length > 0 || !payload.jellyfin_web_url)) {
          const response = await fetch("/api/cinema/library-metadata", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${token}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              items: missing.map((entry) => ({ media_type: entry.media_type, tmdb_id: entry.tmdb_id })),
            }),
          });
          if (response.ok) {
            const meta = await response.json() as {
              jellyfin_web_url?: string | null;
              items?: Partial<CinemaCatalogItem>[];
            };
            if (!payload.jellyfin_web_url && typeof meta.jellyfin_web_url === "string" && meta.jellyfin_web_url) {
              setJellyfinWebUrl(meta.jellyfin_web_url);
            }
            if (Array.isArray(meta.items) && meta.items.length) {
              const byKey = new Map(
                meta.items
                  .filter((entry): entry is Partial<CinemaCatalogItem> & { media_type: "movie" | "tv"; tmdb_id: number } =>
                    (entry.media_type === "movie" || entry.media_type === "tv") && typeof entry.tmdb_id === "number")
                  .map((entry) => [itemKey(entry), entry]),
              );
              setItems((current) => current.map((row) => {
                const enriched = byKey.get(itemKey(row));
                if (!enriched) return row;
                return {
                  ...row,
                  poster_path: enriched.poster_path ?? row.poster_path,
                  overview: enriched.overview ?? row.overview,
                  runtime_minutes: enriched.runtime_minutes ?? row.runtime_minutes,
                  seasons_count: enriched.seasons_count ?? row.seasons_count,
                  genres: enriched.genres?.length ? enriched.genres : row.genres,
                  creator: enriched.creator ?? row.creator,
                  rating: enriched.rating ?? row.rating,
                };
              }));
            }
          }
        }
      }
      return nextSyncAt;
    } catch (reason) {
      setLoadError(reason instanceof Error ? reason.message : t.library.queryError);
      return null;
    } finally {
      if (!options?.silent) setLoading(false);
    }
  }, [t.library.queryError]);

  useEffect(() => { void loadCatalog(); }, [loadCatalog]);

  // Refresh catalog silently when returning from another tab (e.g. Jellyfin) after >= 15s.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== "visible" || syncWait) return;
      if (performance.now() - lastLoadedPerfRef.current < 15000) return;
      void loadCatalog({ silent: true, hydrateMissing: true });
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [loadCatalog, syncWait]);

  // Actively watch for The Beast to finish a manual Jellyfin sync (bounded 75s, paused when hidden).
  useEffect(() => {
    if (!syncWait) return;
    let active = true;
    let checking = false;
    async function checkProgress() {
      if (!active || checking || document.visibilityState !== "visible") return;
      checking = true;
      try {
        const nextSyncAt = await loadCatalog({ silent: true, hydrateMissing: true });
        if (!active) return;
        if (nextSyncAt && nextSyncAt !== syncWait!.baseline) {
          setSyncWait(null);
          setSyncing(false);
          setSyncNotice(t.library.syncDoneNotice);
          return;
        }
        if (performance.now() - syncWait!.startedAt >= 75000) {
          setSyncWait(null);
          setSyncing(false);
          setSyncNotice(t.library.syncQueuedNotice);
        }
      } finally {
        checking = false;
      }
    }
    const timer = setInterval(() => { void checkProgress(); }, 3000);
    const onVisible = () => { if (document.visibilityState === "visible") void checkProgress(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [loadCatalog, syncWait, t.library.syncDoneNotice, t.library.syncQueuedNotice]);

  async function handleSyncLibrary() {
    if (syncing || loading) return;
    setSyncing(true);
    setActionError(null);
    setSyncNotice(null);
    setArrCache({});
    const baseline = lastSyncAtRef.current;
    try {
      const { error: rpcError } = await getSupabase().rpc("cinema_request_jellyfin_sync");
      if (!rpcError) {
        setSyncNotice(t.library.syncWaitingNotice);
        setSyncWait({ baseline, startedAt: performance.now() });
        return;
      }
      await loadCatalog({ silent: true, hydrateMissing: true });
      if (rpcError.code === "PT429") {
        setSyncNotice(t.library.syncRecentNotice);
      } else if (rpcError.code === "42501" || rpcError.code === "PGRST202") {
        setSyncNotice(t.library.syncReloadedNotice);
      } else {
        setActionError(t.cinema.settings.jellyfinUpdateError);
      }
      setSyncing(false);
    } catch {
      setActionError(t.cinema.settings.jellyfinUpdateError);
      setSyncing(false);
    }
  }

  // Lazily enrich extended metadata (overview, runtime/seasons, genres) when expanding an uncached item.
  const selectedItem = useMemo(
    () => (selectedKey ? items.find((entry) => itemKey(entry) === selectedKey) ?? null : null),
    [items, selectedKey],
  );

  useEffect(() => {
    if (!selectedItem) return;
    const key = itemKey(selectedItem);
    const hasExtended = Boolean(selectedItem.overview && (selectedItem.runtime_minutes || selectedItem.seasons_count));
    if (hasExtended || fetchedDetailsRef.current.has(key)) return;
    fetchedDetailsRef.current.add(key);
    let active = true;
    setLoadingDetailKey(key);
    async function enrich() {
      try {
        const { data: sessionData } = await getSupabase().auth.getSession();
        const token = sessionData.session?.access_token;
        if (!token || !active) return;
        const params = new URLSearchParams({
          media_type: selectedItem!.media_type,
          tmdb_id: String(selectedItem!.tmdb_id),
        });
        const response = await fetch(`/api/cinema/library-metadata?${params}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!response.ok || !active) return;
        const body = await response.json() as { item?: Partial<CinemaCatalogItem> | null };
        const enriched = body.item;
        if (!enriched || !active) return;
        setItems((current) => current.map((row) => itemKey(row) !== key ? row : {
          ...row,
          poster_path: enriched.poster_path ?? row.poster_path,
          overview: enriched.overview ?? row.overview,
          runtime_minutes: enriched.runtime_minutes ?? row.runtime_minutes,
          seasons_count: enriched.seasons_count ?? row.seasons_count,
          genres: enriched.genres?.length ? enriched.genres : row.genres,
          creator: enriched.creator ?? row.creator,
          rating: enriched.rating ?? row.rating,
        }));
      } finally {
        if (active) setLoadingDetailKey((current) => current === key ? null : current);
      }
    }
    void enrich();
    return () => { active = false; };
  }, [selectedItem]);

  // Resolve on-demand library_list lookup when user clicks Delete.
  const openDeleteForArrItem = useCallback(async (arrItem: LibraryItem, catalogItem: CinemaCatalogItem, seasons?: number[]) => {
    setActionError(null);
    const next = await createJob("library_preview", {
      media_type: arrItem.media_type,
      id: arrItem.id,
      scope: seasons ? "seasons" : "all",
      ...(seasons ? { seasons } : {}),
    });
    if (next) {
      setSeasonPicker(null);
      setReviewState({ job: next, catalogKey: itemKey(catalogItem) });
    }
  }, [createJob]);

  useEffect(() => {
    if (!lookupSeed || !lookupJob || isActive(lookupJob)) return;
    if (lookupJob.status === "failed") {
      setActionError(lookupJob.error || t.library.queryError);
      setLookupSeed(null);
      return;
    }
    if (lookupJob.status === "done") {
      const page = readLibraryPage(lookupJob.result);
      const target = lookupSeed.target;
      const wasFiltered = lookupSeed.filtered;
      setLookupSeed(null);
      if (!page) {
        setActionError(t.library.incompatibleResponse);
        return;
      }
      if (!wasFiltered && page.pages === 1) {
        setArrCache((prev) => ({ ...prev, [target.media_type]: page.items }));
      }
      const matched = matchArrLibraryItem(target, page.items);
      if (!matched) {
        // If library exceeds 1 page (>20 items), fall back to querying by Jellyfin original title.
        if (!wasFiltered && page.pages > 1) {
          const fallbackQuery = (target.source_title || target.title).slice(0, 100);
          void createJob("library_list", {
            media_type: target.media_type,
            page: 1,
            query: fallbackQuery,
          }).then((retryJob) => {
            if (retryJob) setLookupSeed({ job: retryJob, target, filtered: true });
          });
          return;
        }
        setActionError(t.library.deleteLookupNotFound);
        return;
      }
      if (target.media_type === "tv" && matched.seasons.length > 0) {
        setSeasonPicker({ arrItem: matched, catalogItem: target, selected: [] });
      } else {
        void openDeleteForArrItem(matched, target);
      }
    }
  }, [createJob, lookupJob, lookupSeed, openDeleteForArrItem, t.library.deleteLookupNotFound, t.library.incompatibleResponse, t.library.queryError]);

  async function startDelete(item: CinemaCatalogItem) {
    if (busy || lookupSeed) return;
    setActionError(null);
    setSeasonPicker(null);
    const cached = arrCache[item.media_type];
    if (cached) {
      const matched = matchArrLibraryItem(item, cached);
      if (matched) {
        if (item.media_type === "tv" && matched.seasons.length > 0) {
          setSeasonPicker({ arrItem: matched, catalogItem: item, selected: [] });
        } else {
          await openDeleteForArrItem(matched, item);
        }
        return;
      }
      setActionError(t.library.deleteLookupNotFound);
      return;
    }
    // Query full Radarr/Sonarr list without localized TMDB title filtering (e.g. "Tu nombre" vs "Your Name.").
    const job = await createJob("library_list", {
      media_type: item.media_type,
      page: 1,
      query: "",
    });
    if (job) setLookupSeed({ job, target: item, filtered: false });
  }

  async function sendFeedback(item: CinemaCatalogItem, action: "more" | "hide" | "seen" | "unseen" | "clear") {
    const key = itemKey(item);
    if (pendingKeys[key]) return;
    setActionError(null);
    const previous = item;
    const optimistic: CinemaCatalogItem = {
      ...item,
      ...(action === "more" ? { feedback: "more" as LibraryFeedbackState } : {}),
      ...(action === "hide" ? { feedback: "hide" as LibraryFeedbackState } : {}),
      ...(action === "clear" ? { feedback: null } : {}),
      ...(action === "seen" ? { is_watched: true } : {}),
      ...(action === "unseen" ? { is_watched: false } : {}),
    };
    setPendingKeys((prev) => ({ ...prev, [key]: true }));
    setItems((current) => current.map((row) => itemKey(row) === key ? optimistic : row));

    try {
      const { error } = await getSupabase().rpc("cinema_record_feedback", {
        p_media_type: item.media_type,
        p_tmdb_id: item.tmdb_id,
        p_decision: action,
      });
      if (error) throw error;
    } catch {
      setItems((current) => current.map((row) => itemKey(row) === key ? previous : row));
      setActionError(t.cinema.feedbackError);
    } finally {
      setPendingKeys((prev) => {
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }
  }

  const tabItems = useMemo(
    () => items.filter((entry) => entry.media_type === tab),
    [items, tab],
  );
  const visibleItems = useMemo(
    () => filterAndSortLibraryItems(tabItems, { query, sort }),
    [tabItems, query, sort],
  );

  // Clear selection if switching tabs or filtering hides the expanded item.
  useEffect(() => {
    if (selectedKey && !visibleItems.some((entry) => itemKey(entry) === selectedKey)) {
      setSelectedKey(null);
      setSeasonPicker(null);
    }
  }, [selectedKey, visibleItems]);

  const totalCount = tabItems.length;
  const unwatchedCount = tabItems.filter((entry) => !entry.is_watched).length;
  const unitWord = tab === "movie"
    ? (totalCount === 1 ? t.cinema.movieSingular : t.cinema.moviePlural)
    : (totalCount === 1 ? t.cinema.seriesSingular : t.cinema.seriesPlural);
  const telemetry = loading
    ? undefined
    : fmt(t.library.telemetryCounts, { total: totalCount, unit: unitWord, unwatched: unwatchedCount });

  const tabs = [
    { id: "movie" as const, label: t.library.kinds.movie },
    { id: "tv" as const, label: t.library.kinds.tv },
  ];
  const sorts = [
    { id: "recent" as const, label: t.library.sortRecent },
    { id: "alpha" as const, label: t.library.sortAlpha },
    { id: "unwatched" as const, label: t.library.sortUnwatched },
  ];

  const composer = <WorkspaceComposer
    onSubmit={(event) => { event.preventDefault(); }}
    label={t.library.filterLabel}
    icon={Search}
    action={t.library.queryAction}
    field={{
      id: "library-query",
      type: "search",
      placeholder: t.library.filterByTitle,
      maxLength: 100,
      value: query,
      onChange: (event) => setQuery(event.target.value),
    }}
  />;

  const canDeleteTab = can(access, LIBRARY_APPS[tab], "delete");

  return <>
    <WorkspaceLibrary
      id="library-title"
      title={t.library.title}
      mode="grid"
      tabs={tabs}
      activeTab={tab}
      onTabChange={(next) => { setTab(next); setSelectedKey(null); setSeasonPicker(null); setActionError(null); }}
      tabsLabel={t.library.libraryTypeLabel}
      sorts={sorts}
      activeSort={sort}
      onSortChange={setSort}
      sortsLabel={t.library.sortLabel}
      headerActions={
        <button
          type="button"
          className="icon-button outline workspace-library-sync-btn"
          aria-label={t.library.syncAction}
          title={t.library.syncAction}
          disabled={syncing || loading}
          onClick={() => { void handleSyncLibrary(); }}
        >
          <RefreshCw size={14} className={syncing ? "spinning" : undefined} aria-hidden />
        </button>
      }
      telemetry={telemetry}
      items={visibleItems}
      getKey={itemKey}
      selectedKey={selectedKey}
      onSelect={(next) => { setSelectedKey(next); setSeasonPicker(null); setActionError(null); }}
      closeLabel={t.common.close}
      detailTitle={(item) => item.title}
      composer={composer}
      loading={loading}
      loadingState={<p role="status" className="empty">{t.library.loadingCatalog}</p>}
      headerNotice={<>
        {loadError && <p className="error" role="alert">{loadError}</p>}
        {actionError && <p className="error" role="alert">{actionError}</p>}
        {lookupError && <p className="error" role="alert">{lookupError}</p>}
        {syncNotice && <p className="muted" role="status">{syncNotice}</p>}
        {lookupSeed && <p className="muted" role="status">{t.library.checkingServerFiles}</p>}
      </>}
      emptyState={migrationMissing ? (
        <p className="muted workspace-library-empty">{t.library.migrationPending}</p>
      ) : tabItems.length === 0 ? (
        <div className="workspace-library-empty">
          <p className="muted">{t.library.emptyCatalog}</p>
          <Link className="text-link" href={SETTINGS_TABS.cinema.path}>{t.library.configureJellyfinLink}</Link>
        </div>
      ) : (
        <p className="empty workspace-library-empty">{t.library.noMatches}</p>
      )}
      renderTile={(item, { selected, onToggle, buttonRef }) => (
        <button
          ref={buttonRef}
          type="button"
          className="workspace-library-tile"
          data-selected={selected || undefined}
          aria-expanded={selected}
          onClick={onToggle}
        >
          <div className="workspace-library-poster">
            <MediaPoster path={item.poster_path} />
            {item.is_watched && <span className="workspace-library-watched-dot" aria-label={t.library.watchedBadge} title={t.library.watchedBadge}>
              <Check size={11} aria-hidden />
            </span>}
          </div>
          <span className="workspace-library-tile-title">{item.title}</span>
          <span className="workspace-library-tile-meta">
            {item.year ?? "—"}
            {item.is_watched ? ` · ${t.library.watchedBadge}` : ` · ${t.library.unwatchedBadge}`}
          </span>
        </button>
      )}
      renderDetail={(item) => {
        const key = itemKey(item);
        const deepLink = buildJellyfinDetailsUrl(jellyfinWebUrl, item.jellyfin_item_id);
        const isSaving = Boolean(pendingKeys[key]);
        const isEnriching = loadingDetailKey === key;
        const runtimeStr = item.media_type === "movie"
          ? formatRuntime(item.runtime_minutes, t.library.runtimeMinutes)
          : item.seasons_count
            ? fmt(item.seasons_count === 1 ? t.library.seasonCountSingular : t.library.seasonCountPlural, { count: item.seasons_count })
            : null;
        const metaParts = [
          item.year,
          runtimeStr,
          item.rating ? `${item.rating.toFixed(1)}/10` : null,
          ...item.genres.slice(0, 3),
        ].filter(Boolean);
        const showSeasonPicker = Boolean(seasonPicker && itemKey(seasonPicker.catalogItem) === key);

        return <div className="cinema-library-detail">
          <div className="cinema-library-detail-poster">
            <MediaPoster path={item.poster_path} />
          </div>
          <div className="cinema-library-detail-body">
            <div className="cinema-library-detail-heading">
              <h3>{item.title}</h3>
              <span className={`cinema-library-status-pill${item.is_watched ? " is-watched" : ""}`}>
                {item.is_watched ? t.library.watchedBadge : t.library.unwatchedBadge}
              </span>
            </div>
            {metaParts.length > 0 && <p className="cinema-library-detail-meta">{metaParts.join(" · ")}</p>}
            {item.overview
              ? <p className="cinema-library-detail-overview">{item.overview}</p>
              : isEnriching
                ? <p className="muted">{t.common.loading}</p>
                : <p className="muted">{t.cinema.noOverview}</p>}

            <div className="cinema-library-actions">
              <div className="cinema-library-action-group">
                {deepLink ? (
                  <a className="cinema-library-primary-action" href={deepLink} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={15} aria-hidden />
                    {t.library.watchInJellyfin}
                  </a>
                ) : (
                  <span className="cinema-library-unconfigured-wrap">
                    <button type="button" className="cinema-library-primary-action" disabled>
                      <ExternalLink size={15} aria-hidden />
                      {t.library.watchInJellyfin}
                    </button>
                    <Link className="text-link" href={SETTINGS_TABS.cinema.path}>{t.library.configureJellyfinUrlHint}</Link>
                  </span>
                )}
              </div>

              <div className="cinema-library-action-group cinema-library-feedback-group" role="group" aria-label={t.library.feedbackGroupLabel}>
                <button
                  type="button"
                  className="icon-button outline cinema-library-action-btn"
                  aria-label={fmt(t.cinema.moreLikeTitle, { title: item.title })}
                  title={t.cinema.moreLikeThis}
                  aria-pressed={item.feedback === "more"}
                  disabled={isSaving}
                  onClick={() => { void sendFeedback(item, item.feedback === "more" ? "clear" : "more"); }}
                >
                  <ThumbsUp size={15} aria-hidden />
                </button>
                <button
                  type="button"
                  className="icon-button outline cinema-library-action-btn"
                  aria-label={fmt(t.cinema.hideTitle, { title: item.title })}
                  title={t.cinema.hide}
                  aria-pressed={item.feedback === "hide"}
                  disabled={isSaving}
                  onClick={() => { void sendFeedback(item, item.feedback === "hide" ? "clear" : "hide"); }}
                >
                  <ThumbsDown size={15} aria-hidden />
                </button>
                <button
                  type="button"
                  className="secondary compact cinema-library-watched-btn"
                  aria-pressed={item.is_watched}
                  disabled={isSaving}
                  onClick={() => { void sendFeedback(item, item.is_watched ? "unseen" : "seen"); }}
                >
                  <Eye size={14} aria-hidden />
                  {item.is_watched ? t.library.watchedBadge : t.cinema.alreadySeen}
                </button>
              </div>

              {canDeleteTab && (
                <div className="cinema-library-action-group cinema-library-danger-group">
                  <button
                    type="button"
                    className="cinema-library-delete-btn"
                    disabled={busy || Boolean(lookupSeed)}
                    onClick={() => { void startDelete(item); }}
                  >
                    <Trash2 size={14} aria-hidden />
                    {t.library.deleteAction}
                  </button>
                </div>
              )}
            </div>

            {showSeasonPicker && seasonPicker && (
              <fieldset className="season-options cinema-library-season-picker">
                <legend>{t.library.seasonsToDelete}</legend>
                <div className="cinema-library-season-list">
                  {seasonPicker.arrItem.seasons.map((season) => (
                    <label key={season.number}>
                      <input
                        type="checkbox"
                        checked={seasonPicker.selected.includes(season.number)}
                        disabled={busy}
                        onChange={(event) => {
                          setSeasonPicker((prev) => prev ? {
                            ...prev,
                            selected: event.target.checked
                              ? [...prev.selected, season.number]
                              : prev.selected.filter((n) => n !== season.number),
                          } : null);
                        }}
                      />
                      <span>
                        {season.number === 0 ? t.library.specials : fmt(t.library.seasonNumber, { number: season.number })}
                        {season.size_bytes > 0 ? ` · ${formatBytes(season.size_bytes)}` : ""}
                      </span>
                    </label>
                  ))}
                </div>
                <div className="cinema-library-season-actions">
                  <button
                    type="button"
                    className="secondary compact"
                    disabled={busy || !seasonPicker.selected.length}
                    onClick={() => { void openDeleteForArrItem(seasonPicker.arrItem, seasonPicker.catalogItem, seasonPicker.selected); }}
                  >
                    {t.library.reviewSelectedSeasons}
                  </button>
                  <button
                    type="button"
                    className="secondary compact"
                    disabled={busy}
                    onClick={() => { void openDeleteForArrItem(seasonPicker.arrItem, seasonPicker.catalogItem); }}
                  >
                    {t.library.reviewFullSeries}
                  </button>
                </div>
              </fieldset>
            )}
          </div>
        </div>;
      }}
    />

    {reviewState && (
      <DeleteReview
        key={reviewState.job.id}
        seed={reviewState.job}
        userId={userId}
        busy={busy}
        createJob={createJob}
        onClose={(deletedAll) => {
          const removedKey = reviewState.catalogKey;
          setReviewState(null);
          if (deletedAll) {
            setItems((current) => current.filter((entry) => itemKey(entry) !== removedKey));
            setSelectedKey((current) => current === removedKey ? null : current);
            setArrCache({});
          }
        }}
      />
    )}
  </>;
}
