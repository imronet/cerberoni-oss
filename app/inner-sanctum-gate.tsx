"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Check, Copy, KeyRound, ShieldCheck } from "lucide-react";
import { fmt } from "@/lib/i18n";
import {
  isValidTotpCode,
  normalizeTotpCode,
  resolveMfaPhase,
  safeTotpQr,
  type MfaFactorSummary,
  type MfaPhase,
} from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";

type Enrollment = {
  factorId: string;
  qrCode: string | null;
  secret: string;
};

export type InnerSanctumContext = {
  factors: MfaFactorSummary[];
  refresh: () => Promise<void>;
  unenroll: (factorId: string) => Promise<void>;
  busy: boolean;
};

// Gate Inner Sanctum panels behind Supabase Auth TOTP (AAL2). SQL enforces AAL2 on every RPC.
export default function InnerSanctumGate({ children }: { children: (mfa: InnerSanctumContext) => ReactNode }) {
  const { t } = useI18n();
  const [phase, setPhase] = useState<MfaPhase | "loading">("loading");
  const [factors, setFactors] = useState<MfaFactorSummary[]>([]);
  const [selectedFactor, setSelectedFactor] = useState("");
  const [enrollment, setEnrollment] = useState<Enrollment | null>(null);
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const refresh = useCallback(async () => {
    setError("");
    try {
      const auth = getSupabase().auth;
      const [aalRes, factorsRes] = await Promise.all([
        auth.mfa.getAuthenticatorAssuranceLevel(),
        auth.mfa.listFactors(),
      ]);
      if (aalRes.error) throw aalRes.error;
      if (factorsRes.error) throw factorsRes.error;
      const verified: MfaFactorSummary[] = (factorsRes.data.totp ?? [])
        .filter((factor) => factor.status === "verified")
        .map((factor) => ({
          id: factor.id,
          friendlyName: factor.friendly_name ?? null,
          status: factor.status,
          createdAt: factor.created_at,
        }));
      setFactors(verified);
      setSelectedFactor((current) => verified.some((item) => item.id === current) ? current : verified[0]?.id ?? "");
      const nextPhase = resolveMfaPhase(aalRes.data.currentLevel, verified.length);
      setPhase(nextPhase);
      if (nextPhase === "verified") setEnrollment(null);
    } catch {
      setError(t.mfa.statusError);
      setPhase((current) => current === "loading" ? "challenge" : current);
    }
  }, [t.mfa.statusError]);

  useEffect(() => { void refresh(); }, [refresh]);

  async function startEnrollment() {
    if (busy) return;
    setBusy(true);
    setError("");
    setCode("");
    setCopied(false);
    try {
      const auth = getSupabase().auth;
      const existing = await auth.mfa.listFactors();
      if (existing.error) throw existing.error;
      for (const factor of existing.data.all ?? []) {
        if (factor.factor_type === "totp" && factor.status === "unverified") {
          await auth.mfa.unenroll({ factorId: factor.id });
        }
      }
      const { data, error: enrollError } = await auth.mfa.enroll({
        factorType: "totp",
        friendlyName: "CERBERONI",
      });
      if (enrollError || !data) throw enrollError ?? new Error();
      setEnrollment({
        factorId: data.id,
        qrCode: safeTotpQr(data.totp.qr_code),
        secret: data.totp.secret,
      });
    } catch {
      setError(t.mfa.enrollError);
    } finally {
      setBusy(false);
    }
  }

  async function cancelEnrollment() {
    if (!enrollment || busy) return;
    setBusy(true);
    setError("");
    try {
      await getSupabase().auth.mfa.unenroll({ factorId: enrollment.factorId });
    } catch { /* Clean up best effort; next enroll also clears stale unverified factors. */ }
    finally {
      setEnrollment(null);
      setCode("");
      setCopied(false);
      setBusy(false);
    }
  }

  async function verifyFactor(factorId: string, rawCode: string) {
    const clean = normalizeTotpCode(rawCode);
    if (!factorId || !isValidTotpCode(clean) || busy) return;
    setBusy(true);
    setError("");
    try {
      const auth = getSupabase().auth;
      const challenge = await auth.mfa.challenge({ factorId });
      if (challenge.error || !challenge.data) throw challenge.error ?? new Error();
      const verified = await auth.mfa.verify({
        factorId,
        challengeId: challenge.data.id,
        code: clean,
      });
      if (verified.error) throw verified.error;
      setCode("");
      setEnrollment(null);
      await refresh();
    } catch {
      setError(t.mfa.wrongCode);
    } finally {
      setBusy(false);
    }
  }

  const unenroll = useCallback(async (factorId: string) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const auth = getSupabase().auth;
      const { error: removeError } = await auth.mfa.unenroll({ factorId });
      if (removeError) throw removeError;
      await auth.refreshSession();
      await refresh();
    } catch {
      setError(t.mfa.removeError);
    } finally {
      setBusy(false);
    }
  }, [busy, refresh, t.mfa.removeError]);

  const mfaContext = useMemo<InnerSanctumContext>(
    () => ({ factors, refresh, unenroll, busy }),
    [factors, refresh, unenroll, busy],
  );

  async function copySecret(secret: string) {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      setError(t.mfa.copyError);
    }
  }

  function handleEnrollSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (enrollment) void verifyFactor(enrollment.factorId, code);
  }

  function handleChallengeSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = selectedFactor || factors[0]?.id || "";
    if (target) void verifyFactor(target, code);
  }

  if (phase === "loading") {
    return <section className="card mfa-card" aria-labelledby="mfa-heading">
      <div className="mfa-heading">
        <div>
          <p className="oracle-monitor-kicker">THE INNER SANCTUM / AAL2</p>
          <h2 id="mfa-heading">2FA</h2>
        </div>
      </div>
      <p className="muted" role="status">{t.mfa.checking}</p>
    </section>;
  }

  if (phase === "verified") {
    return <>
      {error && <p className="error notice" role="alert">{error}</p>}
      {children(mfaContext)}
    </>;
  }

  if (phase === "enroll") {
    return <section className="card mfa-card" aria-labelledby="mfa-heading">
      <header className="mfa-heading">
        <div>
          <p className="oracle-monitor-kicker">THE INNER SANCTUM / AAL2</p>
          <h2 id="mfa-heading">{t.mfa.enableTitle}</h2>
        </div>
        <KeyRound size={20} aria-hidden />
      </header>
      <p className="muted">{t.mfa.enableDesc}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {!enrollment ? <div className="admin-actions">
        <button type="button" disabled={busy} onClick={() => { void startEnrollment(); }}>
          {busy ? t.mfa.preparingCode : t.mfa.setupAuth}
        </button>
      </div> : <form className="mfa-form" onSubmit={handleEnrollSubmit}>
        <p className="muted">{t.mfa.step1Scan}</p>
        {enrollment.qrCode && <div className="mfa-qr-frame">
          <img src={enrollment.qrCode} alt={t.mfa.qrAlt} width={184} height={184} />
        </div>}
        <div className="mfa-secret-row">
          <code className="mfa-secret">{enrollment.secret}</code>
          <button type="button" className="secondary compact" onClick={() => { void copySecret(enrollment.secret); }}>
            {copied ? <><Check size={14} aria-hidden /> {t.mfa.copied}</> : <><Copy size={14} aria-hidden /> {t.mfa.copyKey}</>}
          </button>
        </div>
        <label htmlFor="mfa-enroll-code">{t.mfa.step2Code}</label>
        <input id="mfa-enroll-code" className="mfa-code-input" type="text" inputMode="numeric"
          autoComplete="one-time-code" placeholder="000 000" maxLength={8} required disabled={busy}
          value={code} onChange={(event) => setCode(event.target.value)} />
        <div className="admin-actions">
          <button type="submit" disabled={busy || !isValidTotpCode(code)}>
            {busy ? t.mfa.verifying : t.mfa.verifyAndEnable}
          </button>
          <button type="button" className="secondary" disabled={busy} onClick={() => { void cancelEnrollment(); }}>
            {t.common.cancel}
          </button>
        </div>
      </form>}
    </section>;
  }

  return <section className="card mfa-card" aria-labelledby="mfa-heading">
    <header className="mfa-heading">
      <div>
        <p className="oracle-monitor-kicker">THE INNER SANCTUM / AAL2</p>
        <h2 id="mfa-heading">{t.mfa.confirmTitle}</h2>
      </div>
      <KeyRound size={20} aria-hidden />
    </header>
    <p className="muted">{t.mfa.confirmDesc}</p>
    {error && <p className="error" role="alert">{error}</p>}
    {factors.length > 0 ? <form className="mfa-form" onSubmit={handleChallengeSubmit}>
      {factors.length > 1 && <>
        <label htmlFor="mfa-factor-select">{t.mfa.authenticatorLabel}</label>
        <select id="mfa-factor-select" value={selectedFactor} disabled={busy}
          onChange={(event) => setSelectedFactor(event.target.value)}>
          {factors.map((factor) => <option key={factor.id} value={factor.id}>
            {factor.friendlyName || t.mfa.totpFallback}
          </option>)}
        </select>
      </>}
      <label htmlFor="mfa-challenge-code">{t.mfa.codeLabel}</label>
      <input id="mfa-challenge-code" className="mfa-code-input" type="text" inputMode="numeric"
        autoComplete="one-time-code" placeholder="000 000" maxLength={8} required disabled={busy}
        value={code} onChange={(event) => setCode(event.target.value)} />
      <div className="admin-actions">
        <button type="submit" disabled={busy || !isValidTotpCode(code)}>
          {busy ? t.mfa.verifying : t.mfa.unlockThrone}
        </button>
      </div>
    </form> : <div className="admin-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => { void refresh(); }}>
        {t.common.retry}
      </button>
    </div>}
  </section>;
}

