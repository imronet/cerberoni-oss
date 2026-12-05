"use client";

import { CircleAlert, LoaderCircle, Pause, Play } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { fmt } from "@/lib/i18n";
import { appleSongPreview } from "@/lib/music";
import { useI18n } from "./i18n-provider";

type PreviewState = "idle" | "loading" | "playing" | "unavailable";
type Playback = { itemId: string; owner: string; stop: (state?: PreviewState) => void };
const PREVIEW_SECONDS = 30;

let player: HTMLAudioElement | undefined;
let active: Playback | undefined;

function playPreview(itemId: string, owner: string, url: string, update: (state: PreviewState) => void) {
  if (active?.itemId === itemId && active.owner === owner) {
    active.stop();
    return;
  }
  active?.stop();
  const audio = player ??= new Audio();
  audio.preload = "none";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const playback: Playback = { itemId, owner, stop };

  function stop(state: PreviewState = "idle") {
    if (active !== playback) return;
    active = undefined;
    clearTimeout(timer);
    listeners.abort();
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    update(state);
  }

  active = playback;
  update("loading");
  audio.addEventListener("pause", () => { if (audio.paused) stop(); }, options);
  audio.addEventListener("ended", () => { if (audio.ended) stop(); }, options);
  audio.addEventListener("error", () => { if (audio.error) stop("unavailable"); }, options);
  audio.addEventListener("timeupdate", () => { if (audio.currentTime >= PREVIEW_SECONDS) stop(); }, options);
  window.addEventListener("pagehide", () => stop(), options);
  document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); }, options);
  audio.src = url;
  // Safari needs this call in the button's gesture, before any asynchronous work.
  void audio.play().then(() => {
    if (active !== playback) return;
    update("playing");
    timer = setTimeout(() => stop(), PREVIEW_SECONDS * 1000);
  }, () => stop("unavailable"));
}

export default function AudioPreviewButton({ itemId, title, appleUrl, previewUrl }: {
  itemId: string; title: string; appleUrl: string | null; previewUrl?: string;
}) {
  const { t } = useI18n();
  const owner = useId();
  const [state, setState] = useState<PreviewState>("idle");
  const url = appleSongPreview(appleUrl, previewUrl);
  useEffect(() => () => {
    if (active?.owner === owner) active.stop();
  }, [itemId, owner, url]);
  if (!url) return null;
  const label = state === "unavailable" ? `${t.music.previewUnavailable} ${t.common.retry}`
    : fmt(state === "playing" ? t.music.previewPause : state === "loading" ? t.music.previewLoading : t.music.previewPlay, { title });
  const Icon = state === "playing" ? Pause : state === "loading" ? LoaderCircle : state === "unavailable" ? CircleAlert : Play;
  return <>
    <button className="music-audio-preview-button" type="button" aria-label={label}
      title={label}
      data-state={state} aria-busy={state === "loading"} onClick={() => playPreview(itemId, owner, url, setState)}>
      <span className="music-audio-preview-icon"><Icon size={14} aria-hidden /></span>
    </button>
    <span className="sr-only" role="status">{state === "unavailable" ? t.music.previewUnavailable : ""}</span>
  </>;
}
