"use client";

import { ArrowUpRight, Star } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { FORMATS, musicFavoriteUrl, musicTitle, type MusicJob, type MusicQueueActions } from "@/lib/music";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";
import MusicPreview, { MusicArtwork, useMusicMetadata } from "./music-preview";
import MusicListeningCard from "./music-listening-card";
import MusicDiscoveryCard from "./music-discovery-card";
import TelegramDelivery from "./telegram-delivery";
import WorkspaceCard from "./workspace-card";
import { WorkspaceMosaic, WorkspaceStream } from "./workspace-mosaic";

const SHORT_LIST = 3;
const LOAD_SIZE = 100;
type Favorite = { url: string; source_url: string };

function MusicListItem({ url, action }: { url: string; action?: ReactNode }) {
  const row = useRef<HTMLLIElement>(null);
  const metadata = useMusicMetadata(url, row);
  return <li ref={row}>
    <MusicArtwork artwork={metadata?.artwork} className="activity-icon activity-cover" fallbackSize={17} />
    <span className="workspace-list-name">
      <strong>{metadata?.title ?? musicTitle(url)}</strong>
      {metadata?.artist && <small>{metadata.artist}</small>}
    </span>
    {action}
  </li>;
}

function MusicJobCard({ job, expanded = false, showDelivery = true, action }: {
  job: MusicJob; expanded?: boolean; showDelivery?: boolean; action?: ReactNode;
}) {
  const { intlLocale, t } = useI18n();
  const dateFormat = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium", timeStyle: "short" });
  const results = job.result?.results ?? [];
  const partial = job.status === "done" && results.some((entry) => entry.status !== "done");
  const date = job.status === "done" ? job.finished_at ?? job.created_at : job.created_at;
  const status = <span className={`job-status ${partial ? "partial" : job.status}`}>{partial ? t.status.partial : t.status[job.status]}</span>;
  return <MusicPreview className="latest-music-card"
    url={job.url} formats={job.formats} details={<div className="music-job-actions">{status}{action}</div>} footer={expanded ? <>
      <p className="muted"><time dateTime={date}>{dateFormat.format(new Date(date))}</time></p>
      {results.length > 0 && <ul className="format-results">{results.map((entry) => <li key={entry.format}>
        <span>{FORMATS[entry.format]}</span>
        <span>{entry.status === "done" ? t.status.ready : entry.status === "partial" ? t.status.partial : t.status.failed}
          {entry.files !== null && ` · ${entry.files} ${entry.files === 1 ? t.activity.trackSingular : t.activity.trackPlural}`}
          {entry.error && ` · ${entry.error}`}</span>
      </li>)}</ul>}
      {job.error && <p className="error">{job.error}</p>}
      <TelegramDelivery key={job.id} job={job} />
    </> : showDelivery && job.status === "done" && (job.result?.delivery_ready || job.result?.delivery_error)
      ? <TelegramDelivery key={job.id} job={job} /> : undefined} />;
}

