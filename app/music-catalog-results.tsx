"use client";

import Link from "next/link";
import type { AppleMusicCatalogCard, MusicMetadata } from "@/lib/music";
import { useI18n } from "./i18n-provider";
import AudioPreviewButton from "./audio-preview-button";
import { AppleMusicLink, MusicArtwork } from "./music-preview";
import WorkspaceCard from "./workspace-card";
import WorkspaceMediaItem from "./workspace-media-item";
import { useMosaicExpansion, WorkspaceStream } from "./workspace-mosaic";

export type MusicCatalogSearch =
  | { status: "loading" }
  | { status: "results"; items: readonly AppleMusicCatalogCard[] }
  | { status: "error" | "empty"; message: string };

type CatalogResult = MusicMetadata & {
  id: string; appleUrl: string | null; album: string | null; reason?: string;
  kind?: AppleMusicCatalogCard["kind"]; catalogKind?: AppleMusicCatalogCard["kind"];
};

export function MusicCatalogRow({ item, onSelect, numbered }: {
  item: CatalogResult; onSelect?: (url: string) => void; numbered?: number;
}) {
  const { t } = useI18n();
  const url = item.appleUrl;
  const kind = item.kind ?? item.catalogKind;
  return <li className="music-catalog-item">
    <WorkspaceMediaItem artwork={<MusicArtwork artwork={item.artwork} />}
      overlay={<AudioPreviewButton itemId={item.id} title={item.title} appleUrl={url} previewUrl={item.previewUrl} />}>
      <div className="workspace-list-name">
        {numbered !== undefined && <span className="recommendation-number"><span className="sr-only">{t.cinema.recNumberPrefix}</span>{numbered}</span>}
        <strong>{item.title}</strong>
        <small>{[item.artist, item.album !== item.title ? item.album : null].filter(Boolean).join(" · ")}</small>
        {(item.reason || kind) && <small>{item.reason || (kind && t.music.catalogKinds[kind])}</small>}
        <div className="recommendation-links">
          {url && (onSelect ? <button className="music-catalog-prepare" type="button" onClick={() => onSelect(url)}>
            {t.music.prepareOrder}
          </button> : <Link className="music-catalog-prepare" href={`/musica?${new URLSearchParams({ enlace: url })}`}>{t.music.prepareOrder}</Link>)}
          {url && <AppleMusicLink url={url} />}
        </div>
      </div>
    </WorkspaceMediaItem>
  </li>;
}

export default function MusicCatalogResults({ search, onSelect, onDismiss }: {
  search: MusicCatalogSearch; onSelect: (url: string) => void; onDismiss: () => void;
}) {
  const { t } = useI18n();
  const mosaic = useMosaicExpansion();

  function select(url: string) {
    mosaic?.setActiveCard(null);
    onSelect(url);
  }

  function dismiss() {
    mosaic?.setActiveCard(null);
    onDismiss();
  }

  const content = <WorkspaceStream>
    {search.status === "loading" ? <p className="muted" role="status">{t.music.catalogSearching}</p>
      : search.status === "results" ? <>
        <div className="workspace-media-collection">
          <ul className="workspace-list workspace-rec-grid music-recommendations music-catalog-grid">
            {search.items.map((item) => <MusicCatalogRow key={item.id} item={item} onSelect={select} />)}
          </ul>
        </div>
        {search.items.some((item) => item.previewUrl) && <small className="muted music-catalog-credit">{t.music.previewCredit}</small>}
      </> : <p className={search.status === "error" ? "error" : "muted"} role={search.status === "error" ? "alert" : "status"}>
        {search.message}
      </p>}
  </WorkspaceStream>;
  return <WorkspaceCard variant="stream" title={t.music.catalogResults} dismiss={{ label: t.music.catalogClose, run: dismiss }}
    expanded={content}>
    {content}
  </WorkspaceCard>;
}
