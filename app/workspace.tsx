"use client";

import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { ArrowRight, SquarePen } from "lucide-react";
import type { Session } from "@supabase/supabase-js";
import { getSupabase, type Job, type JobType } from "@/lib/supabase";
import { JOB_COLUMNS, isActive, queueError, resolveLatestDiskReading } from "@/lib/jobs";
import { can, canSubmit, type Access } from "@/lib/access";
import { BRAND } from "@/lib/branding";
import { fmt } from "@/lib/i18n";
import { MEDIA_VIEWS, SECTIONS, SETTINGS_TABS, TREASURY_VIEWS, sectionForPath, settingsTabForPath, type Section } from "@/lib/workspace-navigation";
import ActivityPanel from "./activity-panel";
import AccessGate from "./access-gate";
import { Brand } from "./brand";
import ChatPanel, { ChatHistory } from "./chat-panel";
import { useI18n } from "./i18n-provider";
import MediaPanel from "./media-panel";
import MusicPanel from "./music-panel";
import SettingsPanel from "./settings-panel";
import WorkspaceShell from "./sidebar";
import { useAccountProfile } from "./account-profile";
import TreasuryPanel from "./treasury/treasury-panel";
import { useChat } from "./use-chat";

function message(error: unknown, fallback: string): string {
  return error instanceof Error ? error.message : fallback;
}

// PKCE starts in this browser; the link also covers a redirect that Safari delayed.
function Login() {
  const { t } = useI18n();
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [googleUrl, setGoogleUrl] = useState<string | null>(null);
  const attempt = useRef(0);
  const timeout = useRef<number | undefined>(undefined);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const hash = new URLSearchParams(window.location.hash.slice(1));
    if (params.has("error") || hash.has("error")) {
      setError(t.auth.googleUnauthorized);
      window.history.replaceState(null, "", "/");
    }
    function onPageShow(event: PageTransitionEvent) {
      if (!event.persisted) return;
      attempt.current++;
      window.clearTimeout(timeout.current);
      setGoogleUrl(null);
      setBusy(false);
    }
    window.addEventListener("pageshow", onPageShow);
    return () => {
      attempt.current++;
      window.clearTimeout(timeout.current);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [t.auth.googleUnauthorized]);

  async function signIn() {
    if (busy) return;
    const current = ++attempt.current;
    setBusy(true); setError(null);
    timeout.current = window.setTimeout(() => {
      if (attempt.current !== current) return;
      attempt.current++;
      setBusy(false);
      setError(t.auth.loginTimeout);
    }, 10000);
    try {
      const { data, error } = await getSupabase().auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: window.location.origin + "/", skipBrowserRedirect: true, queryParams: { prompt: "select_account" } },
      });
      if (attempt.current !== current) return;
      if (error || !data.url) throw new Error(t.auth.googleOpenError);
      setGoogleUrl(data.url);
      window.location.assign(data.url);
    } catch {
      if (attempt.current === current) setError(t.auth.googleOpenError);
    } finally {
      if (attempt.current === current) {
        window.clearTimeout(timeout.current);
        setBusy(false);
      }
    }
  }

  return <div className="login-shell">
    <Brand />
    <section className="card login">
      <h1>{fmt(t.auth.signInTitle, { brand: BRAND.name })}</h1>
      <p className="muted">{t.auth.signInHint}</p>
      {googleUrl ? <a className="oauth-link" href={googleUrl}>{t.auth.openGoogle}<ArrowRight size={16} aria-hidden /></a> :
        <button disabled={busy} onClick={() => { void signIn(); }}>
          {busy ? t.auth.openingGoogle : t.auth.continueGoogle}<ArrowRight size={16} aria-hidden />
        </button>}
      {error && <p className="error" role="alert">{error}</p>}
    </section>
  </div>;
}

