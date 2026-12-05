"use client";

import { ChevronDown, KeyRound, RefreshCw, Smartphone } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { isStepUpRequiredError } from "@/lib/mfa";
import { formatRelativeRecency, type TelemetryTone } from "@/lib/relative-time";
import { getSupabase } from "@/lib/supabase";
import { sentinelCardHints, suggestCardAccount } from "@/lib/treasury/card-aliases";
import { tryParseStatementAmountMinor } from "@/lib/treasury/importers/parse-utils";
import {
  formatMinorCurrencyParts,
  isAssetAccount,
  TREASURY_EXPENSE_CATEGORIES,
  TREASURY_INCOME_CATEGORIES,
  type TreasuryAccountSummary,
} from "@/lib/treasury/ledger";
import { matchCategorizationRule, type TreasuryCategorizationRule } from "@/lib/treasury/recategorizer";
import type { MemoryOverviewPayload } from "@/lib/treasury/memory";
import { matchAlertToPendingOccurrence, type MemoryMatchCandidate } from "@/lib/treasury/memory-matching";
import { detectInternalTransferFromHints } from "@/lib/treasury/sentinel/email-parsers";
import {
  duplicateResolutions,
  type DuplicateResolution,
  type SentinelCoverage,
  type SentinelDevice,
  type SentinelDuplicate,
  type SentinelInbox,
  type SentinelInboxItem,
} from "@/lib/treasury/sentinel/types";
import { sentinelView, SENTINEL_PAGE_SIZE as pageSize, type SentinelTab } from "@/lib/treasury/sentinel/view";
import { useI18n } from "../i18n-provider";
import WorkspaceCard from "../workspace-card";

const apiPath = "/api/treasury/sentinel";
const deviceIngestPath = apiPath + "/device-ingest";
const modes = ["expense", "income", "transfer", "card_payment"] as const;
type Mode = (typeof modes)[number];

function isAal2Error(err: unknown): boolean {
  if (err instanceof Error && (err.message === "aal2_required" || err.message.includes("TREASURY_AAL2_REQUIRED"))) {
    return true;
  }
  if (err && typeof err === "object") {
    const record = err as { code?: string | null; message?: string | null };
    return (
      isStepUpRequiredError(record) ||
      record.code === "aal2_required" ||
      Boolean(record.message?.includes("TREASURY_AAL2_REQUIRED"))
    );
  }
  return false;
}

