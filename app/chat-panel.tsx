"use client";

import { Trash2 } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { getSupabase, type Job } from "@/lib/supabase";
import { queueError, searchResults, type CreateJob } from "@/lib/jobs";
import { FORMATS, MUSIC_FORMAT_NOTICE, validMusicFormats, type MusicJob } from "@/lib/music";
import { BRAND } from "@/lib/branding";
import { readCinemaDiscoveryResult } from "@/lib/cinema-profile";
import { fmt } from "@/lib/i18n";
import { readDiscoveryResult } from "@/lib/muse-recommendations";
import { ChatCinemaRecommendations } from "./cinema-discovery-card";
import { useI18n } from "./i18n-provider";
import MediaPoster from "./media-poster";
import MusicPreview, { FlacConfirmation } from "./music-preview";
import { ChatMusicResults } from "./music-recommendations";
import TelegramDelivery from "./telegram-delivery";
import { type Turn, type useChat } from "./use-chat";
import { WorkspaceComposer, WorkspaceFlow, WorkspaceWelcome } from "./workspace-ui";
import { RecentActivity } from "./activity-panel";
import type { DiskReading } from "@/lib/jobs";
import GateBeastCard from "./gate-beast-card";
import WorkspaceCard from "./workspace-card";
import { WorkspaceMosaic, WorkspaceStream } from "./workspace-mosaic";

type Chat = ReturnType<typeof useChat>;

export function ChatHistory({ chat, current, onChoose }: {
  chat: Pick<Chat, "threads" | "selected" | "sending" | "deleting" | "removeThread">;
  current: boolean;
  onChoose: (id: string) => void;
}) {
  const { t } = useI18n();
  const [error, setError] = useState("");
  if (chat.threads.length === 0) return null;
  return <nav className="chat-history" aria-label={t.chat.recentThreads}>
    <p className="nav-label">{t.chat.recentThreads}</p>
    {error && <p className="error chat-history-error" role="alert">{error}</p>}
    {chat.threads.map((thread) => <div key={thread.id} className="chat-history-row">
      <button type="button" className="chat-history-open" title={thread.title}
        aria-current={current && chat.selected === thread.id ? "true" : undefined}
        disabled={chat.sending || chat.deleting} onClick={() => { setError(""); onChoose(thread.id); }}>{thread.title}</button>
      <button type="button" className="icon-button chat-history-delete"
        title={fmt(t.chat.deleteThreadTitle, { title: thread.title })} aria-label={fmt(t.chat.deleteThreadTitle, { title: thread.title })}
        disabled={chat.sending || chat.deleting} onClick={() => {
          setError("");
          void chat.removeThread(thread.id).catch(() => setError(t.chat.deleteError));
        }}><Trash2 size={15} aria-hidden /></button>
    </div>)}
  </nav>;
}

