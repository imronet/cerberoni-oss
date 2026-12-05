"use client";

import { Headphones } from "lucide-react";
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { serviceLabels, type ListeningSummary } from "@/lib/listening-history";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";
import { MusicArtwork } from "./music-preview";
import WorkspaceCard from "./workspace-card";
import WorkspaceMediaItem from "./workspace-media-item";

function artistInitials(artist: string, intlLocale: string) {
  return artist.split(/[\s,]+/).filter(Boolean).slice(0, 2)
    .map((word) => Array.from(word)[0]).join("").toLocaleUpperCase(intlLocale);
}

function ListeningWeek({ days }: { days: NonNullable<ListeningSummary["days"]> }) {
  const { intlLocale, t } = useI18n();
  const weekday = new Intl.DateTimeFormat(intlLocale, { weekday: "short", timeZone: "UTC" });
  const dayDate = new Intl.DateTimeFormat(intlLocale, { weekday: "long", month: "long", day: "numeric", timeZone: "UTC" });
  const listenCount = (plays: number) => `${plays.toLocaleString(intlLocale)} ${plays === 1 ? t.music.playSingular : t.music.playPlural}`;
  const max = Math.max(1, ...days.map(({ plays }) => plays));
  return <section className="listening-week">
    <div className="listening-section-heading">
      <h3>{t.music.lastSevenDays}</h3>
      <small>{listenCount(days.reduce((total, { plays }) => total + plays, 0))}</small>
    </div>
    <ol className="listening-week-bars">{days.map(({ date, plays }) => {
      const day = new Date(`${date}T00:00:00Z`);
      return <li key={date} title={`${dayDate.format(day)} · ${listenCount(plays)}`}>
        <span className="sr-only">{dayDate.format(day)} · {listenCount(plays)}</span>
        <span className="listening-week-track" aria-hidden="true">
          <span data-empty={plays === 0 || undefined} style={{ "--listening-bar": `${plays / max * 100}%` } as CSSProperties} />
        </span>
        <time dateTime={date} aria-hidden="true">{weekday.format(day).replace(/\.$/, "")}</time>
      </li>;
    })}</ol>
  </section>;
}