async function sentinelRequest<T>(path: string, method = "GET", payload?: unknown): Promise<T> {
  const { data } = await getSupabase().auth.getSession();
  if (!data.session) throw new Error("unauthenticated");
  const response = await fetch(apiPath + path, {
    method,
    cache: "no-store",
    headers: {
      Authorization: "Bearer " + data.session.access_token,
      ...(payload === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const dataReceived = await response.json();
  if (!response.ok) {
    if (dataReceived?.code === "aal2_required") throw new Error("aal2_required");
    throw new Error(typeof dataReceived.error === "string" ? dataReceived.error : "unavailable");
  }
  return dataReceived as T;
}

function ReviewForm({
  item,
  accounts,
  rules,
  memoryCandidates,
  busy,
  onPromote,
  onDismiss,
}: {
  item: SentinelInboxItem;
  accounts: readonly TreasuryAccountSummary[];
  rules: readonly TreasuryCategorizationRule[];
  memoryCandidates: readonly MemoryMatchCandidate[];
  busy: boolean;
  onPromote: (payload: object) => Promise<void>;
  onDismiss: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const s = tr.sentinel;
  const internalTransfer = detectInternalTransferFromHints(item, accounts);
  const initialDirection = item.direction === "credit" ? "inflow" : "outflow";
  const ruleMatch = !internalTransfer && item.merchant_or_desc
    ? matchCategorizationRule({ description: item.merchant_or_desc, direction: initialDirection }, rules)
    : null;
  const memoryMatch = !internalTransfer
    ? matchAlertToPendingOccurrence(
        {
          merchant_or_desc: item.merchant_or_desc,
          amount_minor: item.amount_minor,
          currency: item.currency,
          booking_date: item.booking_date,
          direction: item.direction,
        },
        memoryCandidates,
      )
    : null;
  const [linkMemory, setLinkMemory] = useState(false);
  const [mode, setMode] = useState<Mode>(
    internalTransfer?.entryKind ?? (item.direction === "credit" ? "income" : "expense"),
  );
  const [movement, setMovement] = useState<"debit" | "credit">(item.direction === "credit" ? "credit" : "debit");
  const [description, setDescription] = useState(ruleMatch?.displayName ?? item.merchant_or_desc ?? "");
  const [date, setDate] = useState(item.booking_date ?? "");
  const initialAmount = (() => {
    if (item.amount_minor === null) return "";
    const minor = BigInt(item.amount_minor);
    return String(minor / 100n) + "." + String(minor % 100n).padStart(2, "0");
  })();
  const [amountText, setAmountText] = useState(initialAmount);
  const [confirmFx, setConfirmFx] = useState(false);
  const [accountChoice, setAccountId] = useState<string | null>(internalTransfer?.accountId ?? null);
  const [remember, setRemember] = useState(false);
  const [counterId, setCounterId] = useState(internalTransfer?.counterAccountId ?? "");
  const [category, setCategory] = useState(ruleMatch?.categorySlug ?? "");
  const linked = mode === "transfer" || mode === "card_payment";
  const direction = linked ? movement : mode === "income" ? "credit" : "debit";
  const allowedAccounts = accounts.filter(
    (account) =>
      !account.is_archived &&
      (!item.currency ||
        account.currency === item.currency ||
        (!linked && item.amount_minor && account.currency === "COP" && (item.currency === "USD" || item.currency === "EUR"))) &&
      (mode !== "card_payment" ||
        (direction === "credit" ? account.account_type === "liability_credit_card" : isAssetAccount(account.account_type))),
  );
  const hints = sentinelCardHints(item);
  const suggested = suggestCardAccount(
    allowedAccounts.filter((account) => !item.currency || account.currency === item.currency),
    hints,
  );
  const target = allowedAccounts.find((account) => account.id === (accountChoice ?? suggested));
  const isFx = Boolean(target && item.currency && target.currency !== item.currency);
  const counters = accounts.filter(
    (account) =>
      target &&
      !account.is_archived &&
      account.currency === target.currency &&
      account.id !== target.id &&
      (mode !== "card_payment" ||
        (direction === "credit" ? isAssetAccount(account.account_type) : account.account_type === "liability_credit_card")),
  );
  const categories = mode === "income" ? TREASURY_INCOME_CATEGORIES : TREASURY_EXPENSE_CATEGORIES;
  const amount = tryParseStatementAmountMinor(amountText);
  const ready = Boolean(
    target &&
      (!isFx || confirmFx) &&
      date &&
      description.trim() &&
      amount &&
      amount > 0 &&
      (linked ? counters.some((account) => account.id === counterId) : category),
  );

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || busy || !target) return;
    void onPromote({
      account_id: target.id,
      booking_date: date,
      description,
      amount_minor: amount,
      direction,
      entry_kind: mode,
      category_slug: linked ? null : category,
      counter_account_id: linked ? counterId : null,
      confirm_fx_estimate: isFx && confirmFx,
      remember_card: remember && hints.length > 0,
      ...(memoryMatch && linkMemory ? { memory_occurrence_id: memoryMatch.occurrence_id } : {}),
    });
  }

  return (
    <form className="treasury-form" onSubmit={submit}>
      <fieldset className="treasury-form-grid treasury-sentinel-fields" disabled={busy}>
        <label className="treasury-field">
          <span>{tr.entryKindLabel}</span>
          <select
            value={mode}
            onChange={(event) => {
              setMode(event.target.value as Mode);
              setCategory("");
              setCounterId("");
              setAccountId(null);
              setAmountText(initialAmount);
              setConfirmFx(false);
            }}
          >
            {modes.map((kind) => (
              <option key={kind} value={kind}>
                {tr.entryKinds[kind]}
              </option>
            ))}
          </select>
        </label>
        {linked && (
          <label className="treasury-field">
            <span>{s.direction}</span>
            <select
              value={movement}
              onChange={(event) => {
                setMovement(event.target.value as "debit" | "credit");
                setCounterId("");
              }}
            >
              <option value="debit">{s.debit}</option>
              <option value="credit">{s.credit}</option>
            </select>
          </label>
        )}
        <label className="treasury-field">
          <span>{s.account}</span>
          <select
            required
            value={target?.id ?? ""}
            onChange={(event) => {
              const next = allowedAccounts.find((account) => account.id === event.target.value);
              const nextFx = Boolean(next && item.currency && next.currency !== item.currency);
              if (nextFx !== isFx) setAmountText(nextFx ? "" : initialAmount);
              setConfirmFx(false);
              setAccountId(event.target.value);
              setCounterId("");
            }}
          >
            <option value="">{s.choose}</option>
            {allowedAccounts.map((account) => (
              <option key={account.id} value={account.id}>
                {account.name} ({account.currency})
              </option>
            ))}
          </select>
        </label>
        {target && accountChoice === null && <small className="muted">{tr.alias.suggested}</small>}
        {target && hints.length > 0 && (
          <label className="check-line">
            <input
              type="checkbox"
              checked={remember}
              disabled={busy}
              onChange={(event) => setRemember(event.target.checked)}
            />
            <span>{tr.alias.remember}</span>
          </label>
        )}
        {linked ? (
          <label className="treasury-field">
            <span>{s.counterAccount}</span>
            <select
              required
              value={counters.some((account) => account.id === counterId) ? counterId : ""}
              onChange={(event) => setCounterId(event.target.value)}
            >
              <option value="">{s.choose}</option>
              {counters.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name} ({account.currency})
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="treasury-field">
            <span>{s.category}</span>
            <select required value={category} onChange={(event) => setCategory(event.target.value)}>
              <option value="">{s.choose}</option>
              {categories.map(({ slug }) => (
                <option key={slug} value={slug}>
                  {tr.categories[slug]}
                </option>
              ))}
            </select>
            {ruleMatch && category === ruleMatch.categorySlug && (
              <small className="muted">{tr.recategorizer.ruleAppliedHint}</small>
            )}
          </label>
        )}
        <label className="treasury-field">
          <span>{isFx ? s.fxEstimate : s.amount}</span>
          <input
            inputMode="decimal"
            required
            value={amountText}
            onChange={(event) => setAmountText(event.target.value)}
            maxLength={24}
          />
        </label>
        {isFx && (
          <label className="check-line">
            <input type="checkbox" checked={confirmFx} onChange={(event) => setConfirmFx(event.target.checked)} />
            <span>{s.confirmFx}</span>
          </label>
        )}
        <label className="treasury-field">
          <span>{s.date}</span>
          <input
            type="date"
            required
            min="1990-01-01"
            max="2100-12-31"
            value={date}
            onChange={(event) => setDate(event.target.value)}
          />
        </label>
        <label className="treasury-field">
          <span>{s.description}</span>
          <input required maxLength={240} value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        {memoryMatch && (
          <label className="check-line memory-sentinel-match">
            <input
              type="checkbox"
              checked={linkMemory}
              disabled={busy}
              onChange={(event) => setLinkMemory(event.target.checked)}
            />
            <span>
              <strong>{fmt(s.memoryMatchToggle, { name: memoryMatch.commitment_name })}</strong>
              <small className="muted"> · {fmt(s.memoryMatchHint, { date: memoryMatch.due_date })}</small>
            </span>
          </label>
        )}
      </fieldset>
      <div className="ms-row-actions">
        <button className="primary compact" type="submit" disabled={busy || !ready}>
          {s.promote}
        </button>
        <button type="button" className="ghost danger-text compact ms-row-dismiss" disabled={busy} onClick={onDismiss}>
          {s.dismiss}
        </button>
      </div>
    </form>
  );
}

function InboxRow({
  item,
  accounts,
  rules,
  memoryCandidates,
  privacyMode,
  busy,
  onReview,
}: {
  item: SentinelInboxItem;
  accounts: readonly TreasuryAccountSummary[];
  rules: readonly TreasuryCategorizationRule[];
  memoryCandidates: readonly MemoryMatchCandidate[];
  privacyMode: boolean;
  busy: boolean;
  onReview: (id: string, payload?: object) => Promise<void>;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const s = tr.sentinel;
  const [reviewOpen, setReviewOpen] = useState(false);
  const reviewPanelId = useId();
  const amount =
    item.amount_minor !== null && item.currency
      ? formatMinorCurrencyParts(item.direction === "debit" ? -item.amount_minor : item.amount_minor, item.currency, {
          hidden: privacyMode,
          signed: item.direction === "credit",
          showCentsForCop: true,
        })
      : null;

  return (
    <article className="ms-row treasury-sentinel-item" data-expanded={reviewOpen || undefined}>
      <button
        type="button"
        className="ms-row-trigger sentinel-row-trigger"
        aria-expanded={reviewOpen}
        aria-controls={reviewPanelId}
        disabled={busy}
        onClick={() => setReviewOpen((current) => !current)}
      >
        <span className="sentinel-row-top">
          <strong className="sentinel-item-merchant">
            {privacyMode ? s.hiddenAlert : item.merchant_or_desc ?? s.noDescription}
          </strong>
          {amount ? (
            <strong className="treasury-amount sentinel-item-amount">
              {amount.amount + " " + amount.currency}
            </strong>
          ) : (
            <span className="treasury-pill is-warning sentinel-item-missing-amount" title={s.amountUnavailable}>
              {s.amountUnavailableShort}
            </span>
          )}
        </span>
        <span className="sentinel-row-bottom">
          <span className="sentinel-row-meta">
            <span className="treasury-pill">{item.institution_hint ?? tr.entrySources[item.source_channel]}</span>
            {item.parse_status === "needs_review" && <span className="treasury-pill is-warning">{s.needsReview}</span>}
            <span className="muted treasury-amount sentinel-item-meta">
              {item.booking_date ?? s.noDate}
              {!privacyMode && item.wallet_card_name ? " · " + item.wallet_card_name : ""}
              {!privacyMode && item.account_hint_last4 ? " · •••• " + item.account_hint_last4 : ""}
            </span>
          </span>
          <ChevronDown size={16} className="ms-row-chevron" aria-hidden />
        </span>
      </button>

      {reviewOpen && (
        <div id={reviewPanelId} className="ms-row-panel">
          {!privacyMode ? (
            <>
              {item.raw_summary_sanitized && <p className="muted treasury-sentinel-summary">{item.raw_summary_sanitized}</p>}
              <ReviewForm
                item={item}
                accounts={accounts}
                rules={rules}
                memoryCandidates={memoryCandidates}
                busy={busy}
                onPromote={(payload) => onReview(item.id, payload)}
                onDismiss={() => {
                  void onReview(item.id);
                }}
              />
            </>
          ) : (
            <div className="ms-row-actions">
              <button
                type="button"
                className="ghost danger-text compact ms-row-dismiss"
                disabled={busy}
                onClick={() => {
                  void onReview(item.id);
                }}
              >
                {s.dismiss}
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}

function DuplicateCard({
  pair,
  privacyMode,
  busy,
  onResolve,
}: {
  pair: SentinelDuplicate;
  privacyMode: boolean;
  busy: boolean;
  onResolve: (id: string, action: DuplicateResolution) => void;
}) {
  const { t, intlLocale } = useI18n();
  const s = t.treasury.sentinel;
  const heading = useId();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const time = new Intl.DateTimeFormat(intlLocale, {
    dateStyle: "short",
    timeStyle: "short",
    timeZone: "America/Bogota",
  });
  const minutes = new Intl.NumberFormat(intlLocale, { maximumFractionDigits: 1 });
  const incomingAmount =
    pair.incoming.amount_minor !== null && pair.incoming.currency
      ? formatMinorCurrencyParts(
          pair.incoming.direction === "debit" ? -pair.incoming.amount_minor : pair.incoming.amount_minor,
          pair.incoming.currency,
          { hidden: privacyMode, showCentsForCop: true },
        )
      : null;

  return (
    <article className="ms-row treasury-sentinel-item" data-expanded={open || undefined} aria-labelledby={heading}>
      <button
        type="button"
        className="ms-row-trigger sentinel-row-trigger"
        aria-expanded={open}
        aria-controls={panelId}
        disabled={busy}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="sentinel-row-top">
          <strong id={heading} className="sentinel-item-merchant">
            {privacyMode ? s.hiddenAlert : pair.incoming.merchant_or_desc ?? s.noDescription}
          </strong>
          {incomingAmount ? (
            <strong className="treasury-amount sentinel-item-amount">
              {incomingAmount.amount + " " + incomingAmount.currency}
            </strong>
          ) : (
            <span className="treasury-pill is-warning sentinel-item-missing-amount" title={s.amountUnavailable}>
              {s.amountUnavailableShort}
            </span>
          )}
        </span>
        <span className="sentinel-row-bottom">
          <span className="sentinel-row-meta">
            <span className="treasury-pill is-warning treasury-amount">
              {fmt(s.timeDelta, { minutes: minutes.format(pair.match.time_delta_seconds / 60) })}
            </span>
            <span className="muted treasury-amount sentinel-item-meta">
              {pair.incoming.booking_date ?? s.noDate}
              {!privacyMode && pair.incoming.account_hint_last4 ? " · •••• " + pair.incoming.account_hint_last4 : ""}
            </span>
          </span>
          <ChevronDown size={16} className="ms-row-chevron" aria-hidden />
        </span>
      </button>

      {open && (
        <div id={panelId} className="ms-row-panel">
          <div className="treasury-form-grid treasury-sentinel-comparison">
            {([
              ["incoming", pair.incoming],
              ["candidate", pair.candidate],
            ] as const).map(([side, alert]) => {
              const amount =
                alert.amount_minor !== null && alert.currency
                  ? formatMinorCurrencyParts(
                      alert.direction === "debit" ? -alert.amount_minor : alert.amount_minor,
                      alert.currency,
                      { hidden: privacyMode, showCentsForCop: true },
                    )
                  : null;
              return (
                <div className="treasury-sentinel-side" key={side}>
                  <strong>{s[side]}</strong>
                  <span className={alert.source_channel === "ios_sentinel" ? "treasury-pill is-accent" : "treasury-pill"}>
                    {alert.source_kind ? s[alert.source_kind] : t.treasury.entrySources[alert.source_channel]}
                  </span>
                  <strong className="treasury-amount">
                    {amount ? amount.amount + " " + amount.currency : s.amountUnavailable}
                  </strong>
                  <span>{privacyMode ? s.hiddenAlert : alert.merchant_or_desc ?? s.noDescription}</span>
                  <span className="muted treasury-amount">
                    {alert.occurred_at ? time.format(new Date(alert.occurred_at)) : alert.booking_date ?? s.noDate}
                    {!privacyMode && alert.account_hint_last4 ? " · *" + alert.account_hint_last4 : ""}
                  </span>
                </div>
              );
            })}
          </div>
          {!privacyMode && (
            <div className="ms-row-actions">
              {duplicateResolutions.map((action) => (
                <button
                  key={action}
                  type="button"
                  className="secondary compact"
                  disabled={busy || (action === "merge_enrich" && pair.candidate.status === "dismissed")}
                  onClick={() => onResolve(pair.incoming.id, action)}
                >
                  {s[action]}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export default function SentinelPanel({
  accounts,
  rules = [],
  privacyMode,
  onPromoted,
  onRequireAal2,
}: {
  accounts: readonly TreasuryAccountSummary[];
  rules?: readonly TreasuryCategorizationRule[];
  privacyMode: boolean;
  onPromoted: () => Promise<unknown>;
  onRequireAal2?: () => void;
}) {
  const { t, intlLocale } = useI18n();
  const s = t.treasury.sentinel;
  const [inbox, setInbox] = useState<SentinelInbox | null>(null);
  const [devices, setDevices] = useState<SentinelDevice[]>([]);
  const [coverage, setCoverage] = useState<SentinelCoverage | null>(null);
  const [memoryCandidates, setMemoryCandidates] = useState<MemoryMatchCandidate[]>([]);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [tab, setTab] = useState<SentinelTab>("pending");
  const [pageOffset, setPageOffset] = useState(0);
  const [label, setLabel] = useState("");
  const [token, setToken] = useState("");
  const [copied, setCopied] = useState(false);
  const [endpointCopied, setEndpointCopied] = useState(false);
  const summaryTabs = useRef<HTMLDivElement>(null);
  const expandedTabs = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<"aal2" | "invalid" | "invalidDevice" | "reviewed" | "unavailable" | null>(null);

  const loadInbox = useCallback(async (offset: number) => {
    setInbox(await sentinelRequest<SentinelInbox>("/inbox?offset=" + offset));
    setPageOffset(offset);
  }, []);
  const loadDevices = useCallback(async () => {
    const result = await sentinelRequest<{ devices: SentinelDevice[] }>("/devices");
    setDevices(result.devices);
  }, []);
  const loadCoverage = useCallback(async () => {
    const { data, error: rpcError } = await getSupabase().rpc("treasury_sentinel_coverage");
    if (rpcError) throw rpcError;
    setNowMs(Date.now());
    setCoverage(data as SentinelCoverage);
  }, []);
  const loadMemoryCandidates = useCallback(async () => {
    try {
      const { data, error: rpcError } = await getSupabase().rpc("treasury_memory_overview");
      if (rpcError) {
        if (rpcError.code === "PGRST202") return;
        return;
      }
      const payload = (data ?? {}) as Partial<MemoryOverviewPayload>;
      const commitments = Array.isArray(payload.commitments) ? payload.commitments : [];
      const next: MemoryMatchCandidate[] = [];
      for (const c of commitments) {
        if (!c.active || !c.occurrence || c.occurrence.status !== "pending") continue;
        next.push({
          commitment_id: c.id,
          commitment_name: c.name,
          kind: c.kind,
          occurrence_id: c.occurrence.id,
          due_date: c.occurrence.due_date,
          expected_amount_minor: c.occurrence.expected_amount_minor,
          currency: c.occurrence.currency,
          status: c.occurrence.status,
          fx_tolerance_bps: c.fx_tolerance_bps,
          match_keywords: c.match_keywords,
          category_slug: c.category_slug,
          default_account_id: c.default_account_id,
        });
      }
      setMemoryCandidates(next);
    } catch {
      // Gracefully degrade if 12-the-memory.sql is not yet applied.
    }
  }, []);

  const run = useCallback(
    async (action: () => Promise<unknown>) => {
      setBusy(true);
      setError(null);
      try {
        await action();
      } catch (err) {
        if (isAal2Error(err)) {
          onRequireAal2?.();
          setError("aal2");
        } else {
          const code = err instanceof Error ? err.message : "";
          if (code === "invalid_review") setError("invalid");
          else if (code === "invalid_device") setError("invalidDevice");
          else if (code === "already_reviewed") setError("reviewed");
          else setError("unavailable");
        }
      } finally {
        setBusy(false);
      }
    },
    [onRequireAal2],
  );

  const refresh = useCallback(
    () => run(() => Promise.all([loadInbox(0), loadDevices(), loadCoverage(), loadMemoryCandidates()])),
    [loadCoverage, loadDevices, loadInbox, loadMemoryCandidates, run],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function review(id: string, payload?: object) {
    await run(async () => {
      try {
        await sentinelRequest("/inbox/" + id + (payload ? "/promote" : "/dismiss"), "POST", payload);
      } catch (err) {
        if (err instanceof Error && err.message === "already_reviewed") await loadInbox(0);
        throw err;
      }
      const offset = inbox?.pending.length === 1 ? Math.max(0, pageOffset - pageSize) : pageOffset;
      await Promise.all([
        loadInbox(offset),
        payload ? onPromoted() : Promise.resolve(),
        payload ? loadMemoryCandidates() : Promise.resolve(),
      ]);
    });
  }

  function resolve(id: string, action: DuplicateResolution) {
    void run(async () => {
      try {
        await sentinelRequest("/inbox/" + id + "/resolve", "POST", { action });
      } catch (err) {
        if (err instanceof Error && err.message === "already_reviewed") await loadInbox(pageOffset);
        throw err;
      }
      await Promise.all([loadInbox(pageOffset), action === "merge_enrich" ? onPromoted() : Promise.resolve()]);
      if (document.activeElement === document.body) {
        (expandedTabs.current ?? summaryTabs.current)
          ?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')
          ?.focus({ preventScroll: true });
      }
    });
  }

  function createDevice(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || token || !label.trim()) return;
    void run(async () => {
      const created = await sentinelRequest<{ token: string; device: SentinelDevice }>("/devices", "POST", {
        label: label.trim(),
      });
      setToken(created.token);
      setCopied(false);
      setLabel("");
      setDevices((current) => [created.device, ...current]);
      await loadCoverage();
    });
  }

  function renderInbox(expanded: boolean) {
    const view = sentinelView(inbox, tab, pageOffset, expanded);
    const hasItems = view.pending.length > 0 || view.duplicates.length > 0;
    const emptyText = tab === "duplicates" ? s.emptyDuplicates : s.empty;
    const listBody = (
      <>
        {view.duplicates.map((pair) => (
          <DuplicateCard
            key={pair.incoming.id}
            pair={pair}
            privacyMode={privacyMode}
            busy={busy}
            onResolve={resolve}
          />
        ))}
        {view.pending.map((item) => (
          <InboxRow
            key={item.id}
            item={item}
            accounts={accounts}
            rules={rules}
            memoryCandidates={memoryCandidates}
            privacyMode={privacyMode}
            busy={busy}
            onReview={review}
          />
        ))}
      </>
    );

    return (
      <div className="treasury-form treasury-sentinel-content">
        <div
          className="segments sentinel-tabs"
          role="group"
          aria-label={s.title}
          ref={expanded ? expandedTabs : summaryTabs}
        >
          <button type="button" aria-pressed={tab === "pending"} onClick={() => setTab("pending")}>
            <span>{s.pendingTab}</span>
            <span className="sentinel-tab-badge">{view.pendingCount}</span>
          </button>
          <button type="button" aria-pressed={tab === "duplicates"} onClick={() => setTab("duplicates")}>
            <span>{s.duplicates}</span>
            <span className="sentinel-tab-badge">{view.duplicateCount}</span>
          </button>
        </div>

        {expanded && (
          <button
            type="button"
            className="secondary compact sentinel-refresh"
            disabled={busy}
            onClick={() => {
              void refresh();
            }}
          >
            {s.refresh}
          </button>
        )}

        {error && <p className="error" role="alert">{error === "aal2" ? t.treasury.aal2RequiredError : s.errors[error]}</p>}
        {!inbox && busy && <p className="muted" role="status">{t.common.loading}</p>}
        {inbox && !hasItems && <p className="muted sentinel-empty">{emptyText}</p>}

        {hasItems && (expanded ? <div className="sentinel-list">{listBody}</div> : <div className="sentinel-list sentinel-list-scroll">{listBody}</div>)}

        {view.canPage && (
          <div className="treasury-modal-actions">
            <button
              type="button"
              className="secondary compact"
              disabled={busy || pageOffset === 0}
              onClick={() => {
                void run(() => loadInbox(Math.max(0, pageOffset - pageSize)));
              }}
            >
              {s.previous}
            </button>
            <button
              type="button"
              className="secondary compact"
              disabled={busy || pageOffset + pageSize >= view.pendingCount}
              onClick={() => {
                void run(() => loadInbox(pageOffset + pageSize));
              }}
            >
              {s.next}
            </button>
          </div>
        )}
      </div>
    );
  }

  const emailRecency = formatRelativeRecency(coverage?.last_email, {
    nowMs,
    intlLocale,
    justNowLabel: t.beast.justNow,
    timeZone: "America/Bogota",
  });
  const alertRecency = formatRelativeRecency(coverage?.last_alert, {
    nowMs,
    intlLocale,
    justNowLabel: t.beast.justNow,
    timeZone: "America/Bogota",
  });
  const deviceRecency = formatRelativeRecency(coverage?.last_device_seen, {
    nowMs,
    intlLocale,
    justNowLabel: t.beast.justNow,
    timeZone: "America/Bogota",
  });
  const deviceTone: TelemetryTone =
    !coverage || coverage.registered_devices === 0
      ? "stale"
      : coverage.connected_devices > 0
        ? (deviceRecency?.tone ?? "fresh")
        : "idle";

  function renderCoverage(expanded: boolean, controls?: { expand: () => void; canExpand: boolean }) {
    return (
      <div className="workspace-telemetry coverage-telemetry">
        <ul className="coverage-status-list">
          <li className="coverage-status-row" title={emailRecency?.exact}>
            <span className="coverage-status-label">
              <span className="telemetry-dot" data-tone={emailRecency?.tone ?? "stale"} aria-hidden="true" />
              <span>{s.emailWorker}</span>
            </span>
            <span className="coverage-status-value">
              {emailRecency ? (
                <time dateTime={emailRecency.iso} title={emailRecency.exact}>
                  {expanded ? emailRecency.exact : emailRecency.relative}
                </time>
              ) : (
                s.never
              )}
            </span>
          </li>

          <li className="coverage-status-row" title={deviceRecency?.exact}>
            <span className="coverage-status-label">
              <span className="telemetry-dot" data-tone={deviceTone} aria-hidden="true" />
              <span>{s.iphoneDevices}</span>
            </span>
            <span className="coverage-status-value">
              {coverage
                ? fmt(s.connectedCount, {
                    connected: coverage.connected_devices,
                    registered: coverage.registered_devices,
                  })
                : fmt(s.connectedCount, { connected: 0, registered: 0 })}
            </span>
          </li>

          <li className="coverage-status-row" title={alertRecency?.exact}>
            <span className="coverage-status-label">
              <span className="telemetry-dot" data-tone={alertRecency?.tone ?? "stale"} aria-hidden="true" />
              <span>{s.lastAlert}</span>
            </span>
            <span className="coverage-status-value">
              {alertRecency ? (
                <time dateTime={alertRecency.iso} title={alertRecency.exact}>
                  {expanded ? alertRecency.exact : alertRecency.relative}
                </time>
              ) : (
                s.never
              )}
            </span>
          </li>
        </ul>

        {!expanded && controls && (
          <button
            className="secondary compact coverage-manage-btn"
            type="button"
            disabled={!controls.canExpand}
            onClick={controls.expand}
          >
            <KeyRound size={14} aria-hidden />
            {s.manageDevices}
          </button>
        )}
      </div>
    );
  }

  const manageDevices = (
    <div className="treasury-form treasury-sentinel-content">
      {renderCoverage(true)}
      {error && <p className="error" role="alert">{error === "aal2" ? t.treasury.aal2RequiredError : s.errors[error]}</p>}
      <div className="treasury-sentinel-heading sentinel-endpoint-box">
        <code>POST {deviceIngestPath}</code>
        <button
          className="secondary compact"
          type="button"
          onClick={() => {
            void navigator.clipboard
              ?.writeText(new URL(deviceIngestPath, window.location.origin).href)
              .then(() => setEndpointCopied(true))
              .catch(() => setEndpointCopied(false));
          }}
        >
          {endpointCopied ? s.copied : s.copyEndpoint}
        </button>
      </div>
      <form className="treasury-form" onSubmit={createDevice}>
        <label className="treasury-field">
          <span>{s.deviceLabel}</span>
          <input
            required
            maxLength={80}
            value={label}
            disabled={busy || Boolean(token)}
            onChange={(event) => setLabel(event.target.value)}
          />
        </label>
        <div className="treasury-modal-actions">
          <button type="submit" className="secondary compact" disabled={busy || Boolean(token) || !label.trim()}>
            {s.mint}
          </button>
        </div>
      </form>
      {token && (
        <div className="treasury-form sentinel-token-box" role="status">
          <strong>{s.copyWarning}</strong>
          <input aria-label={s.token} readOnly value={token} onFocus={(event) => event.currentTarget.select()} />
          <div className="treasury-modal-actions">
            <button
              className="secondary compact"
              type="button"
              onClick={() => {
                void navigator.clipboard
                  ?.writeText(token)
                  .then(() => setCopied(true))
                  .catch(() => setCopied(false));
              }}
            >
              {copied ? s.copied : s.copy}
            </button>
            <button className="secondary compact" type="button" onClick={() => setToken("")}>
              {t.common.close}
            </button>
          </div>
        </div>
      )}
      {!devices.length && <p className="muted">{s.noDevices}</p>}
      {devices.map((device) => (
        <div key={device.id} className="ms-subcard ms-subcard-row">
          <div className="ms-subcard-main">
            <span className="activity-icon" aria-hidden="true">
              <Smartphone size={16} />
            </span>
            <div className="ms-subcard-copy">
              <span className="ms-subcard-title">
                <strong>{device.label}</strong>
                <code>{device.token_prefix}</code>
              </span>
              <p className="muted treasury-amount sentinel-item-meta">
                {fmt(s.deviceUsage, {
                  count: device.ingested_count,
                  date: device.last_seen_at
                    ? new Intl.DateTimeFormat(intlLocale, {
                        dateStyle: "short",
                        timeStyle: "short",
                        timeZone: "America/Bogota",
                      }).format(new Date(device.last_seen_at))
                    : s.never,
                })}
              </p>
            </div>
          </div>
          <div className="ms-subcard-actions">
            <button
              type="button"
              className="secondary compact"
              disabled={busy}
              onClick={() => {
                void run(async () => {
                  await sentinelRequest("/devices/" + device.id, "DELETE");
                  setDevices((current) => current.filter(({ id }) => id !== device.id));
                  await loadCoverage();
                });
              }}
            >
              {s.revoke}
            </button>
          </div>
        </div>
      ))}
    </div>
  );

  return (
    <>
      <WorkspaceCard
        title={s.title}
        compact
        fluid
        actions={
          <button
            type="button"
            className="icon-button outline"
            title={s.refresh}
            aria-label={s.refresh}
            disabled={busy}
            onClick={() => {
              void refresh();
            }}
          >
            <RefreshCw size={14} className={busy ? "spinning" : undefined} aria-hidden />
          </button>
        }
        expanded={renderInbox(true)}
      >
        {renderInbox(false)}
      </WorkspaceCard>
      <WorkspaceCard title={s.coverage} compact expandLabel={s.manageDevices} expanded={manageDevices}>
        {(controls) => renderCoverage(false, controls)}
      </WorkspaceCard>
    </>
  );
}