function Dashboard({ session, access }: { session: Session; access: Access }) {
  const { t } = useI18n();
  const accountProfile = useAccountProfile(session.user.id);
  const supabase = getSupabase();
  const canSearch = can(access, "seerr", "search");
  const canLibrary = canSearch || can(access, "radarr", "read") || can(access, "sonarr", "read");
  const canMusic = can(access, "apple_music", "download");
  const [jobs, setJobs] = useState<Job[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  const [chatReady, setChatReady] = useState(false);
  useEffect(() => {
    if (!canSearch) return;
    let active = true;
    async function check() {
      try {
        const [config, database] = await Promise.all([
          fetch("/api/chat", { cache: "no-store" }).then((response) => response.json()),
          supabase.from("chat_threads").select("id").limit(1),
        ]);
        if (active) setChatReady(config.configured === true && !database.error);
      } catch { if (active) setChatReady(false); }
    }
    void check();
    return () => { active = false; };
  }, [canSearch, supabase]);
  const startOptions: Section[] = [...(canSearch && chatReady ? ["chat" as const] : []), ...(canSearch || canLibrary ? ["media" as const] : []), ...(canMusic ? ["music" as const] : []), "activity"];
  const sections: Section[] = [...startOptions, ...(access.is_admin ? ["treasury" as const] : []), "settings"];
  const [startup, setStartup] = useState<Section | "auto">("auto");
  const preferenceKey = `cerberoni:home:${session.user.id}`;
  useEffect(() => {
    try {
      const stored = localStorage.getItem(preferenceKey);
      if (stored === "chat" || stored === "media" || stored === "music" || stored === "activity") setStartup(stored);
    } catch { /* Preferences are optional. */ }
  }, [preferenceKey]);
  function saveStartup(page: Section | "auto") {
    setStartup(page);
    try { localStorage.setItem(preferenceKey, page); } catch { /* Apply for the current session. */ }
  }
  const requested = sectionForPath(pathname);
  const section = requested && sections.includes(requested) ? requested : startup !== "auto" && startOptions.includes(startup) ? startup : startOptions[0];
  const mediaViews: (keyof typeof MEDIA_VIEWS)[] = [...(canSearch ? ["explore" as const] : []), ...(canLibrary ? ["library" as const] : [])];
  const view = canLibrary && (!canSearch || pathname === MEDIA_VIEWS.library.path) ? "library" : "explore";
  const treasuryViews: (keyof typeof TREASURY_VIEWS)[] = access.is_admin ? ["vault", "ledger", "memory"] : [];
  const treasuryView: keyof typeof TREASURY_VIEWS =
    pathname === TREASURY_VIEWS.memory.path
      ? "memory"
      : pathname === TREASURY_VIEWS.ledger.path
        ? "ledger"
        : "vault";
  const showChat = canSearch && chatReady;
  const chat = useChat(showChat, section === "chat");
  const [searchId, setSearchId] = useState<string | null>(null);
  const sending = useRef(false);
  const generation = useRef(0);
  const searchIdRef = useRef(searchId);
  const knownDone = useRef<Set<string> | null>(null);
  const [lastDonePerf, setLastDonePerf] = useState<number | null>(null);
  searchIdRef.current = searchId;

  // A slower poll can finish after a new request; only the newest load updates the list.
  const loadJobs = useCallback(async () => {
    const current = ++generation.current;
    try {
      const { data, error } = await supabase.from("jobs").select(JOB_COLUMNS)
        .eq("user_id", session.user.id).order("created_at", { ascending: false }).limit(30);
      if (error) throw new Error(t.auth.historyUpdateError);
      const rows = (data ?? []) as Job[];
      const activeId = searchIdRef.current;
      if (activeId && !rows.some((job) => job.id === activeId)) {
        const { data: active, error: activeError } = await supabase.from("jobs").select(JOB_COLUMNS)
          .eq("user_id", session.user.id).eq("id", activeId).maybeSingle();
        if (activeError) throw new Error(t.auth.activeSearchError);
        if (active) rows.push(active as Job);
      }
      if (generation.current === current) {
        const doneIds = rows.filter((job) => job.status === "done").map((job) => job.id);
        if (knownDone.current === null) {
          knownDone.current = new Set(doneIds);
        } else {
          let observedNew = false;
          for (const id of doneIds) {
            if (!knownDone.current.has(id)) {
              knownDone.current.add(id);
              observedNew = true;
            }
          }
          if (observedNew) setLastDonePerf(performance.now());
        }
        setJobs(rows);
      }
    } catch (error) { if (generation.current === current) setError(message(error, t.common.connectError)); }
  }, [supabase, session.user.id, t.auth.activeSearchError, t.auth.historyUpdateError, t.common.connectError]);

  useEffect(() => {
    void loadJobs();
    const channel = supabase.channel(`jobs-${session.user.id}`)
      .on("postgres_changes", { event: "*", schema: "public", table: "jobs", filter: `user_id=eq.${session.user.id}` }, () => { void loadJobs(); })
      .subscribe();
    const onVisible = () => { if (document.visibilityState === "visible") void loadJobs(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => { generation.current++; document.removeEventListener("visibilitychange", onVisible); void supabase.removeChannel(channel); };
  }, [supabase, session.user.id, loadJobs]);

  const hasActiveJobs = jobs.some(isActive);
  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === "visible") void loadJobs(); }, hasActiveJobs ? 5000 : 30000);
    return () => clearInterval(timer);
  }, [hasActiveJobs, loadJobs]);

  // Client checks keep the form responsive; the database owns validation and quotas.
  async function createJob(type: JobType, payload: Record<string, unknown>): Promise<Job | null> {
    if (!canSubmit(access, type, payload)) {
      setError(t.auth.noPermission);
      return null;
    }
    if (sending.current) return null;
    sending.current = true;
    setBusy(true); setError(null); setNotice(null);
    try {
      const { data, error } = await supabase.from("jobs")
        .insert({ user_id: session.user.id, type, payload }).select(JOB_COLUMNS).single();
      if (error) throw new Error(queueError(error, t.auth.submitConfirmError));
      const job = data as Job;
      generation.current++;
      setJobs((previous) => [job, ...previous.filter((item) => item.id !== job.id)]);
      if (type === "request_media") setNotice(t.auth.requestSentNotice);
      return job;
    } catch (error) { setError(message(error, t.common.connectError)); return null; }
    finally { sending.current = false; setBusy(false); }
  }

  const searchJob = jobs.find((job) => job.id === searchId);
  const diskReading = resolveLatestDiskReading(jobs);
  const diskBusy = jobs.some((job) => job.type === "disk_status" && isActive(job));

  async function signOut() {
    try { const { error } = await supabase.auth.signOut(); if (error) throw error; }
    catch { setError(t.auth.signOutError); }
  }

  const canDisk = can(access, "server", "read");
  const disk = canDisk ? {
    free: diskReading?.free,
    total: diskReading?.total,
    busy: busy || diskBusy,
    updated: diskReading?.updated,
    refresh: () => { void createJob("disk_status", {}); },
  } : undefined;

  const nowWall = Date.now();
  const observedAwake = lastDonePerf !== null && performance.now() - lastDonePerf < 120000;
  const recentWallAwake = jobs.some((job) => {
    if (job.status !== "done" || !job.finished_at) return false;
    const age = nowWall - Date.parse(job.finished_at);
    return age >= -60000 && age < 120000;
  });
  const serverAwake = !error && (observedAwake || recentWallAwake);
  const flow = section === "chat" || section === "music" || section === "media" || section === "activity" || section === "treasury";
  const currentSettingsTab = settingsTabForPath(pathname, { canCinema: canSearch, canMusic, isAdmin: access.is_admin });
  const settingsSubName = currentSettingsTab === SETTINGS_TABS.general
    ? t.nav.settingsTabs.general
    : currentSettingsTab === SETTINGS_TABS.telegram
      ? t.nav.settingsTabs.telegram
      : currentSettingsTab === SETTINGS_TABS.cinema
        ? t.nav.settingsTabs.cinema
        : currentSettingsTab === SETTINGS_TABS.muse
          ? t.nav.settingsTabs.muse
          : t.nav.settingsTabs.admin;
  const subSection = section === "media"
    ? t.nav.mediaViews[view]
    : section === "treasury"
      ? t.nav.treasuryViews[treasuryView]
      : section === "settings"
        ? settingsSubName
        : undefined;
  return <WorkspaceShell section={section} subSection={subSection} sections={sections} email={session.user.email}
    accountProfile={accountProfile.profile} signOut={() => { void signOut(); }}
    disk={disk} serverAwake={serverAwake} canAdmin={access.is_admin} flow={flow} mediaViews={mediaViews} mediaView={view}
    treasuryViews={treasuryViews} treasuryView={treasuryView}
    headerAction={section === "chat" && <button className="secondary new-chat" disabled={chat.sending || chat.deleting} onClick={() => chat.choose(null)}>
      <SquarePen size={16} aria-hidden /> {t.chat.newChat}
    </button>}
    history={showChat ? (closeDrawer) => <ChatHistory chat={chat} current={section === "chat"} onChoose={(id) => {
      chat.choose(id);
      if (section !== "chat") router.push(SECTIONS.chat.path);
      closeDrawer();
    }} /> : undefined}>
    {error && <p className="notice error" role="alert">{error}</p>}
    {notice && <p className="notice" role="status">{notice} <Link className="text-link" href="/actividad">{t.common.viewActivity}</Link></p>}
    {mediaViews.length > 0 && <MediaPanel visible={section === "media"} view={view} searchJob={searchJob} jobs={jobs}
      userId={session.user.id} busy={busy} createJob={createJob} access={access} onSearch={setSearchId} />}
    {canMusic && <Suspense fallback={null}><MusicPanel visible={section === "music"} /></Suspense>}
    {showChat && <ChatPanel visible={section === "chat"} chat={chat} userId={session.user.id}
      owner={access.is_admin} disk={canDisk ? diskReading : null}
      canMusic={canMusic} canCinema={can(access, "seerr", "search")} canRequest={can(access, "seerr", "request")}
      jobs={jobs} busy={busy} createJob={createJob} />}
    {section === "activity" && <ActivityPanel userId={session.user.id} canMusic={canMusic} />}
    {access.is_admin && section === "treasury" && (
      <TreasuryPanel
        view={treasuryView}
        ownerDisplayNames={[
          accountProfile.profile.displayName,
          typeof session.user.user_metadata?.full_name === "string" ? session.user.user_metadata.full_name : null,
          typeof session.user.user_metadata?.name === "string" ? session.user.user_metadata.name : null,
        ]}
      />
    )}
    {section === "settings" && <SettingsPanel email={session.user.email} userId={session.user.id}
      accountProfile={accountProfile} options={startOptions} startup={startup}
      onStartup={saveStartup} canCinema={can(access, "seerr", "search")} canMusic={canMusic} isAdmin={access.is_admin} pathname={pathname} />}
  </WorkspaceShell>;
}

