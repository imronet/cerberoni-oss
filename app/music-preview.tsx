"use client";

import { ArrowUpRight, AudioLines } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { FORMATS, isMusicLink, musicCatalogItem, musicTitle, type Format, type MusicMetadata } from "@/lib/music";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";
import AudioPreviewButton from "./audio-preview-button";
import WorkspaceMediaItem from "./workspace-media-item";
import WorkspaceCard from "./workspace-card";
import { useMosaicExpansion, WorkspaceStream } from "./workspace-mosaic";

const catalogCache = new Map<string, { expires: number; value: Promise<MusicMetadata | null> }>();

function lookupMusic(url: string, key: string) {
  const cached = catalogCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  if (catalogCache.size >= 100) {
    const oldest = catalogCache.keys().next().value;
    if (oldest) catalogCache.delete(oldest);
  }
  const value: Promise<MusicMetadata | null> = (async () => {
    const { data } = await getSupabase().auth.getSession();
    if (!data.session) throw new Error("No music catalog session");
    const response = await fetch(`/api/music/metadata?${new URLSearchParams({ url })}`, {
      headers: { Authorization: `Bearer ${data.session.access_token}` },
    });
    if (!response.ok) throw new Error("Music catalog unavailable");
    const { metadata } = await response.json() as { metadata: MusicMetadata | null };
    return metadata;
  })().catch(() => {
    if (catalogCache.get(key)?.value === value) catalogCache.delete(key);
    return null;
  });
  catalogCache.set(key, { value, expires: Date.now() + 5 * 60_000 });
  return value;
}

// Visible rows share one lookup when they reference the same catalog entry.
export function useMusicMetadata(url: string, target: RefObject<HTMLElement | null>) {
  const item = musicCatalogItem(url);
  const key = item ? `${item.country}/${item.song ? "song" : "album"}/${item.id}` : null;
  const [lookup, setLookup] = useState<{ key: string; metadata: MusicMetadata | null }>();
  useEffect(() => {
    if (!target.current || !key) return;
    let active = true;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void lookupMusic(url, key).then((metadata) => { if (active) setLookup({ key, metadata }); });
    });
    observer.observe(target.current);
    return () => { active = false; observer.disconnect(); };
  }, [url, key, target]);
  return lookup?.key === key ? lookup.metadata : null;
}

export function MusicArtwork({ artwork, className, fallbackSize = 24 }: {
  artwork?: string | null; className?: string; fallbackSize?: number;
}) {
  const [brokenImage, setBrokenImage] = useState<string>();
  return <span className={className} aria-hidden="true">
    {artwork && artwork !== brokenImage
      ? <img src={artwork} alt="" referrerPolicy="no-referrer" onError={() => setBrokenImage(artwork)} />
      : <AudioLines size={fallbackSize} />}
  </span>;
}

export function AppleMusicLink({ url, label }: { url: string; label?: string }) {
  const { t } = useI18n();
  return <a className="text-link music-preview-link" href={url} target="_blank" rel="noreferrer">
    {label ?? t.music.viewAppleMusic} <ArrowUpRight size={14} aria-hidden />
  </a>;
}

export function MusicRecommendationArtwork({ artwork, itemId, title, appleUrl, previewUrl }: {
  artwork?: string | null; itemId: string; title: string; appleUrl: string | null; previewUrl?: string;
}) {
  return <div className="music-recommendation-art">
    <MusicArtwork artwork={artwork} className="activity-icon activity-cover recommendation-cover" fallbackSize={18} />
    <AudioPreviewButton itemId={itemId} title={title} appleUrl={appleUrl} previewUrl={previewUrl} />
  </div>;
}

export function FlacConfirmation({ checked, onChange, required = true }: {
  checked: boolean; onChange: (value: boolean) => void; required?: boolean;
}) {
  const { t } = useI18n();
  return <label className="check-line flac-confirmation">
    <input type="checkbox" required={required} checked={checked} onChange={(event) => onChange(event.target.checked)} />
    <span>{t.music.flacConfirm}</span>
  </label>;
}

export function MusicPreparedOrder({ url, formats, onDismiss }: { url: string; formats: Format[]; onDismiss: () => void }) {
  const { t } = useI18n();
  const mosaic = useMosaicExpansion();
  const content = <WorkspaceStream><MusicPreview url={url} formats={formats} withAudio /></WorkspaceStream>;
  return <WorkspaceCard variant="stream" title={t.music.preparedOrder} expanded={content}
    dismiss={{ label: t.music.closePreparedOrder, run: () => {
      mosaic?.setActiveCard(null);
      onDismiss();
    } }}>
    {content}
  </WorkspaceCard>;
}

export default function MusicPreview({ url, formats, details, footer, className, withAudio }: {
  url: string; formats: Format[]; details?: ReactNode; footer?: ReactNode; className?: string; withAudio?: boolean;
}) {
  const { t } = useI18n();
  const card = useRef<HTMLDivElement>(null);
  const metadata = useMusicMetadata(url, card);
  return <div className={className ? `card music-preview ${className}` : "card music-preview"} ref={card}>
    <WorkspaceMediaItem artwork={<MusicArtwork artwork={metadata?.artwork} />}
      overlay={withAudio && metadata && <AudioPreviewButton itemId={url} title={metadata.title} appleUrl={url} previewUrl={metadata.previewUrl} />}>
      <div className="music-preview-info">
        <div className="music-preview-heading">
          <div>
            <strong>{metadata?.title ?? musicTitle(url)}</strong>
            {metadata?.artist && <p className="muted">{metadata.artist}</p>}
          </div>
          {formats.length > 0 && <ul className="music-preview-formats" aria-label={t.music.requestedFormatsLabel}>
            {formats.map((format) => <li key={format}>{FORMATS[format]}</li>)}
          </ul>}
        </div>
        {isMusicLink(url) && <AppleMusicLink url={url} />}
      </div>
      {details && <div className="music-preview-details">{details}</div>}
    </WorkspaceMediaItem>
    {footer && <div className="music-preview-footer">{footer}</div>}
  </div>;
}