export default function MusicDashboard({ intro, composer, transient, jobs, onPrepare, queue }: {
  intro: ReactNode;
  composer?: ReactNode;
  transient?: ReactNode;
  jobs: MusicJob[];
  onPrepare: (url: string) => void;
  queue: MusicQueueActions;
}) {
  const { t } = useI18n();
  const [favorites, setFavorites] = useState<Favorite[]>([]);
  const [ready, setReady] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const [saveError, setSaveError] = useState("");
  const [revision, reload] = useState(0);
  const [pending, setPending] = useState<string[]>([]);
  const inFlight = useRef(new Set<string>());
  const latest = jobs[0];
  const recent = jobs.slice(0, SHORT_LIST);

  useEffect(() => {
    let active = true;
    async function load() {
      try {
        const rows: Favorite[] = [];
        for (let offset = 0; active; offset += LOAD_SIZE) {
          const { data, error } = await getSupabase().from("music_favorites").select("url,source_url")
            .order("created_at", { ascending: false }).order("url").range(offset, offset + LOAD_SIZE - 1);
          if (error) throw error;
          if (!active) return;
          rows.push(...(data ?? []));
          if ((data?.length ?? 0) < LOAD_SIZE) {
            setFavorites(rows);
            setReady(true);
            setLoadError(false);
            return;
          }
        }
      } catch { if (active) setLoadError(true); }
    }
    void load();
    return () => { active = false; };
  }, [revision]);

  async function toggle(source: string) {
    const key = musicFavoriteUrl(source);
    if (!ready || !key || inFlight.current.has(key)) return;
    const saved = favorites.some((favorite) => favorite.url === key);
    inFlight.current.add(key);
    setPending([...inFlight.current]);
    setSaveError("");
    try {
      const table = getSupabase().from("music_favorites");
      const { error } = saved
        ? await table.delete().eq("url", key)
        : await table.upsert({ url: key, source_url: source }, { onConflict: "user_id,url", ignoreDuplicates: true });
      if (error) throw error;
      setFavorites((current) => saved ? current.filter((favorite) => favorite.url !== key)
        : [{ url: key, source_url: source }, ...current.filter((favorite) => favorite.url !== key)]);
    } catch { setSaveError(t.music.favoritesError); }
    finally {
      inFlight.current.delete(key);
      setPending([...inFlight.current]);
    }
  }

  function favoriteButton(url: string) {
    const key = musicFavoriteUrl(url);
    if (!key) return null;
    const saved = favorites.some((favorite) => favorite.url === key);
    const label = saved ? t.music.removeFavorite : t.music.saveFavorite;
    return <button className="icon-button outline music-favorite" type="button" aria-label={t.music.favoriteAria} title={label}
      aria-pressed={saved} disabled={!ready || pending.includes(key)} onClick={() => { void toggle(url); }}>
      <Star size={17} aria-hidden />
    </button>;
  }

  function favoriteList(expanded: boolean) {
    if (loadError) return <div className="music-list-empty">
      <p className="error" role="alert">{t.music.favoritesLoadError}</p>
      <button type="button" className="secondary compact" onClick={() => { setLoadError(false); reload((value) => value + 1); }}>{t.common.retry}</button>
    </div>;
    if (!ready) return <p className="muted" role="status">{t.music.loadingFavorites}</p>;
    return <>
      {saveError && <p className="error" role="alert">{saveError}</p>}
      {favorites.length === 0 ? <p className="muted">{t.music.emptyFavorites}</p>
        : <ul className="workspace-list">{(expanded ? favorites : favorites.slice(0, SHORT_LIST)).map((entry) =>
          <MusicListItem key={entry.url} url={entry.source_url} action={<>
            {expanded && <a className="icon-button" aria-label={t.music.viewAppleMusic} href={entry.source_url} target="_blank" rel="noreferrer"><ArrowUpRight size={17} aria-hidden /></a>}
            {favoriteButton(entry.source_url)}
          </>} />)}
        </ul>}
    </>;
  }

  const emptyLatest = <p className="muted">{t.music.emptySubmissions}</p>;

  return <WorkspaceMosaic className="music-dashboard" intro={intro} composer={composer}
    primary={transient ?? <WorkspaceCard variant="stream" className="music-tile-latest" title={t.music.recentSubmissions} actions={latest && favoriteButton(latest.url)}
      expanded={latest ? <>
        {saveError && <p className="error" role="alert">{saveError}</p>}
        <ol className="music-completed-list">{jobs.map((job) =>
          <li key={job.id}><MusicJobCard job={job} expanded action={favoriteButton(job.url)} /></li>
        )}</ol>
        <a className="text-link" href="/actividad">{t.common.viewActivity} <ArrowUpRight size={14} aria-hidden /></a>
      </> : emptyLatest}>
      <WorkspaceStream>
        {recent.map((job) => <MusicJobCard key={job.id} job={job} showDelivery={job.id === latest?.id} />)}
        {recent.length === 0 && emptyLatest}
        {saveError && <p className="error" role="alert">{saveError}</p>}
      </WorkspaceStream>
    </WorkspaceCard>}
    side={<>
      <MusicListeningCard favorites={favoriteList} favoriteCount={ready ? favorites.length : undefined} />
      <MusicDiscoveryCard onPrepare={onPrepare} queue={queue} />
    </>} />;
}