function MusicProposal({ turn, job, onQueued }: { turn: Turn; job?: MusicJob; onQueued: (jobId: string) => void }) {
  const { t } = useI18n();
  const [flacConfirmed, setFlacConfirmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const formats = turn.music_formats ?? [];
  const wantsFlac = formats.includes("flac");
  const validFormats = validMusicFormats(formats);
  const ready = validFormats && (!wantsFlac || flacConfirmed);
  const noticeId = useId();

  // A model proposal becomes a music job only after the user confirms it.
  async function confirm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending || !ready || turn.music_job_id) return;
    setSending(true);
    setError("");
    try {
      const result = await getSupabase().rpc("confirm_chat_music", {
        p_turn_id: turn.id, p_authorized: true, ...(wantsFlac ? { p_flac_confirmed: flacConfirmed } : {}),
      });
      if (result.error) throw new Error(queueError(result.error, t.chat.confirmMusicError));
      if (typeof result.data !== "string") throw new Error(t.chat.confirmRequestError);
      onQueued(result.data);
    } catch (error) { setError(error instanceof Error ? error.message : t.chat.confirmRequestError); }
    finally { setSending(false); }
  }

  const results = job?.result?.results ?? [];
  const partial = job?.status === "done" && results.some((item) => item.status !== "done");
  const url = turn.music_url ?? "";
  if (!turn.music_job_id) return <form className="chat-music" onSubmit={confirm}>
    <MusicPreview url={url} formats={formats} details={validFormats && wantsFlac
      ? <FlacConfirmation checked={flacConfirmed} onChange={setFlacConfirmed} /> : undefined} footer={validFormats ? <>
      <p className="muted dock-hint" id={noticeId}>{t.music.authNotice}</p>
      <button aria-describedby={noticeId} disabled={!ready || sending}>{sending ? t.chat.confirming : t.chat.confirmSendMusic}</button>
      {error && <p className="error" role="alert">{error}</p>}
    </> : <p className="muted">{t.chat.invalidProposalPrefix} {MUSIC_FORMAT_NOTICE}</p>} />
  </form>;
  return <div className="chat-music">
    <MusicPreview url={url} formats={formats} footer={<>
      <p className="muted">{partial ? t.status.partial : job?.status === "done" ? t.status.done : job?.status === "failed" ? t.status.failed : job?.status === "running" ? t.status.running : t.chat.queuedMusic}</p>
      {results.length > 0 && <ul className="format-results">{results.map((entry) => <li key={entry.format}>
        <span>{FORMATS[entry.format]}</span><span>{entry.status === "done" ? t.status.ready : entry.status === "partial" ? t.status.partial : t.status.failed}{entry.files !== null && ` · ${fmt(t.chat.tracksCount, { count: entry.files })}`}{entry.error && ` · ${entry.error}`}</span>
      </li>)}</ul>}
      {job?.error && <p className="error">{job.error}</p>}
      {job && <TelegramDelivery key={job.id} job={job} />}
    </>} />
  </div>;
}

