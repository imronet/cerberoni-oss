"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { getSupabase } from "@/lib/supabase";
import { readAccess, type Access } from "@/lib/access";
import { useI18n } from "./i18n-provider";

export default function AccessGate({ session, children }: { session: Session; children: (access: Access) => ReactNode }) {
  const { t } = useI18n();
  const [access, setAccess] = useState<Access | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const signOut = useCallback(async () => {
    const { error } = await getSupabase().auth.signOut();
    if (error) setError(t.auth.signOutError);
  }, [t.auth.signOutError]);

  // Refresh visible controls after permission changes. Supabase still enforces every operation.
  useEffect(() => {
    let active = true;
    let reading = false;
    async function load() {
      if (reading) return;
      reading = true;
      try {
        const { data, error } = await getSupabase().rpc("my_access");
        if (error) throw error;
        const next = readAccess(data);
        if (active) { setAccess(next); setError(null); }
      } catch {
        if (active) { setAccess(null); setError(t.auth.accessCheckFailed); }
      } finally { reading = false; }
    }
    void load();
    const timer = setInterval(() => { if (document.visibilityState === "visible") void load(); }, 30000);
    const visible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [session.user.id, session.access_token, refresh, t.auth.accessCheckFailed]);

  if (access?.allowed) return children(access);
  return <div className="login-shell"><section className="card login">
    <h1>{error ? t.auth.accessErrorTitle : access ? t.auth.restrictedAccessTitle : t.auth.checkingAccessTitle}</h1>
    {error ? <p className="error" role="alert">{error}</p> : access ? <p>{t.auth.restrictedAccessHint}</p> : <p role="status">{t.auth.checkingAccessHint}</p>}
    <p className="muted">{session.user.email}</p>
    <button className="secondary" onClick={() => setRefresh((value) => value + 1)}>{t.auth.checkAgain}</button>
    <button className="secondary" onClick={() => { void signOut(); }}>{t.auth.switchAccount}</button>
  </section></div>;
}
