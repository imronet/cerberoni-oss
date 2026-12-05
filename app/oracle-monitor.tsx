"use client";

import { ChartNoAxesCombined, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { isStepUpRequiredError } from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import { useI18n } from "./i18n-provider";

type UsageRow = {
  module: string; operation: string; model: string; email: string | null;
  requests: number; errors: number; limited: number; unreported: number; unrated: number;
  input: number; output: number; thinking: number; searches: number; cost: number;
};
type Report = { configured: boolean; budget: number | null; rows: UsageRow[] };

export default function OracleMonitor({ onStepUpRequired }: { onStepUpRequired?: () => Promise<void> }) {
  const { intlLocale, t } = useI18n();
  const number = new Intl.NumberFormat(intlLocale);
  const usd = new Intl.NumberFormat(intlLocale, { style: "currency", currency: "USD", currencyDisplay: "code" });
  const operations: Record<string, string> = t.oracle.operations;
  const [report, setReport] = useState<Report>();
  const [draft, setDraft] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const { data, error } = await getSupabase().rpc("admin_oracle_usage");
      if (isStepUpRequiredError(error)) {
        await onStepUpRequired?.();
        return;
      }
      if (error?.code === "PGRST202") {
        setError(t.oracle.migrationError);
        return;
      }
      if (error) throw error;
      const next = data as Report;
      setReport(next);
      setDraft(next.budget === null ? "" : String(next.budget));
    } catch { setError(t.oracle.loadError); }
    finally { setLoading(false); }
  }, [onStepUpRequired, t.oracle.loadError, t.oracle.migrationError]);

  useEffect(() => { void load(); }, [load]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      const { error } = await getSupabase().rpc("admin_oracle_budget", { p_usd: draft ? Number(draft) : null });
      if (isStepUpRequiredError(error)) {
        await onStepUpRequired?.();
        return;
      }
      if (error) throw error;
      await load();
    } catch { setError(t.oracle.saveBudgetError); }
    finally { setSaving(false); }
  }

  const rows = report?.rows ?? [];
  const sum = (key: "requests" | "errors" | "limited" | "input" | "output" | "thinking" | "searches" | "cost" | "unrated" | "unreported") =>
    rows.reduce((total, row) => total + row[key], 0);
  const modules = new Map<string, { cost: number; tokens: number; requests: number }>();
  for (const row of rows) {
    const moduleEntry = modules.get(row.module) ?? { cost: 0, tokens: 0, requests: 0 };
    moduleEntry.cost += row.cost;
    moduleEntry.tokens += row.input + row.output + row.thinking;
    moduleEntry.requests += row.requests;
    modules.set(row.module, moduleEntry);
  }
  const cost = sum("cost");
  const tokens = sum("input") + sum("output") + sum("thinking");
  const incomplete = sum("unrated") > 0;
  const budget = report?.budget;

  return <section className="card oracle-monitor" aria-labelledby="oracle-monitor-title">
    <header className="oracle-monitor-heading">
      <div><p className="oracle-monitor-kicker">THE THRONE / THE ORACLE</p>
        <h2 id="oracle-monitor-title">AI Monitor</h2><p className="muted">{t.oracle.subtitle}</p></div>
      <ChartNoAxesCombined size={22} aria-hidden />
      <button type="button" className="icon-button outline" disabled={loading || saving} aria-label={t.oracle.refreshLabel}
        onClick={() => { void load(); }}><RefreshCw size={16} aria-hidden /></button>
    </header>
    {error && <p className="error" role="alert">{error}</p>}
    {loading && !report && <p className="muted" role="status">{t.oracle.loading}</p>}
    {report && <>
      <div className="oracle-monitor-summary">
        <div><small>{t.oracle.estimatedCost}</small><strong>{incomplete ? "≥ " : ""}{usd.format(cost)}</strong></div>
        <div><small>{t.oracle.remainingBudget}</small><strong>{budget == null ? t.oracle.undefinedBudget : incomplete ? t.oracle.toEstimate : usd.format(budget - cost)}</strong></div>
      </div>
      {budget != null && !incomplete && <progress aria-label={t.oracle.budgetProgressLabel} value={Math.min(cost, budget)} max={budget || 1} />}
      {budget != null && !incomplete && <p className={cost >= budget ? "low-space" : "muted"}>
        {cost >= budget ? t.oracle.budgetReached : t.oracle.withinBudget}
      </p>}
      {incomplete && <p className="muted">{t.oracle.unratedHint}</p>}
      <dl className="oracle-monitor-tokens">
        <div><dt>{t.oracle.input}</dt><dd>{number.format(sum("input"))}</dd></div>
        <div><dt>{t.oracle.output}</dt><dd>{number.format(sum("output"))}</dd></div>
        <div><dt>{t.oracle.thinking}</dt><dd>{number.format(sum("thinking"))}</dd></div>
      </dl>
      <p className="muted oracle-monitor-counts">{fmt(t.oracle.countsSummary, {
        requests: number.format(sum("requests")),
        searches: number.format(sum("searches")),
        errors: number.format(sum("errors")),
        limited: number.format(sum("limited")),
      })}</p>
      {sum("unreported") > 0 && <p className="muted">{fmt(t.oracle.unreportedHint, { count: number.format(sum("unreported")) })}</p>}
      {modules.size > 0 && <ul className="oracle-monitor-modules">
        {[...modules].map(([name, totals]) => <li key={name}>
          <div><strong>{name}</strong><span>{usd.format(totals.cost)} · {number.format(totals.tokens)} tokens</span></div>
          <progress aria-label={fmt(t.oracle.moduleUsageLabel, { name })} value={cost ? totals.cost : totals.tokens} max={(cost || tokens) || 1} />
          <small>{fmt(t.oracle.requestsCount, { count: number.format(totals.requests) })}</small>
        </li>)}
      </ul>}
      {!rows.length && <p className="muted">{report.configured ? t.oracle.noCallsYet : t.oracle.missingVercelLink}</p>}
      {rows.length > 0 && <details className="oracle-monitor-details">
        <summary>{t.oracle.detailsSummary}</summary>
        <ul className="workspace-list">{rows.map((row) => <li key={JSON.stringify([row.email, row.model, row.operation])}>
          <div className="workspace-list-name"><strong>{operations[row.operation] ?? row.operation} · {row.model}</strong>
            <small>{row.email ?? t.oracle.deletedAccount} · {fmt(t.oracle.requestsCount, { count: number.format(row.requests) })} · {number.format(row.input + row.output + row.thinking)} tokens</small></div>
        </li>)}</ul>
      </details>}
      <form className="oracle-monitor-budget" onSubmit={save}>
        <label htmlFor="oracle-budget">{t.oracle.budgetLabel}</label>
        <div><input id="oracle-budget" type="number" min="0" max="1000000" step="0.01" placeholder={t.oracle.noBudgetPlaceholder}
          value={draft} onChange={(event) => setDraft(event.target.value)} />
          <button className="secondary compact" disabled={loading || saving}>{t.common.save}</button></div>
      </form>
      <p className="oracle-monitor-motto" lang="en">The Oracle demands tribute. Not too much, though.</p>
    </>}
  </section>;
}