export default function ChatPanel({ visible, chat, userId, canMusic, canCinema, canRequest, jobs: mediaJobs, busy, createJob,
  owner, disk }: {
  visible: boolean;
  chat: Chat;
  userId: string;
  canMusic: boolean;
  canCinema: boolean;
  canRequest: boolean;
  jobs: Job[];
  busy: boolean;
  createJob: CreateJob;
  owner: boolean;
  disk?: DiskReading | null;
}) {
  const { t } = useI18n();
  const { threads, selected, turns, jobs, music, loading, sending, activeTurnId, agentStatus, deleting, error, notice } = chat;
  const [failedDeletion, setFailedDeletion] = useState<string | null>(null);
  const latestEntry = turns.at(-1);
  const streamKey = latestEntry
    ? `${latestEntry.id}:${latestEntry.reply ? "1" : "0"}:${latestEntry.job_id ?? ""}:${agentStatus?.label ?? ""}`
    : undefined;

  if (!visible) return null;

  const dock = <WorkspaceComposer onSubmit={chat.send} label={t.chat.messageLabel} action={t.chat.sendMessage}
    disabled={!chat.prompt.trim() || sending || deleting} field={{
      id: "chat-prompt", value: chat.prompt, onChange: (event) => chat.setPrompt(event.target.value),
      maxLength: 600, placeholder: BRAND.composerPlaceholder, required: true, disabled: sending || deleting,
      "aria-describedby": "chat-privacy",
    }}>
    <p className="muted dock-hint" id="chat-privacy">{sending ? <span role="status">{t.chat.processing}</span> : t.chat.privacyHint}</p>
    {notice && <p className="muted dock-hint" role="status">{notice}</p>}
    {error && <p className="error" role="alert">{error}</p>}
  </WorkspaceComposer>;

  const activeThread = selected ? threads.find((thread) => thread.id === selected) : undefined;
  const conversationTitle = activeThread?.title ?? t.chat.conversation;
  const deleteAction = selected ? <button type="button" className="icon-button outline"
    title={deleting ? t.common.deleting : t.chat.deleteConversation}
    aria-label={deleting ? t.common.deleting : t.chat.deleteConversation}
    disabled={sending || deleting} onClick={() => {
      setFailedDeletion(null);
      void chat.removeThread(selected).catch(() => setFailedDeletion(selected));
    }}><Trash2 size={16} aria-hidden /></button> : undefined;

  const conversation = selected ? <>
      {failedDeletion === selected && <p className="error" role="alert">{t.chat.deleteError}</p>}
      {loading && <p className="empty" role="status">{t.chat.openingThread}</p>}
      <div className="chat-messages" aria-live="polite">
        {turns.map((turn) => {
          const job = turn.job_id ? jobs[turn.job_id] : undefined;
          const matches = searchResults(job);
          const discovery = canMusic ? readDiscoveryResult(turn.music_recommendations, { allowCatalog: true }) : null;
          const cinemaDiscovery = canCinema ? readCinemaDiscoveryResult(turn.cinema_recommendations) : null;
          const isStreamingThisTurn = sending && (turn.id === activeTurnId || (activeTurnId === null && turn.id === latestEntry?.id));
          const reply = job?.status === "done"
            ? (matches.length > 0 ? t.chat.foundResults : t.chat.noResults)
            : turn.reply;
          return <article key={turn.id} className="chat-turn">
            <p className="chat-user">{turn.prompt}</p>
            <div className="chat-assistant">
              {reply ? <p key={reply} className="chat-reply reveal-text">{reply}</p>
                : isStreamingThisTurn ? <p className="gate-status" role="status">
                  <span className="gate-status-dot" aria-hidden="true" />
                  {agentStatus ? fmt(t.chat.stepProgress, { step: agentStatus.step, maxSteps: agentStatus.maxSteps, label: agentStatus.label }) : t.chat.analyzing}
                </p>
                : <p className="muted">{t.chat.incompleteReply}</p>}
              {turn.job_id && (!job || job.status === "pending" || job.status === "running") && <p className="muted">{t.chat.waitingHomelab}</p>}
              {job?.status === "failed" && <p className="error">{job.error || t.chat.searchFailed}</p>}
              {matches.length > 0 && <ul className="chat-results">{matches.map((item) => <li key={`${item.media_type}-${item.tmdb_id}`}>
                <MediaPoster path={item.poster_path} /><div><strong>{item.title}</strong><small>{[item.media_type === "tv" ? t.chat.series : t.chat.movie, item.year, item.availability === "available" ? t.chat.available : null].filter(Boolean).join(" · ")}</small></div>
              </li>)}</ul>}
              {turn.music_url && <div className="reveal-card"><MusicProposal turn={turn} job={turn.music_job_id ? music[turn.music_job_id] : undefined} onQueued={(id) => chat.musicQueued(turn.id, id)} /></div>}
              {!!discovery?.items.length && <ChatMusicResults items={discovery.items} context={discovery.feedbackContext} />}
              {!!cinemaDiscovery?.items.length && <ChatCinemaRecommendations items={cinemaDiscovery.items}
                jobs={mediaJobs} busy={busy} createJob={createJob} canRequest={canRequest} />}
            </div>
          </article>;
        })}
      </div>
    </> : sending ? <p className="gate-status" role="status">
      <span className="gate-status-dot" aria-hidden="true" />
      {agentStatus ? fmt(t.chat.stepProgress, { step: agentStatus.step, maxSteps: agentStatus.maxSteps, label: agentStatus.label }) : t.chat.analyzing}
    </p> : <p className="muted">{t.chat.emptyPrompt}</p>;

  return <WorkspaceFlow id="chat-title" title={t.nav.sections.chat}>
    <WorkspaceMosaic className="gate-mosaic"
      intro={<WorkspaceWelcome symbol="gate" title={BRAND.welcome} description={BRAND.subtitle} descriptionLang="en" />}
      composer={dock}
      primary={<WorkspaceCard title={conversationTitle} variant="stream" actions={deleteAction}
        expanded={<WorkspaceStream latestKey={streamKey}>{conversation}</WorkspaceStream>}>
        <WorkspaceStream latestKey={streamKey}>{conversation}</WorkspaceStream>
      </WorkspaceCard>}
      side={<><RecentActivity userId={userId} canMusic={canMusic} /><GateBeastCard disk={disk} owner={owner} /></>} />
  </WorkspaceFlow>;
}