export function InnerSanctumSecurityCard({ mfa }: { mfa: InnerSanctumContext }) {
  const { intlLocale, t } = useI18n();
  const createdFormat = new Intl.DateTimeFormat(intlLocale, { dateStyle: "medium" });
  async function remove(factor: MfaFactorSummary) {
    if (mfa.busy) return;
    if (!window.confirm(t.mfa.removeConfirm)) return;
    await mfa.unenroll(factor.id);
  }

  return <section className="card mfa-status-card" aria-labelledby="mfa-status-title">
    <header className="mfa-heading">
      <div>
        <p className="oracle-monitor-kicker">THE INNER SANCTUM / AAL2</p>
        <h2 id="mfa-status-title">2FA</h2>
        <p className="muted">{t.mfa.verifiedDesc}</p>
      </div>
      <ShieldCheck size={22} aria-hidden />
    </header>
    <ul className="mfa-factor-list">
      {mfa.factors.map((factor) => <li key={factor.id}>
        <div>
          <strong>{factor.friendlyName || t.mfa.totpFallback}</strong>
          <p className="muted">{fmt(t.mfa.activeSince, { date: createdFormat.format(new Date(factor.createdAt)) })}</p>
        </div>
        <button type="button" className="secondary compact" disabled={mfa.busy} onClick={() => { void remove(factor); }}>
          {t.common.remove}
        </button>
      </li>)}
    </ul>
  </section>;
}
