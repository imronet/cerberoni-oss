"use client";

import Link from "next/link";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Plus, ShieldCheck, Trash2 } from "lucide-react";
import { fmt } from "@/lib/i18n";
import { isStepUpRequiredError } from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";
import InnerSanctumGate, { InnerSanctumSecurityCard, type InnerSanctumContext } from "./inner-sanctum-gate";
import OracleMonitor from "./oracle-monitor";

type Account = { email: string; enabled: boolean; is_admin: boolean; permissions: string[] };
type Directory = { accounts: Account[]; operations: string[] };
type Counts = { media: number; music: number };
const newGuest = (): Account => ({ email: "", enabled: true, is_admin: false, permissions: [] });
const historyAges = [0, 1, 7, 30, 90, 180, 365] as const;

function AdminContent({ mfa }: { mfa: InnerSanctumContext }) {
  const { t } = useI18n();
  const names: Record<string, string> = t.admin.apps;
  const actions: Record<string, string> = t.admin.actions;
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [draft, setDraft] = useState<Account | null>(null);
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [accountMessage, setAccountMessage] = useState("");
  const [accountError, setAccountError] = useState("");
  const [days, setDays] = useState(7);
  const [preview, setPreview] = useState<Counts | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanMessage, setCleanMessage] = useState("");
  const [cleanError, setCleanError] = useState("");
  const accountsBusy = saving || removing !== null;

  const { refresh: refreshMfa } = mfa;

  const load = useCallback(async () => {
    const { data, error } = await getSupabase().rpc("admin_list_access");
    if (isStepUpRequiredError(error)) {
      await refreshMfa();
      return;
    }
    if (error) {
      setAccountError(t.admin.openError);
      return;
    }
    setDirectory(data as Directory);
  }, [refreshMfa, t.admin.openError]);

  useEffect(() => { void load(); }, [load]);

  function edit(account: Account | null) {
    setAccountError(""); setAccountMessage("");
    setEditing(Boolean(account)); setDraft(account ?? newGuest());
  }

  // Deleting from a library also requires read access to review the selection.
  function togglePermission(operation: string, checked: boolean) {
    setDraft((previous) => {
      if (!previous) return previous;
      const next = new Set(previous.permissions);
      const [app, verb] = operation.split("/");
      if (checked) {
        next.add(operation);
        if (verb === "delete" && directory?.operations.includes(`${app}/read`)) next.add(`${app}/read`);
      } else {
        next.delete(operation);
        if (verb === "read") next.delete(`${app}/delete`);
      }
      return { ...previous, permissions: [...next] };
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || accountsBusy) return;
    if (!editing && directory?.accounts.some((account) => account.email === draft.email.trim().toLowerCase())) {
      setAccountError(t.admin.accountExists);
      return;
    }
    setSaving(true); setAccountError(""); setAccountMessage("");
    try {
      const { error } = await getSupabase().rpc("admin_save_guest", {
        p_email: draft.email, p_enabled: draft.enabled, p_permissions: draft.permissions,
      });
      if (isStepUpRequiredError(error)) { await refreshMfa(); return; }
      if (error) throw error;
      setDraft(null); setAccountMessage(t.admin.accountSaved);
      await load();
    } catch { setAccountError(t.admin.saveError); }
    finally { setSaving(false); }
  }

  async function removeGuest(account: Account) {
    if (account.is_admin || accountsBusy ||
        !window.confirm(fmt(t.admin.removeConfirm, { email: account.email }))) return;
    setRemoving(account.email);
    setAccountError("");
    setAccountMessage("");
    try {
      const { data, error } = await getSupabase().rpc("admin_delete_guest", { p_email: account.email });
      if (isStepUpRequiredError(error)) { await refreshMfa(); return; }
      if (error?.code === "PGRST202") {
        setAccountError(t.admin.removeMigrationHint);
        return;
      }
      if (error) throw error;
      setDirectory((current) => current && { ...current, accounts: current.accounts.filter((entry) => entry.email !== account.email) });
      setDraft((current) => current?.email === account.email ? null : current);
      setAccountMessage(data === true ? t.admin.accountRemoved : t.admin.accountAlreadyRemoved);
    } catch { setAccountError(t.admin.removeError); }
    finally { setRemoving(null); }
  }

  // The same RPC previews the count and applies a bounded cleanup after confirmation.
  async function clean(confirm: boolean) {
    if (cleaning || (confirm && (!preview || !confirmed))) return;
    setCleaning(true); setCleanError(""); setCleanMessage("");
    try {
      const { data, error } = await getSupabase().rpc("admin_clean_history", { p_days: days, p_confirm: confirm });
      if (isStepUpRequiredError(error)) { await refreshMfa(); return; }
      if (error?.code === "22023" && days < 30) {
        setPreview(null);
        setCleanError(t.admin.filterMigrationHint);
        return;
      }
      if (error) throw error;
      const counts = data as Counts;
      if (confirm) {
        setPreview(null);
        setCleanMessage(fmt(t.admin.cleanedCount, { media: counts.media, music: counts.music }));
      } else setPreview(counts);
    } catch { setCleanError(t.admin.cleanError); setPreview(null); }
    finally { setCleaning(false); setConfirmed(false); }
  }

  const permissions = new Map<string, string[]>();
  for (const operation of directory?.operations ?? []) {
    const app = operation.split("/")[0];
    permissions.set(app, [...(permissions.get(app) ?? []), operation]);
  }

  return <section aria-labelledby="admin-accounts">
    <InnerSanctumSecurityCard mfa={mfa} />
    <OracleMonitor onStepUpRequired={refreshMfa} />
    <div className="section-heading"><div><h2 id="admin-accounts">{t.admin.authorizedAccounts}</h2><p className="muted">{t.admin.authorizedDesc}</p></div><button className="secondary" disabled={!directory || accountsBusy} onClick={() => edit(null)}><Plus size={16} /> {t.admin.addAccount}</button></div>
    {accountError && <p className="error notice" role="alert">{accountError}</p>}
    {accountMessage && <p className="notice" role="status">{accountMessage}</p>}
    {!directory && !accountError && <p className="empty" role="status">{t.admin.loadingAccounts}</p>}
    {directory && <ul className="card account-list">{directory.accounts.map((account) => <li key={account.email}>
      <div><strong className="account-email">{account.email}</strong><p className="muted">{account.is_admin ? t.admin.adminRole : account.enabled ? fmt(t.admin.permissionsCount, { count: account.permissions.length }) : t.admin.accessDisabled}</p></div>
      {account.is_admin ? <ShieldCheck size={19} aria-label={t.admin.protectedAdmin} /> : <div className="admin-actions account-actions">
        <button className="secondary compact" disabled={accountsBusy} onClick={() => edit(account)}>{t.common.edit}<span className="sr-only"> {account.email}</span></button>
        <button type="button" className="icon-button outline" disabled={accountsBusy}
          title={fmt(t.admin.removeTitle, { email: account.email })} aria-label={fmt(t.admin.removeTitle, { email: account.email })} onClick={() => { void removeGuest(account); }}>
          <Trash2 size={16} aria-hidden />
        </button>
      </div>}
    </li>)}</ul>}
    {draft && <form className="card admin-form" onSubmit={save}>
      <h2>{editing ? t.admin.editAccount : t.admin.addAccount}</h2>
      <label htmlFor="admin-email">{t.admin.googleEmail}</label>
      <input id="admin-email" type="email" value={draft.email} readOnly={editing} required maxLength={254} onChange={(event) => setDraft({ ...draft, email: event.target.value })} />
      <label className="check-line"><input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} /> {t.admin.allowAccess}</label>
      <div className="permission-grid">{[...permissions].map(([app, entries]) => <fieldset className="season-options" key={app}>
        <legend>{names[app] ?? app}</legend>
        {entries.map((operation) => <label key={operation}><input type="checkbox" checked={draft.permissions.includes(operation)} onChange={(event) => togglePermission(operation, event.target.checked)} />{actions[operation.split("/")[1]] ?? operation}</label>)}
      </fieldset>)}</div>
      <div className="admin-actions"><button disabled={accountsBusy}>{saving ? t.common.saving : t.admin.saveAccount}</button><button type="button" className="secondary" disabled={accountsBusy} onClick={() => setDraft(null)}>{t.common.cancel}</button></div>
    </form>}

    <div className="section-heading"><div><h2>{t.admin.cleanHistory}</h2><p className="muted">{t.admin.cleanHistoryDesc}</p></div>
      <Link className="text-link" href="/actividad">{t.common.viewMyActivity}</Link>
    </div>
    <div className="card admin-form">
      <p className="muted">{t.admin.cleanKeepHint}</p>
      <label htmlFor="cleanup-days">{t.admin.jobAge}</label>
      <div className="admin-actions"><select id="cleanup-days" disabled={cleaning} value={days} onChange={(event) => {
        setDays(Number(event.target.value)); setPreview(null); setConfirmed(false); setCleanMessage(""); setCleanError("");
      }}>
        {historyAges.map((day) => <option key={day} value={day}>
          {day === 0 ? t.admin.allDates : day === 1 ? t.admin.olderThanOneDay : fmt(t.admin.olderThanDays, { days: day })}
        </option>)}
      </select><button className="secondary" disabled={!directory || cleaning} onClick={() => { void clean(false); }}>{t.admin.checkDeletable}</button></div>
      {preview && <div className="cleanup-preview">
        <p role="status">{fmt(t.admin.previewCounts, { media: preview.media, music: preview.music })}</p>
        {preview.media + preview.music === 0 ? <p className="muted">
          {t.admin.nothingToDelete}{days !== 0 && t.admin.tryShorterPeriod}
        </p> : <>
          {Math.max(preview.media, preview.music) > 500 && <p className="muted">{t.admin.batchLimitHint}</p>}
          <label className="check-line"><input type="checkbox" checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} /> {t.admin.confirmIrreversible}</label>
          <button className="danger" disabled={!confirmed || cleaning} onClick={() => { void clean(true); }}><Trash2 size={16} /> {t.admin.deleteJobs}</button>
        </>}
      </div>}
      {cleanMessage && <p role="status">{cleanMessage}</p>}
      {cleanError && <p className="error" role="alert">{cleanError}</p>}
    </div>
  </section>;
}

export default function AdminPanel() {
  return <InnerSanctumGate>{(mfa) => <AdminContent mfa={mfa} />}</InnerSanctumGate>;
}
