"use client";

import Link from "next/link";
import { Check, Send, ThumbsDown, ThumbsUp } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fmt } from "@/lib/i18n";
import { record, searchAppleMusic, type DiscoveryFeedback, type FeedbackContext, type Recommendation } from "@/lib/muse-recommendations";
import { getSupabase } from "@/lib/supabase";
import { musicFavoriteUrl } from "@/lib/music";
import { useI18n } from "./i18n-provider";
import { MusicCatalogRow } from "./music-catalog-results";
import { AppleMusicLink, MusicRecommendationArtwork } from "./music-preview";

export function useRecommendationFeedback(items: Recommendation[] = [], context?: FeedbackContext) {
  const { t } = useI18n();
  const [byContext, setDecisions] = useState<Record<string, Record<string, DiscoveryFeedback>>>({});
  const [pendingKeys, setPending] = useState<string[]>([]);
  const [failure, setError] = useState<{ scope: string; message: string }>();
  const inFlight = useRef(new Set<string>());
  const scope = context ?? "general";
  const decisions = byContext[scope] ?? {};
  const pending = items.filter(({ id }) => pendingKeys.includes(`${scope}:${id}`)).map(({ id }) => id);
  const key = items.map(({ id }) => id).join(",");

  useEffect(() => {
    if (!key) return;
    const controller = new AbortController();
    async function load() {
      const { data } = await getSupabase().rpc(scope === "workout" ? "muse_workout_feedback" : "muse_recommendation_feedback",
        { p_recordings: key.split(",") })
        .abortSignal(controller.signal);
      const previous = record(data);
      if (!controller.signal.aborted && previous) {
        const saved: Record<string, DiscoveryFeedback> = {};
        for (const [id, decision] of Object.entries(previous)) {
          if (decision === "more" || decision === "hide") saved[id] = decision;
        }
        setDecisions((current) => ({ ...current, [scope]: { ...saved, ...current[scope] } }));
      }
    }
    void load().catch(() => undefined);
    return () => controller.abort();
  }, [key, scope]);

  async function send(id: string, decision: DiscoveryFeedback) {
    const event = `${scope}:${id}`;
    if (decisions[id] === decision || inFlight.current.has(event)) return;
    inFlight.current.add(event);
    setPending([...inFlight.current]);
    setError(undefined);
    try {
      const { error } = await getSupabase().rpc(scope === "workout" ? "muse_record_workout_feedback" : "muse_record_feedback",
        { p_recording: id, p_decision: decision });
      if (error) throw error;
      setDecisions((current) => ({ ...current, [scope]: { ...current[scope], [id]: decision } }));
    } catch { setError({ scope, message: t.cinema.feedbackError }); }
    finally {
      inFlight.current.delete(event);
      setPending([...inFlight.current]);
    }
  }

  return { decisions, pending, error: failure?.scope === scope ? failure.message : "", context, send };
}

export function MusicRecommendationList({ items, feedback, numbered = false, compact = false, grid = false, onPrepare, send }: {
  items: Recommendation[];
  feedback: ReturnType<typeof useRecommendationFeedback>;
  numbered?: boolean;
  compact?: boolean;
  grid?: boolean;
  onPrepare?: (url: string) => void;
  send?: { ready: boolean; queued: readonly string[]; run: (urls: string[]) => void };
}) {
  const { t } = useI18n();
  const listClass = [
    "workspace-list",
    grid ? "workspace-rec-grid" : "",
    "music-recommendations",
    compact ? "music-recommendations-compact" : "",
  ].filter(Boolean).join(" ");
  return <>
    <ol className={listClass}>
      {items.map((item, index) => {
        if (item.catalogKind) return <MusicCatalogRow key={item.id} item={item} onSelect={onPrepare} numbered={numbered ? index + 1 : undefined} />;
        if (feedback.decisions[item.id] === "hide") return null;
        const url = item.appleUrl;
        const queued = Boolean(url && send?.queued.includes(musicFavoriteUrl(url) ?? url));
        return <li key={item.id}>
          {numbered && <span className="recommendation-number"><span className="sr-only">{t.cinema.recNumberPrefix}</span>{index + 1}</span>}
          <MusicRecommendationArtwork artwork={item.artwork} itemId={item.id} title={item.title} appleUrl={url} previewUrl={item.previewUrl} />
          <div className="workspace-list-name">
            <strong>{item.title}</strong>
            <div className="recommendation-links music-recommendation-meta">
              <small>{compact ? item.artist : [item.artist, item.album].filter(Boolean).join(" · ")}</small>
              {item.origin === "quick" && <small>Quick</small>}
              {compact && <AppleMusicLink url={url ?? searchAppleMusic(item)} label="Apple Music" />}
            </div>
            {!compact && <>
              <small>{item.reason}</small>
              <div className="recommendation-links">
                <AppleMusicLink url={url ?? searchAppleMusic(item)} label={url ? "Apple Music" : t.music.searchAppleMusic} />
                {url && (onPrepare
                  ? <button className="text-link recommendation-prepare" type="button" onClick={() => onPrepare(url)}>{t.music.prepareOrder}</button>
                  : <Link className="text-link" href={`/musica?${new URLSearchParams({ enlace: url })}`}>{t.music.prepareOrder}</Link>)}
              </div>
            </>}
          </div>
          <div className="recommendation-feedback">
            <button type="button" className="icon-button outline"
              aria-label={feedback.context ? fmt(t.music.moreLikeWorkoutTitle, { title: item.title }) : fmt(t.music.moreLikeTrackTitle, { title: item.title })}
              title={feedback.context ? t.music.moreLikeWorkout : t.music.moreLikeTrack}
              aria-pressed={feedback.decisions[item.id] === "more"} disabled={feedback.pending.includes(item.id)}
              onClick={() => { void feedback.send(item.id, "more"); }}><ThumbsUp size={15} aria-hidden /></button>
            <button type="button" className="icon-button outline"
              aria-label={feedback.context ? fmt(t.music.hideWorkoutTitle, { title: item.title }) : fmt(t.cinema.hideTitle, { title: item.title })}
              title={feedback.context ? t.music.hideWorkout : t.cinema.hide}
              disabled={feedback.pending.includes(item.id)}
              onClick={() => { void feedback.send(item.id, "hide"); }}><ThumbsDown size={15} aria-hidden /></button>
            {send && url && <button type="button" className="icon-button outline"
                disabled={!send.ready || queued} aria-label={queued ? fmt(t.music.queuedTitle, { title: item.title }) : fmt(t.music.sendTrackTitle, { title: item.title })}
                title={queued ? t.music.queuedLabel : t.music.sendToMusicQueue} onClick={() => send.run([url])}>
                {queued ? <Check size={15} aria-hidden /> : <Send size={15} aria-hidden />}
              </button>}
          </div>
        </li>;
      })}
    </ol>
    {items.length > 0 && items.every(({ id }) => feedback.decisions[id] === "hide") && <p className="muted">{t.music.allHidden}</p>}
    {feedback.error && <p className="error" role="alert">{feedback.error}</p>}
  </>;
}

export function ChatMusicResults({ items, context }: { items: Recommendation[]; context?: FeedbackContext }) {
  const feedback = useRecommendationFeedback(items.filter((item) => !item.catalogKind), context);
  return <MusicRecommendationList items={items} feedback={feedback} numbered grid />;
}
