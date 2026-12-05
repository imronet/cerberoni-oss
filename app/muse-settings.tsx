"use client";

import { useCallback, useEffect, useId, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import {
  readSpotifyHistory, SPOTIFY_IMPORT_BATCH, SPOTIFY_MAX_FILE_BYTES, SPOTIFY_MAX_ROWS, SPOTIFY_MAX_TOTAL_BYTES,
} from "@/lib/listening-history";
import { getSupabase } from "@/lib/supabase";
import FilePickerButton from "./file-picker-button";
import { useI18n } from "./i18n-provider";

type Settings = {
  listenbrainz_user: string | null;
  last_sync_at: string | null;
  next_sync_at: string | null;
  sync_error: string | null;
  last_import_at: string | null;
  last_import_count: number | null;
  next_import_at: string | null;
  import_pending: boolean;
};

async function fingerprint(files: File[]) {
  const digest = async (value: BufferSource) => {
    const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", value));
    return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  };
  const parts = [];
  for (const file of files) parts.push(await digest(await file.arrayBuffer()));
  return digest(new TextEncoder().encode(parts.sort().join("")));
}

export default function MuseSettings() {
  const { intlLocale, t } = useI18n();
  const s = t.music.settings;
  const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeStyle: "short" });
  const [settings, setSettings] = useState<Settings | null>();
  const [readError, setReadError] = useState("");
  const [linkNotice, setLinkNotice] = useState("");
  const [linkError, setLinkError] = useState("");
  const [linkBusy, setLinkBusy] = useState(false);
  const [token, setToken] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const fileSelectionId = useId();
  const [progress, setProgress] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importErrorText, setImportError] = useState("");
  const [importMessage, setImportMessage] = useState("");

  function importError(code: string) {
    if (code === "PT409") return s.importResumeError;
    if (code === "PT429") return s.importLimitError;
    return s.importRetryError;
  }

  const refresh = useCallback(async () => {
    try {
      const { data, error } = await getSupabase().rpc("muse_history_settings");
      if (error?.code === "PGRST202") setSettings(null);
      else if (error || !data) throw new Error();
      else setSettings(data as Settings);
      setReadError("");
    } catch { setReadError(s.readError); }
  }, [s.readError]);

  const linked = Boolean(settings?.listenbrainz_user);
  useEffect(() => {
    void refresh();
    if (!linked) return;
    const timer = window.setInterval(() => { if (document.visibilityState === "visible") void refresh(); }, 15000);
    const onVisible = () => { if (document.visibilityState === "visible") void refresh(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [linked, refresh]);

  async function link(event: FormEvent) {
    event.preventDefault();
    if (!token.trim() || linkBusy) return;
    setLinkBusy(true);
    setLinkNotice("");
    setLinkError("");
    try {
      const { data, error } = await getSupabase().functions.invoke("muse-listenbrainz-link", { body: { token: token.trim() } });
      if (error) {
        const response = error.context instanceof Response ? await error.context.json().catch(() => null) : null;
        throw new Error(typeof response?.error === "string" ? response.error : s.lbLinkError);
      }
      if (typeof data?.username !== "string") throw new Error(s.lbInvalidResponse);
      setToken("");
      setLinkNotice(s.lbLinkedNotice);
      await refresh();
    } catch (error) { setLinkError(error instanceof Error ? error.message : s.lbLinkError); }
    finally { setLinkBusy(false); }
  }

  async function changeLink(operation: "muse_request_sync" | "muse_unlink_listenbrainz") {
    if (linkBusy) return;
    setLinkBusy(true);
    setLinkError("");
    setLinkNotice("");
    try {
      const { error } = await getSupabase().rpc(operation);
      if (error) throw new Error(error.code === "PT429" ? s.lbRecentSync : s.opFailed);
      setLinkNotice(operation === "muse_request_sync" ? s.syncRequested : s.unlinked);
      await refresh();
    } catch (error) { setLinkError(error instanceof Error ? error.message : s.opFailed); }
    finally { setLinkBusy(false); }
  }

  async function importHistory(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!files.length || importBusy) return;
    const form = event.currentTarget;
    setImportError("");
    setImportMessage("");
    if (files.some((file) => !file.name.toLowerCase().endsWith(".json") || file.size > SPOTIFY_MAX_FILE_BYTES || !file.size) ||
        files.reduce((sum, file) => sum + file.size, 0) > SPOTIFY_MAX_TOTAL_BYTES) {
      setImportError(s.invalidJsonFiles);
      return;
    }
    setImportBusy(true);
    setProgress(s.preparingFiles);
    try {
      const db = getSupabase();
      const start = await db.rpc("muse_begin_import", { p_fingerprint: await fingerprint(files) });
      if (start.error || typeof start.data !== "string") throw new Error(importError(start.error?.code ?? ""));
      let processed = 0;
      for (const file of files) {
        let rows;
        try { rows = readSpotifyHistory(await file.text()); }
        catch {
          throw new Error(fmt(s.notSpotifyJson, { name: file.name }));
        }
        if (processed + rows.length > SPOTIFY_MAX_ROWS) throw new Error(s.maxRowsError);
        for (let offset = 0; offset < rows.length; offset += SPOTIFY_IMPORT_BATCH) {
          const batch = rows.slice(offset, offset + SPOTIFY_IMPORT_BATCH);
          const { error } = await db.rpc("muse_stage_import", { p_import: start.data, p_rows: batch });
          if (error) throw new Error(importError(error.code));
          processed += batch.length;
          setProgress(fmt(s.reviewedProgress, { count: processed.toLocaleString(intlLocale) }));
        }
      }
      if (!processed) throw new Error(s.noValidListens);
      setProgress(s.savingHistory);
      const { data, error } = await db.rpc("muse_finish_import", { p_import: start.data });
      if (error || typeof data !== "number") throw new Error(importError(error?.code ?? ""));
      setImportMessage(fmt(s.importComplete, {
        count: data.toLocaleString(intlLocale),
        unit: data === 1 ? s.newListenSingular : s.newListenPlural,
      }));
      form.reset();
      setFiles([]);
    } catch (error) { setImportError(error instanceof Error ? error.message : s.importRetryError); }
    finally { setProgress(""); setImportBusy(false); await refresh(); }
  }

  async function discardImport() {
    if (importBusy) return;
    setImportBusy(true);
    setImportError("");
    setImportMessage("");
    try {
      const { error } = await getSupabase().rpc("muse_discard_import");
      if (error) throw new Error();
      setImportMessage(s.discardedNotice);
    } catch { setImportError(s.discardError); }
    finally { setImportBusy(false); await refresh(); }
  }

  if (settings === undefined || readError) return <section className="card muse-settings-card">
    <h2>{s.heading}</h2>
    {readError ? <><p className="error" role="alert">{readError}</p><button type="button" className="secondary" onClick={() => void refresh()}>{t.common.retry}</button></>
      : <p className="muted" role="status">{s.loading}</p>}
  </section>;
  if (settings === null) return <section className="card muse-settings-card">
    <h2>{s.heading}</h2>
    <p className="muted">{s.unavailable}</p>
  </section>;

  const nextImport = settings.next_import_at && new Date(settings.next_import_at);
  const importLocked = Boolean(nextImport && nextImport.getTime() > Date.now());
  return <div className="muse-settings">
    <section className="card muse-settings-card">
      <h2>ListenBrainz</h2>
      {settings.listenbrainz_user ? <>
        <p>{s.linkedTo} <a className="text-link" href={`https://listenbrainz.org/user/${encodeURIComponent(settings.listenbrainz_user)}/`}
          target="_blank" rel="noreferrer">{settings.listenbrainz_user}</a>.</p>
        <p className="muted">{settings.last_sync_at ? `${s.lastSync} · ${dateTime.format(new Date(settings.last_sync_at))}`
          : s.firstSyncPending}</p>
        {settings.sync_error && <p className="error" role="status">{settings.sync_error}</p>}
        <div className="telegram-actions">
          <button type="button" className="secondary" disabled={linkBusy} onClick={() => void changeLink("muse_request_sync")}>{t.common.syncNow}</button>
          <button type="button" className="secondary" disabled={linkBusy} onClick={() => void changeLink("muse_unlink_listenbrainz")}>{t.common.unlink}</button>
        </div>
      </> : <>
        <p className="muted">{s.lbHint}</p>
        <a className="text-link" href="https://listenbrainz.org/settings/" target="_blank" rel="noreferrer">{s.openLbSettings}</a>
        <form className="muse-settings-form" onSubmit={(event) => void link(event)}>
          <label htmlFor="listenbrainz-token">{s.lbTokenLabel}</label>
          <input id="listenbrainz-token" type="password" autoComplete="off" maxLength={128} value={token}
            onChange={(event) => setToken(event.target.value)} aria-describedby="listenbrainz-hint" required />
          <small className="muted" id="listenbrainz-hint">{s.lbTokenHint}</small>
          <button type="submit" disabled={linkBusy || !token.trim()}>{linkBusy ? s.linking : s.linkLb}</button>
        </form>
      </>}
      {linkNotice && <p role="status">{linkNotice}</p>}
      {linkError && <p className="error" role="alert">{linkError}</p>}
    </section>
    <section className="card muse-settings-card">
      <h2>{s.spotifyHeading}</h2>
      <p className="muted">{s.spotifyDesc}</p>
      <a className="text-link" href="https://www.spotify.com/account/privacy/" target="_blank" rel="noreferrer">{s.requestSpotifyHistory}</a>
      {settings.last_import_at && <p className="muted">{s.lastImport} · {dateTime.format(new Date(settings.last_import_at))}
        {settings.last_import_count !== null && ` · ${settings.last_import_count.toLocaleString(intlLocale)} ${settings.last_import_count === 1 ? s.newListenSingular : s.newListenPlural}`}</p>}
      {importLocked && nextImport && <p role="status">{fmt(s.nextImportAt, { date: dateTime.format(nextImport) })}</p>}
      <form className="muse-settings-form" onSubmit={(event) => void importHistory(event)}>
        <FilePickerButton label={s.jsonFilesLabel} accept=".json,application/json" multiple
          disabled={importBusy || importLocked} describedBy={files.length ? fileSelectionId : undefined}
          onChange={(event) => {
            setFiles(Array.from(event.currentTarget.files ?? []));
            event.currentTarget.value = "";
          }} />
        <p id={fileSelectionId} className="muted file-picker-selection" role="status">{files.map((file) => file.name).join(", ")}</p>
        <button type="submit" disabled={!files.length || importBusy || importLocked}>{s.importButton}</button>
      </form>
      {settings.import_pending && <div className="muse-settings-form">
        <p className="muted">{s.pendingImportHint}</p>
        <button type="button" className="secondary" disabled={importBusy} onClick={() => void discardImport()}>{s.discardPending}</button>
      </div>}
      {progress && <p role="status">{progress}</p>}
      {importMessage && <p role="status">{importMessage}</p>}
      {importErrorText && <p className="error" role="alert">{importErrorText}</p>}
    </section>
  </div>;
}
