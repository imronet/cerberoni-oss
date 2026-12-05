"use client";

import { RefreshCw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from "react";
import { parseLetterboxdCsv } from "@/lib/cinema-profile";
import { fmt } from "@/lib/i18n";
import { parseLetterboxdUserList, parseLetterboxdUsername } from "@/lib/letterboxd-rss";
import { getSupabase } from "@/lib/supabase";
import { validateJellyfinWebBaseUrl } from "@/lib/workspace-library";
import FilePickerButton from "./file-picker-button";
import { useI18n } from "./i18n-provider";

type LetterboxdFeed = {
  username: string;
  role: "self" | "follow";
  last_sync_at: string | null;
  sync_error: string | null;
  entries: number;
};

type JellyfinLink = {
  username: string;
  web_url?: string | null;
  last_sync_at: string | null;
  next_sync_at: string | null;
  sync_error: string | null;
  synced_count: number;
};

type CinemaSettingsData = {
  feeds: LetterboxdFeed[];
  jellyfin?: JellyfinLink | null;
  watched_count: number;
};

const IMPORT_BATCH_SIZE = 25;

export default function CinemaSettings() {
  const { intlLocale, t } = useI18n();
  const s = t.cinema.settings;
  const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeStyle: "short" });
  const [data, setData] = useState<CinemaSettingsData | null>();
  const [readError, setReadError] = useState("");
  const [selfInput, setSelfInput] = useState("");
  const [followInput, setFollowInput] = useState("");
  const [jellyfinInput, setJellyfinInput] = useState("");
  const [jellyfinWebUrlInput, setJellyfinWebUrlInput] = useState("");
  const [jellyfinBusy, setJellyfinBusy] = useState(false);
  const [jellyfinNotice, setJellyfinNotice] = useState("");
  const [jellyfinError, setJellyfinError] = useState("");
  const [busy, setBusy] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [importing, setImporting] = useState(false);
  const [importStatus, setImportStatus] = useState("");
  const [importError, setImportError] = useState("");

  const refresh = useCallback(async () => {
    try {
      const { data: result, error: rpcError } = await getSupabase().rpc("cinema_letterboxd_settings");
      if (rpcError?.code === "PGRST202") setData(null);
      else if (rpcError || !result) throw new Error();
      else {
        const parsed = result as CinemaSettingsData;
        setData(parsed);
        setJellyfinWebUrlInput(parsed.jellyfin?.web_url ?? "");
      }
      setReadError("");
    } catch {
      setReadError(s.readError);
    }
  }, [s.readError]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function syncFeeds(username?: string) {
    if (syncing) return;
    setSyncing(true);
    setError("");
    setNotice("");
    try {
      const { data: sessionData } = await getSupabase().auth.getSession();
      if (!sessionData.session) throw new Error(t.common.reLogin);
      const response = await fetch("/api/cinema/sync-letterboxd", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sessionData.session.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(username ? { username } : {}),
      });
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || s.syncError);
      if (body.settings) setData(body.settings as CinemaSettingsData);
      else await refresh();
      const failedCount = body.errors ? Object.keys(body.errors).length : 0;
      setNotice(
        failedCount > 0
          ? fmt(s.syncDoneWithErrors, { failed: failedCount, errorWord: failedCount === 1 ? s.errorSingular : s.errorPlural, entries: body.entries ?? 0 })
          : fmt(s.syncDoneClean, { entries: body.entries ?? 0 }),
      );
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : s.syncError);
    } finally {
      setSyncing(false);
    }
  }

  async function linkSelf(event: FormEvent) {
    event.preventDefault();
    const handle = parseLetterboxdUsername(selfInput);
    if (!handle) {
      setError(s.invalidHandle);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { data: updated, error: rpcError } = await getSupabase().rpc("cinema_upsert_letterboxd_feeds", {
        p_usernames: [handle],
        p_role: "self",
      });
      if (rpcError) throw new Error(rpcError.message || s.saveAccountError);
      setData(updated as CinemaSettingsData);
      setSelfInput("");
      await syncFeeds(handle);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : s.saveAccountError);
    } finally {
      setBusy(false);
    }
  }

  async function addFollowed(event: FormEvent) {
    event.preventDefault();
    const handles = parseLetterboxdUserList(followInput, 20);
    if (!handles.length) {
      setError(s.pasteUsersError);
      return;
    }
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { data: updated, error: rpcError } = await getSupabase().rpc("cinema_upsert_letterboxd_feeds", {
        p_usernames: handles,
        p_role: "follow",
      });
      if (rpcError) throw new Error(rpcError.code === "PT429" ? s.maxFeedsError : s.addFeedsError);
      setData(updated as CinemaSettingsData);
      setFollowInput("");
      await syncFeeds(handles.length === 1 ? handles[0] : undefined);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : s.addFeedsError);
    } finally {
      setBusy(false);
    }
  }

  async function removeFeed(username: string) {
    if (busy || syncing) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const { data: updated, error: rpcError } = await getSupabase().rpc("cinema_remove_letterboxd_feed", { p_username: username });
      if (rpcError) throw new Error(s.removeFeedError);
      setData(updated as CinemaSettingsData);
      setNotice(fmt(s.removedFeedNotice, { username }));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : s.removeFeedError);
    } finally {
      setBusy(false);
    }
  }

  async function linkJellyfin(event: FormEvent) {
    event.preventDefault();
    const clean = jellyfinInput.trim();
    if (!clean || jellyfinBusy) return;
    setJellyfinBusy(true);
    setJellyfinNotice("");
    setJellyfinError("");
    try {
      const { data: updated, error: rpcError } = await getSupabase().rpc("cinema_link_jellyfin", { p_username: clean });
      if (rpcError) throw new Error(rpcError.code === "PGRST202" ? s.jellyfinMigrationMissing : s.jellyfinLinkError);
      setData(updated as CinemaSettingsData);
      setJellyfinInput("");
      setJellyfinNotice(s.jellyfinLinkedNotice);
    } catch (reason) {
      setJellyfinError(reason instanceof Error ? reason.message : s.jellyfinLinkError);
    } finally {
      setJellyfinBusy(false);
    }
  }

  async function saveJellyfinWebUrl(event: FormEvent) {
    event.preventDefault();
    if (jellyfinBusy) return;
    const raw = jellyfinWebUrlInput.trim();
    if (raw && !validateJellyfinWebBaseUrl(raw)) {
      setJellyfinError(s.jellyfinWebUrlInvalid);
      setJellyfinNotice("");
      return;
    }
    setJellyfinBusy(true);
    setJellyfinNotice("");
    setJellyfinError("");
    try {
      const { data: updated, error: rpcError } = await getSupabase().rpc("cinema_save_jellyfin_web_url", {
        p_url: raw || null,
      });
      if (rpcError) throw new Error(rpcError.code === "PGRST202" ? s.jellyfinMigrationMissing : s.jellyfinWebUrlError);
      const parsed = updated as CinemaSettingsData;
      setData(parsed);
      setJellyfinWebUrlInput(parsed.jellyfin?.web_url ?? "");
      setJellyfinNotice(raw ? s.jellyfinWebUrlSaved : s.jellyfinWebUrlCleared);
    } catch (reason) {
      setJellyfinError(reason instanceof Error ? reason.message : s.jellyfinWebUrlError);
    } finally {
      setJellyfinBusy(false);
    }
  }

  async function updateJellyfin(rpc: "cinema_request_jellyfin_sync" | "cinema_unlink_jellyfin") {
    if (jellyfinBusy) return;
    setJellyfinBusy(true);
    setJellyfinNotice("");
    setJellyfinError("");
    try {
      const { data: updated, error: rpcError } = await getSupabase().rpc(rpc);
      if (rpcError) {
        throw new Error(rpcError.code === "PT429" ? s.jellyfinRecentSync : s.jellyfinUpdateError);
      }
      setData(updated as CinemaSettingsData);
      setJellyfinNotice(rpc === "cinema_request_jellyfin_sync" ? s.jellyfinQueued : s.jellyfinUnlinked);
    } catch (reason) {
      setJellyfinError(reason instanceof Error ? reason.message : s.jellyfinUpdateError);
    } finally {
      setJellyfinBusy(false);
    }
  }

  async function importCsv(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file || importing) return;
    setImportError("");
    setImportStatus("");
    setImporting(true);
    try {
      const rows = parseLetterboxdCsv(await file.text(), 400);
      const { data: sessionData } = await getSupabase().auth.getSession();
      if (!sessionData.session) throw new Error(t.common.reLogin);
      let totalImported = 0;
      for (let offset = 0; offset < rows.length; offset += IMPORT_BATCH_SIZE) {
        const chunk = rows.slice(offset, offset + IMPORT_BATCH_SIZE);
        setImportStatus(fmt(t.cinema.importingProgress, { current: Math.min(offset + chunk.length, rows.length), total: rows.length }));
        const response = await fetch("/api/cinema/import-letterboxd", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${sessionData.session.access_token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ rows: chunk }),
        });
        const body = await response.json();
        if (!response.ok) throw new Error(body.error || t.cinema.importBatchError);
        totalImported += Number(body.imported ?? 0);
      }
      setImportStatus(fmt(s.csvSaved, { count: totalImported }));
      await refresh();
    } catch (reason) {
      setImportError(reason instanceof Error ? reason.message : t.cinema.csvReadError);
      setImportStatus("");
    } finally {
      setImporting(false);
    }
  }

  if (data === undefined || readError) {
    return <section className="card muse-settings-card">
      <h2>{s.heading}</h2>
      {readError ? <><p className="error" role="alert">{readError}</p><button type="button" className="secondary" onClick={() => void refresh()}>{t.common.retry}</button></>
        : <p className="muted" role="status">{s.loading}</p>}
    </section>;
  }
  if (data === null) {
    return <section className="card muse-settings-card">
      <h2>{s.heading}</h2>
      <p className="muted">{s.migrationPending}</p>
    </section>;
  }

  const selfFeed = data.feeds.find((feed) => feed.role === "self");
  const followed = data.feeds.filter((feed) => feed.role === "follow");
  const jellyfin = data.jellyfin ?? null;

  return <div className="muse-settings">
    <section className="card muse-settings-card">
      <h2>{s.jellyfinHeading}</h2>
      <p className="muted">{s.jellyfinDesc}</p>
      {jellyfin ? <>
        <p>
          {s.linkedToUser} <strong>{jellyfin.username}</strong>
          {" · "}{jellyfin.synced_count} {jellyfin.synced_count === 1 ? s.syncedTitleSingular : s.syncedTitlePlural}
        </p>
        <p className="muted">
          {jellyfin.last_sync_at ? `${s.lastSync} · ${dateTime.format(new Date(jellyfin.last_sync_at))}` : s.firstJellyfinPending}
        </p>
        {jellyfin.sync_error && <p className="error" role="status">{jellyfin.sync_error}</p>}
        <div className="telegram-actions">
          <button type="button" className="secondary" disabled={jellyfinBusy} onClick={() => void updateJellyfin("cinema_request_jellyfin_sync")}>
            <RefreshCw size={14} className={jellyfinBusy ? "spinning" : undefined} aria-hidden /> {t.common.syncNow}
          </button>
          <button type="button" className="secondary" disabled={jellyfinBusy} onClick={() => void updateJellyfin("cinema_unlink_jellyfin")}>
            {t.common.unlink}
          </button>
        </div>
        <form className="muse-settings-form" onSubmit={(event) => void saveJellyfinWebUrl(event)}>
          <label htmlFor="cinema-jellyfin-web-url">{s.jellyfinWebUrlLabel}</label>
          <input id="cinema-jellyfin-web-url" type="url" value={jellyfinWebUrlInput}
            onChange={(event) => setJellyfinWebUrlInput(event.target.value)}
            placeholder={s.jellyfinWebUrlPlaceholder} maxLength={240} disabled={jellyfinBusy} />
          <small className="muted">{s.jellyfinWebUrlHint}</small>
          <button type="submit" className="secondary" disabled={jellyfinBusy}>{s.jellyfinWebUrlSave}</button>
        </form>
      </> : <form className="muse-settings-form" onSubmit={(event) => void linkJellyfin(event)}>
        <label htmlFor="cinema-jellyfin-user">{s.jellyfinUserLabel}</label>
        <input id="cinema-jellyfin-user" value={jellyfinInput} onChange={(event) => setJellyfinInput(event.target.value)}
          placeholder={s.jellyfinUserPlaceholder} maxLength={80} required />
        <small className="muted">{s.jellyfinApiHint}</small>
        <button type="submit" disabled={jellyfinBusy || !jellyfinInput.trim()}>{jellyfinBusy ? s.linking : s.linkJellyfin}</button>
      </form>}
      {jellyfinNotice && <p role="status">{jellyfinNotice}</p>}
      {jellyfinError && <p className="error" role="alert">{jellyfinError}</p>}
    </section>

    <section className="card muse-settings-card">
      <h2>{s.selfRssHeading}</h2>
      <p className="muted">{fmt(s.selfRssDesc, { count: data.watched_count })}</p>
      {selfFeed ? <>
        <p>
          {s.linkedTo} <a className="text-link" href={`https://letterboxd.com/${encodeURIComponent(selfFeed.username)}/`} target="_blank" rel="noreferrer">@{selfFeed.username}</a>
          {" · "}{selfFeed.entries} {selfFeed.entries === 1 ? s.movieRssSingular : s.movieRssPlural}
        </p>
        <p className="muted">
          {selfFeed.last_sync_at ? `${s.lastSync} · ${dateTime.format(new Date(selfFeed.last_sync_at))}` : s.firstSyncPending}
        </p>
        {selfFeed.sync_error && <p className="error" role="status">{selfFeed.sync_error}</p>}
        <div className="telegram-actions">
          <button type="button" className="secondary" disabled={busy || syncing} onClick={() => void syncFeeds(selfFeed.username)}>
            <RefreshCw size={14} className={syncing ? "spinning" : undefined} aria-hidden /> {t.common.syncNow}
          </button>
          <button type="button" className="secondary" disabled={busy || syncing} onClick={() => void removeFeed(selfFeed.username)}>
            {t.common.unlink}
          </button>
        </div>
      </> : <form className="muse-settings-form" onSubmit={(event) => void linkSelf(event)}>
        <label htmlFor="cinema-self-letterboxd">{s.selfRssLabel}</label>
        <input id="cinema-self-letterboxd" value={selfInput} onChange={(event) => setSelfInput(event.target.value)}
          placeholder={s.selfRssPlaceholder} maxLength={140} required />
        <button type="submit" disabled={busy || syncing || !selfInput.trim()}>{busy || syncing ? s.linking : s.linkAndSync}</button>
      </form>}
    </section>

    <section className="card muse-settings-card">
      <div className="cinema-settings-heading">
        <h2>{fmt(s.circleHeading, { count: followed.length })}</h2>
        {followed.length > 0 && <button type="button" className="secondary compact" disabled={busy || syncing} onClick={() => void syncFeeds()}>
          <RefreshCw size={14} className={syncing ? "spinning" : undefined} aria-hidden /> {t.common.syncAll}
        </button>}
      </div>
      <p className="muted">{s.circleDesc}</p>
      <form className="muse-settings-form" onSubmit={(event) => void addFollowed(event)}>
        <label htmlFor="cinema-follow-letterboxd">{s.circleLabel}</label>
        <textarea id="cinema-follow-letterboxd" rows={3} value={followInput} onChange={(event) => setFollowInput(event.target.value)}
          placeholder={s.circlePlaceholder} />
        <small className="muted">{s.circleHint}</small>
        <button type="submit" disabled={busy || syncing || !followInput.trim()}>{s.addAndSync}</button>
      </form>
      {followed.length > 0 && <ul className="workspace-list cinema-feed-list">
        {followed.map((feed) => <li key={feed.username}>
          <div className="workspace-list-name">
            <a className="discovery-track-link" href={`https://letterboxd.com/${encodeURIComponent(feed.username)}/`} target="_blank" rel="noreferrer">
              <strong>@{feed.username}</strong>
            </a>
            <small>
              {feed.entries} {feed.entries === 1 ? t.cinema.movieSingular : t.cinema.moviePlural}
              {feed.last_sync_at ? ` · ${dateTime.format(new Date(feed.last_sync_at))}` : ` · ${s.notSyncedYet}`}
            </small>
            {feed.sync_error && <small className="error">{feed.sync_error}</small>}
          </div>
          <div className="recommendation-feedback">
            <button type="button" className="icon-button outline" aria-label={`${t.common.sync} @${feed.username}`} title={t.common.sync}
              disabled={busy || syncing} onClick={() => void syncFeeds(feed.username)}>
              <RefreshCw size={15} className={syncing ? "spinning" : undefined} aria-hidden />
            </button>
            <button type="button" className="icon-button outline" aria-label={`${t.common.remove} @${feed.username}`} title={t.common.remove}
              disabled={busy || syncing} onClick={() => void removeFeed(feed.username)}>
              <Trash2 size={15} aria-hidden />
            </button>
          </div>
        </li>)}
      </ul>}
      {notice && <p role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>

    <section className="card muse-settings-card">
      <h2>{s.csvHeading}</h2>
      <p className="muted">{s.csvDesc}</p>
      <a className="text-link" href="https://letterboxd.com/settings/data/" target="_blank" rel="noreferrer">{s.exportLetterboxd}</a>
      <FilePickerButton label={importing ? t.cinema.importing : t.cinema.selectCsv} accept=".csv,text/csv" disabled={importing}
        onChange={(event) => { void importCsv(event); }} />
      {importStatus && <p role="status">{importStatus}</p>}
      {importError && <p className="error" role="alert">{importError}</p>}
    </section>
  </div>;
}