export default function MusicListeningCard({ favorites, favoriteCount }: {
  favorites: (expanded: boolean) => ReactNode;
  favoriteCount?: number;
}) {
  const { intlLocale, t } = useI18n();
  const dateTime = new Intl.DateTimeFormat(intlLocale, { dateStyle: "short", timeStyle: "short" });
  const listenCount = (plays: number) => `${plays.toLocaleString(intlLocale)} ${plays === 1 ? t.music.playSingular : t.music.playPlural}`;
  const [history, setHistory] = useState<ListeningSummary>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);
  const [cover, setCover] = useState<{ key: string; album: string; artwork: string; matchedByTrack?: boolean }>();
  const latest = history?.recent[0];
  const recording = latest?.recording_mbid ?? undefined;
  const latestKey = latest ? `${latest.id}:${recording ?? ""}` : "";
  const latestTitle = latest?.title;
  const latestArtist = latest?.artist;
  const latestAlbum = latest?.album;
  useEffect(() => {
    let active = true;
    let reading = false;
    async function load() {
      if (reading || document.visibilityState !== "visible") return;
      reading = true;
      try {
        const { data, error } = await getSupabase().rpc("muse_listening_summary");
        if (!active || error?.code === "PGRST202") return;
        if (error || !Array.isArray(data?.recent) || !Array.isArray(data?.artists)) throw new Error();
        setHistory(data as ListeningSummary);
        setError(false);
      } catch { if (active) setError(true); }
      finally {
        reading = false;
        if (active) setLoading(false);
      }
    }
    void load();
    const timer = window.setInterval(() => void load(), 60000);
    document.addEventListener("visibilitychange", load);
    return () => { active = false; window.clearInterval(timer); document.removeEventListener("visibilitychange", load); };
  }, []);

  useEffect(() => {
    if (!latestKey || (!recording && !(latestTitle && latestArtist))) return;
    const controller = new AbortController();
    async function loadArtwork() {
      const { data } = await getSupabase().auth.getSession();
      if (!data.session || controller.signal.aborted) return;
      const params = new URLSearchParams();
      if (recording) params.set("recording", recording);
      if (latestTitle) params.set("title", latestTitle);
      if (latestArtist) params.set("artist", latestArtist);
      if (latestAlbum) params.set("album", latestAlbum);
      const response = await fetch(`/api/music/listening-artwork?${params}`, {
        headers: { Authorization: `Bearer ${data.session.access_token}` }, signal: controller.signal,
      });
      if (!response.ok) return;
      const result = await response.json() as { album: string; artwork: string; matchedByTrack?: boolean } | null;
      if (result && !controller.signal.aborted) setCover({ ...result, key: latestKey });
    }
    void loadArtwork().catch(() => undefined);
    return () => controller.abort();
  }, [latestAlbum, latestArtist, latestKey, latestTitle, recording]);

  const settings = <a className="text-link" href="/ajustes/the-muse">{t.music.configureHistory}</a>;
  const normalizeAlbum = (album: string) =>
    album
      .normalize("NFKC")
      .trim()
      .toLowerCase()
      .replace(/\s+(?:-\s+(?:single|ep)|[(\[]\s*(?:deluxe|expanded|special|anniversary|remaster(?:ed)?|bonus)[^\])]*[\])])$/i, "")
      .trim();
  // Prefer edition-matching artwork, allowing verified track fallback or recordings whose scrobble omitted album metadata.
  const artwork = cover && cover.key === latestKey &&
    (cover.matchedByTrack || !latest?.album || normalizeAlbum(cover.album) === normalizeAlbum(latest.album))
    ? cover.artwork
    : null;
  const placeholder = error ? <p className="error" role="status">{t.music.historyError}</p>
    : loading ? <p className="muted" role="status">{t.music.loadingHistory}</p>
    : !latest ? <p className="muted">{t.music.emptyHistory}</p> : null;

  const overview = latest && <>
      <section className="listening-latest">
        <div className="listening-section-heading">
          <h3>{t.music.lastListen}</h3>
          {latest.service && serviceLabels[latest.service] && <small>{serviceLabels[latest.service]}</small>}
        </div>
        <div className="listening-track">
          <WorkspaceMediaItem artwork={<MusicArtwork artwork={artwork} fallbackSize={20} />}>
            <div className="workspace-list-name">
              <strong>{latest.title}</strong>
              <small>{latest.artist}</small>
              {latest.album && <small>{latest.album}</small>}
              <small><time dateTime={latest.listened_at}>{dateTime.format(new Date(latest.listened_at))}</time></small>
            </div>
          </WorkspaceMediaItem>
        </div>
      </section>
      <div className="listening-columns">
        {!!history?.days?.length && <ListeningWeek days={history.days} />}
        {!!history?.artists.length && <section className="listening-top">
          <div className="listening-section-heading"><h3>{t.music.topArtists}</h3><small>{t.music.thirtyDays}</small></div>
          <ul className="workspace-list listening-artists">{history.artists.map(({ artist, plays }) => <li key={artist}>
            {artwork && artist.includes(",") && artist.toLowerCase() === latest.artist.toLowerCase()
              ? <MusicArtwork artwork={artwork} className="listening-artist-icon activity-icon activity-cover" fallbackSize={14} />
              : <span className="listening-artist-icon activity-icon" aria-hidden="true">{artistInitials(artist, intlLocale)}</span>}
            <span className="workspace-list-name">{artist}</span><small>{listenCount(plays)}</small>
          </li>)}</ul>
        </section>}
      </div>
    </>;

  function content(expanded: boolean) {
    const recent = history?.recent.slice(1, expanded ? undefined : 4);
    return <>
      {placeholder}
      {overview}
      <div className="listening-columns">
        <section className="listening-collection">
          <div className="listening-section-heading">
            <h3>{t.music.favoritesHeading}</h3>
            {favoriteCount !== undefined && <small>{favoriteCount} {favoriteCount === 1 ? t.music.savedSingular : t.music.savedPlural}</small>}
          </div>
          {favorites(expanded)}
        </section>
        {!!recent?.length && <section className="listening-collection">
          <div className="listening-section-heading"><h3>{t.music.recentListens}</h3></div>
          <ul className="workspace-list">{recent.map((listen) => <li key={listen.id}>
            <span className="activity-icon" aria-hidden="true"><Headphones size={16} /></span>
            <span className="workspace-list-name"><strong>{listen.title}</strong>
              <small>{(expanded ? [listen.artist, listen.album, listen.service && serviceLabels[listen.service]] : [listen.artist])
                .filter(Boolean).join(" · ")}</small>
              {expanded && <small><time dateTime={listen.listened_at}>{dateTime.format(new Date(listen.listened_at))}</time></small>}
            </span>
          </li>)}</ul>
        </section>}
      </div>
      {(expanded || (!latest && !loading)) && settings}
    </>;
  }

  return <WorkspaceCard title={t.music.yourListeningTitle} className="music-tile-listening" expanded={content(true)}>
    {content(false)}
  </WorkspaceCard>;
}