// Resolve the session before mounting permission-gated panels.
export default function Workspace() {
  const { t } = useI18n();
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | undefined;
    try {
      const supabase = getSupabase();
      let authChanged = false;
      const { data } = supabase.auth.onAuthStateChange((_event, value) => {
        authChanged = true;
        if (active) { setSession(value); setReady(true); }
      });
      unsubscribe = () => data.subscription.unsubscribe();
      void supabase.auth.getSession().then(({ data, error }) => {
        if (!active) return;
        if (error) throw error;
        if (!authChanged) setSession(data.session);
        setReady(true);
      }).catch(() => { if (active) { setError(t.auth.sessionRestoreError); setReady(true); } });
    } catch (error) { setError(message(error, t.common.connectError)); setReady(true); }
    return () => { active = false; unsubscribe?.(); };
  }, [t.auth.sessionRestoreError, t.common.connectError]);

  if (error) return <main className="auth-page"><div className="card setup-error"><h1>{t.auth.setupErrorTitle}</h1><p className="error" role="alert">{error}</p></div></main>;
  if (!ready) return <main className="auth-page"><p className="empty" role="status">{t.common.loading}</p></main>;
  if (!session) return <main className="auth-page"><Login /></main>;
  return <AccessGate key={session.user.id} session={session}>{(access) => <Dashboard session={session} access={access} />}</AccessGate>;
}
