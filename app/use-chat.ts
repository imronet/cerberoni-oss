"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { getSupabase, type Job } from "@/lib/supabase";
import { JOB_COLUMNS } from "@/lib/jobs";
import { MUSIC_COLUMNS, type Format, type MusicJob } from "@/lib/music";
import { useI18n } from "./i18n-provider";

type Thread = { id: string; title: string };
export type AgentStatus = { step: number; maxSteps: number; label: string };
export type Turn = {
  id: string; prompt: string; reply: string | null; job_id: string | null; created_at: string;
  music_url?: string; music_formats?: Format[]; music_job_id?: string; music_recommendations?: unknown;
  cinema_recommendations?: unknown;
};

type SseEvent = { event: string; data: Record<string, unknown> };

function parseSseChunk(buffer: string): { events: SseEvent[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const events: SseEvent[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    let event = "message";
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("event:")) event = line.slice(6).trim();
      else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    try {
      const parsed = JSON.parse(dataLines.join("\n"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        events.push({ event, data: parsed as Record<string, unknown> });
      }
    } catch { /* Ignore malformed SSE frames. */ }
  }
  return { events, rest };
}

export function useChat(enabled: boolean, visible: boolean) {
  const { locale, t } = useI18n();
  const [threads, setThreads] = useState<Thread[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [jobs, setJobs] = useState<Record<string, Job>>({});
  const [music, setMusic] = useState<Record<string, MusicJob>>({});
  const [prompt, setPrompt] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [sending, setSending] = useState(false);
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);
  const [agentStatus, setAgentStatus] = useState<AgentStatus | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [loading, setLoading] = useState(false);
  const [revision, refresh] = useState(0);
  const streamAbort = useRef<AbortController | null>(null);

  useEffect(() => () => { streamAbort.current?.abort(); }, []);

  useEffect(() => {
    if (!enabled) return;
    let active = true;
    async function loadThreads() {
      const result = await getSupabase().from("chat_threads").select("id,title").order("updated_at", { ascending: false }).limit(30);
      if (active) {
        if (result.error) setError("No se pudieron cargar las conversaciones recientes.");
        else setThreads(result.data ?? []);
      }
    }
    void loadThreads();
    return () => { active = false; };
  }, [enabled, revision]);

  useEffect(() => {
    if (!enabled || !selected || !visible) return;
    let active = true;
    let reading = false;
    // Chat keeps the conversation; the linked job rows hold worker progress.
    async function loadTurns() {
      if (reading) return;
      reading = true;
      try {
        const db = getSupabase();
        const result = await db.from("chat_turns").select("*").eq("thread_id", selected)
          .order("created_at", { ascending: false }).limit(50);
        if (result.error) throw result.error;
        const rows = ((result.data ?? []) as Turn[]).reverse();
        const jobIds: string[] = rows.flatMap((row) => row.job_id ? [row.job_id] : []);
        const musicIds: string[] = rows.flatMap((row) => row.music_job_id ? [row.music_job_id] : []);
        const [updated, musicUpdated] = await Promise.all([
          jobIds.length ? db.from("jobs").select(JOB_COLUMNS).in("id", jobIds) : null,
          musicIds.length ? db.from("music_jobs").select(MUSIC_COLUMNS).in("id", musicIds) : null,
        ]);
        if (updated?.error || musicUpdated?.error) throw updated?.error ?? musicUpdated?.error;
        if (active) {
          setTurns(rows);
          setJobs(Object.fromEntries(((updated?.data ?? []) as Job[]).map((job) => [job.id, job])));
          setMusic(Object.fromEntries(((musicUpdated?.data ?? []) as MusicJob[]).map((job) => [job.id, job])));
        }
      } catch { if (active) setError("No se pudo actualizar la conversación. Intenta de nuevo en unos segundos."); }
      finally { reading = false; if (active) setLoading(false); }
    }
    void loadTurns();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadTurns(); }, 4000);
    return () => { active = false; clearInterval(timer); };
  }, [enabled, selected, revision, visible]);

  function choose(id: string | null) {
    if (id !== null && id === selected) return;
    streamAbort.current?.abort();
    streamAbort.current = null;
    setLoading(Boolean(id));
    setTurns([]);
    setJobs({});
    setMusic({});
    setPrompt("");
    setError("");
    setNotice("");
    setAgentStatus(null);
    setActiveTurnId(null);
    setSelected(id);
  }

  // Delete the conversation while keeping submitted jobs visible in Activity.
  async function removeThread(id: string) {
    if (sending || deleting) return;
    const title = threads.find((thread) => thread.id === id)?.title;
    const target = title ? (locale === "en" ? `"${title}"` : `«${title}»`) : t.chat.thisConversation;
    if (!window.confirm(fmt(t.chat.deleteConfirm, { target }))) return;
    setDeleting(true);
    try {
      const { error } = await getSupabase().rpc("delete_chat_thread", { p_thread_id: id });
      if (error) throw error;
      setThreads((current) => current.filter((thread) => thread.id !== id));
      if (selected === id) choose(null);
      refresh((value) => value + 1);
    } finally { setDeleting(false); }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const message = prompt.trim();
    if (!message || sending || deleting) return;
    streamAbort.current?.abort();
    const controller = new AbortController();
    streamAbort.current = controller;

    setSending(true);
    setError("");
    setNotice("");
    setAgentStatus({ step: 1, maxSteps: 3, label: t.chat.analyzing });
    try {
      const { data } = await getSupabase().auth.getSession();
      if (!data.session) throw new Error(t.common.reLogin);
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${data.session.access_token}`,
          "Content-Type": "application/json",
          Accept: "text/event-stream",
        },
        body: JSON.stringify({ message, threadId: selected, locale }),
        signal: controller.signal,
      });

      const contentType = response.headers.get("content-type") ?? "";
      if (!response.ok || !contentType.includes("text/event-stream") || !response.body) {
        const result = await response.json().catch(() => ({}));
        if (typeof result.threadId === "string") {
          if (selected !== result.threadId) { setSelected(result.threadId); setLoading(true); }
          setPrompt("");
          refresh((value) => value + 1);
        }
        if (!response.ok) throw new Error(result.error || t.chat.sendError);
        return;
      }

      setPrompt("");
      const reader = response.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";
      let activeThreadId = selected;
      let streamError = "";

      const handleEvent = (ev: SseEvent) => {
        const { event: kind, data: payload } = ev;
        if (typeof payload.threadId === "string" && payload.threadId !== activeThreadId) {
          activeThreadId = payload.threadId;
          setSelected(payload.threadId);
          setLoading(true);
        }
        if (kind === "start") {
          if (typeof payload.turnId === "string") setActiveTurnId(payload.turnId);
          refresh((value) => value + 1);
        } else if (kind === "status") {
          const step = typeof payload.step === "number" ? payload.step : 1;
          const maxSteps = typeof payload.maxSteps === "number" ? payload.maxSteps : 3;
          const label = typeof payload.label === "string" ? payload.label : t.chat.processing;
          setAgentStatus({ step, maxSteps, label });
        } else if (kind === "degraded") {
          if (typeof payload.title === "string" && activeThreadId) {
            const nextTitle = payload.title;
            setThreads((current) => current.map((thread) => thread.id === activeThreadId ? { ...thread, title: nextTitle } : thread));
          }
          if (typeof payload.notice === "string") setNotice(payload.notice);
          refresh((value) => value + 1);
        } else if (kind === "done") {
          if (typeof payload.title === "string" && activeThreadId) {
            const nextTitle = payload.title;
            setThreads((current) => current.map((thread) => thread.id === activeThreadId ? { ...thread, title: nextTitle } : thread));
          }
          refresh((value) => value + 1);
        } else if (kind === "error") {
          streamError = typeof payload.error === "string" ? payload.error : t.chat.completeError;
          refresh((value) => value + 1);
        }
      };

      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) {
            buffer += decoder.decode();
            const final = parseSseChunk(buffer + "\n\n");
            for (const ev of final.events) handleEvent(ev);
            break;
          }
          buffer += decoder.decode(value, { stream: true });
          const parsed = parseSseChunk(buffer);
          buffer = parsed.rest;
          for (const ev of parsed.events) handleEvent(ev);
        }
      } finally {
        reader.releaseLock();
      }
      if (streamError) setError(streamError);
    } catch (failure) {
      if (failure instanceof Error && failure.name === "AbortError") return;
      setError(failure instanceof Error ? failure.message : t.chat.sendError);
    } finally {
      if (streamAbort.current === controller) streamAbort.current = null;
      setSending(false);
      setAgentStatus(null);
      setActiveTurnId(null);
    }
  }

  function musicQueued(turnId: string, jobId: string) {
    setTurns((rows) => rows.map((row) => row.id === turnId ? { ...row, music_job_id: jobId } : row));
    refresh((value) => value + 1);
  }

  return {
    threads, selected, turns, jobs, music, prompt, setPrompt,
    error, notice, sending, activeTurnId, agentStatus, deleting, loading,
    choose, removeThread, send, musicQueued,
  };
}
