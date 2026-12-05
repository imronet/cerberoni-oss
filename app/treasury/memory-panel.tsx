"use client";

import {
  Archive,
  ArchiveRestore,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Pencil,
  Plus,
  RefreshCw,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmt } from "@/lib/i18n";
import { isStepUpRequiredError } from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import {
  formatMinorCurrency,
  formatMinorCurrencyParts,
  maskMonetaryValue,
  type TreasuryAccountSummary,
  type TreasuryCurrency,
  type TreasurySystemAccount,
} from "@/lib/treasury/ledger";
import {
  currentBogotaPeriodMonth,
  EMPTY_COP_SUMMARY,
  formatPeriodMonthLabel,
  shiftPeriodMonth,
  type IouDirection,
  type MemoryCommitment,
  type MemoryCommitmentOccurrence,
  type MemoryInformalObligation,
  type MemoryInstallmentPlan,
  type MemoryOverviewPayload,
  type MemorySharedParticipantShare,
  type MemorySinkingFund,
} from "@/lib/treasury/memory";
import { useI18n } from "../i18n-provider";
import { WorkspaceWelcome } from "../workspace-ui";
import {
  CommitmentModal,
  InstallmentModal,
  IouModal,
  SettleIouModal,
  SettleOccurrenceModal,
  SettleShareModal,
  SinkingFundModal,
} from "./memory-modals";
import MemorySimulators from "./memory-simulators";

type MemoryTab = "commitments" | "ious" | "installments" | "funds" | "simulators";
type IouFilter = "all" | IouDirection;

const QUICK_ALLOC_STEP_COP_MINOR = 10_000_000; // $100,000 COP

export default function MemoryPanel({
  accounts,
  systemAccounts,
  privacyMode,
  onTogglePrivacy,
  onLedgerChanged,
  onRequireAal2,
}: {
  accounts: readonly TreasuryAccountSummary[];
  systemAccounts: readonly TreasurySystemAccount[];
  privacyMode: boolean;
  onTogglePrivacy: () => void;
  onLedgerChanged: () => Promise<unknown>;
  onRequireAal2: () => void;
}) {
  const { t, intlLocale } = useI18n();
  const tr = t.treasury;
  const tm = tr.memory;

  const [periodMonth, setPeriodMonth] = useState<string>(() => currentBogotaPeriodMonth());
  const [tab, setTab] = useState<MemoryTab>("commitments");
  const [iouFilter, setIouFilter] = useState<IouFilter>("all");
  const [expandedCommitmentIds, setExpandedCommitmentIds] = useState<Record<string, boolean>>({});

  const [overview, setOverview] = useState<MemoryOverviewPayload>({
    period_month: periodMonth,
    summary: EMPTY_COP_SUMMARY,
    summary_by_currency: [EMPTY_COP_SUMMARY],
    commitments: [],
    informal_obligations: [],
    installment_plans: [],
    sinking_funds: [],
  });
  const loadedRef = useRef(false);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [migrationMissing, setMigrationMissing] = useState(false);

  const [commitmentModal, setCommitmentModal] = useState<{ open: boolean; editing: MemoryCommitment | null }>({
    open: false,
    editing: null,
  });
  const [settleOccModal, setSettleOccModal] = useState<{
    commitment: MemoryCommitment;
    occurrence: MemoryCommitmentOccurrence;
  } | null>(null);
  const [settleShareModal, setSettleShareModal] = useState<{
    commitmentName: string;
    share: MemorySharedParticipantShare;
  } | null>(null);
  const [iouModal, setIouModal] = useState<{ open: boolean; editing: MemoryInformalObligation | null }>({
    open: false,
    editing: null,
  });
  const [settleIouModal, setSettleIouModal] = useState<{
    iou: MemoryInformalObligation;
    mode: "settle" | "forgive";
  } | null>(null);
  const [installmentModal, setInstallmentModal] = useState<{ open: boolean; editing: MemoryInstallmentPlan | null }>({
    open: false,
    editing: null,
  });
  const [fundModal, setFundModal] = useState<{ open: boolean; editing: MemorySinkingFund | null }>({
    open: false,
    editing: null,
  });

  const handleRpcError = useCallback(
    (rpcError: { code?: string; message?: string }, fallback: string): string => {
      if (isStepUpRequiredError(rpcError) || rpcError.message?.includes("TREASURY_AAL2_REQUIRED")) {
        onRequireAal2();
        return tr.aal2RequiredError;
      }
      return fallback;
    },
    [onRequireAal2, tr.aal2RequiredError],
  );

  const loadMemory = useCallback(async (targetPeriod: string) => {
    if (loadedRef.current) setRefreshing(true);
    else setLoading(true);
    setError(null);
    setMigrationMissing(false);
    try {
      const { data, error: rpcError } = await getSupabase().rpc("treasury_memory_overview", {
        p_period_month: targetPeriod,
      });
      if (rpcError?.code === "PGRST202") {
        setMigrationMissing(true);
        return;
      }
      if (rpcError) {
        setError(handleRpcError(rpcError, tm.loadError));
        return;
      }
      const payload = (data ?? {}) as Partial<MemoryOverviewPayload>;
      setOverview({
        period_month: payload.period_month ?? targetPeriod,
        summary: payload.summary ?? EMPTY_COP_SUMMARY,
        summary_by_currency: Array.isArray(payload.summary_by_currency) && payload.summary_by_currency.length
          ? payload.summary_by_currency
          : [EMPTY_COP_SUMMARY],
        commitments: Array.isArray(payload.commitments) ? payload.commitments : [],
        informal_obligations: Array.isArray(payload.informal_obligations) ? payload.informal_obligations : [],
        installment_plans: Array.isArray(payload.installment_plans) ? payload.installment_plans : [],
        sinking_funds: Array.isArray(payload.sinking_funds) ? payload.sinking_funds : [],
      });
      loadedRef.current = true;
    } catch {
      setError(tm.loadError);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [handleRpcError, tm.loadError]);

  useEffect(() => {
    void loadMemory(periodMonth);
  }, [loadMemory, periodMonth]);

  const money = (minor: number, currency: TreasuryCurrency, options?: { signed?: boolean }) =>
    maskMonetaryValue(formatMinorCurrency(minor, currency, options), privacyMode);

  const moneyParts = (minor: number, currency: TreasuryCurrency, options?: { signed?: boolean }) =>
    formatMinorCurrencyParts(minor, currency, { ...options, hidden: privacyMode });

  async function runMutation(
    rpcName: string,
    params: Record<string, unknown>,
    fallbackError: string,
    refreshVault = false,
  ): Promise<string | null> {
    setBusy(true);
    setError(null);
    try {
      const { error: rpcError } = await getSupabase().rpc(rpcName, params);
      if (rpcError) return handleRpcError(rpcError, fallbackError);
      await Promise.all([
        loadMemory(periodMonth),
        refreshVault ? onLedgerChanged() : Promise.resolve(),
      ]);
      return null;
    } catch {
      return fallbackError;
    } finally {
      setBusy(false);
    }
  }

  const summary = overview.summary;
  const freeLiquidityParts = moneyParts(summary.unallocated_liquid_cash_minor, "COP");
  const liquidParts = moneyParts(summary.liquid_cash_minor, "COP");
  const sinkingParts = moneyParts(summary.reserved_sinking_funds_minor, "COP");
  const pendingCommParts = moneyParts(summary.pending_commitments_minor, "COP");
  const iOweParts = moneyParts(summary.i_owe_open_minor, "COP");

  const filteredIous = useMemo(() => {
    if (iouFilter === "all") return overview.informal_obligations;
    return overview.informal_obligations.filter((item) => item.direction === iouFilter);
  }, [iouFilter, overview.informal_obligations]);

  const hasCreditCards = useMemo(
    () => accounts.some((a) => !a.is_archived && a.account_type === "liability_credit_card"),
    [accounts],
  );

  const pendingCommitmentsCount = useMemo(
    () => overview.commitments.filter((c) => c.occurrence?.status === "pending").length,
    [overview.commitments],
  );
  const openIousCount = useMemo(
    () => overview.informal_obligations.filter((io) => io.status === "open" || io.status === "partial").length,
    [overview.informal_obligations],
  );
  const activeInstallmentsCount = useMemo(
    () => overview.installment_plans.filter((p) => p.status === "active").length,
    [overview.installment_plans],
  );
  const activeFundsCount = useMemo(
    () => overview.sinking_funds.filter((f) => !f.archived).length,
    [overview.sinking_funds],
  );

  return (
    <div className="memory-workspace">
      <div className="memory-top-bar">
        <WorkspaceWelcome symbol="treasury" title={tm.title} description={tm.subtitle} />
        <div className="memory-top-actions">
          <div className="memory-month-switcher" role="group" aria-label={tm.currentMonth}>
            <button
              type="button"
              className="icon-button outline"
              aria-label={tm.prevMonth}
              title={tm.prevMonth}
              disabled={busy || refreshing}
              onClick={() => setPeriodMonth((cur) => shiftPeriodMonth(cur, -1))}
            >
              <ChevronLeft size={16} aria-hidden />
            </button>
            <button
              type="button"
              className="secondary compact memory-month-label"
              disabled={busy || refreshing}
              onClick={() => setPeriodMonth(currentBogotaPeriodMonth())}
            >
              {formatPeriodMonthLabel(periodMonth, intlLocale)}
            </button>
            <button
              type="button"
              className="icon-button outline"
              aria-label={tm.nextMonth}
              title={tm.nextMonth}
              disabled={busy || refreshing}
              onClick={() => setPeriodMonth((cur) => shiftPeriodMonth(cur, 1))}
            >
              <ChevronRight size={16} aria-hidden />
            </button>
          </div>
          <button
            type="button"
            className="icon-button outline treasury-privacy-btn"
            aria-pressed={privacyMode}
            aria-label={privacyMode ? tr.showAmountsLabel : tr.hideAmountsLabel}
            title={privacyMode ? tr.showAmountsLabel : tr.hideAmountsLabel}
            onClick={onTogglePrivacy}
          >
            {privacyMode ? <EyeOff size={16} aria-hidden /> : <Eye size={16} aria-hidden />}
          </button>
          <button
            type="button"
            className="icon-button outline"
            aria-label={tm.refresh}
            title={tm.refresh}
            disabled={busy || refreshing}
            onClick={() => { void loadMemory(periodMonth); }}
          >
            <RefreshCw size={16} className={refreshing ? "spinning" : undefined} aria-hidden />
          </button>
        </div>
      </div>

      {migrationMissing ? (
        <section className="card memory-empty-state" role="status">
          <h3>{tm.migrationMissingTitle}</h3>
          <p className="muted">{tm.migrationMissingHint}</p>
        </section>
      ) : (
        <>
          <section className="treasury-telemetry-bar memory-liquidity-card" aria-label={tm.realFreeLiquidity}>
            <div className="memory-liquidity-hero">
              <div>
                <span className="treasury-metric-label">{tm.realFreeLiquidity}</span>
                <strong
                  className={
                    summary.unallocated_liquid_cash_minor < 0
                      ? "treasury-amount is-debt memory-hero-figure"
                      : "treasury-amount is-positive memory-hero-figure"
                  }
                >
                  {freeLiquidityParts.amount}
                  <small className="treasury-currency-tag">{freeLiquidityParts.currency}</small>
                </strong>
                <p className="treasury-metric-sub">{tm.formulaLabel}</p>
              </div>
            </div>

            <div className="treasury-telemetry-grid">
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">{tm.liquidCash}</span>
                <strong className="treasury-amount">
                  {liquidParts.amount}
                  <small className="treasury-currency-tag">{liquidParts.currency}</small>
                </strong>
              </div>
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">- {tm.reservedSinking}</span>
                <strong className="treasury-amount">
                  {sinkingParts.amount}
                  <small className="treasury-currency-tag">{sinkingParts.currency}</small>
                </strong>
              </div>
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">- {tm.pendingCommitments}</span>
                <strong className="treasury-amount">
                  {pendingCommParts.amount}
                  <small className="treasury-currency-tag">{pendingCommParts.currency}</small>
                </strong>
              </div>
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">- {tm.iOweOpen}</span>
                <strong className={summary.i_owe_open_minor > 0 ? "treasury-amount is-debt" : "treasury-amount"}>
                  {iOweParts.amount}
                  <small className="treasury-currency-tag">{iOweParts.currency}</small>
                </strong>
              </div>
            </div>

            <div className="treasury-telemetry-other memory-info-strip">
              <span className="treasury-pill">
                {tm.owedToMeInfo}: <strong className="treasury-amount">{money(summary.owed_to_me_open_minor, "COP")}</strong>
              </span>
              <span className="treasury-pill">
                {tm.pendingSharedInfo}: <strong className="treasury-amount">{money(summary.pending_shared_receivables_minor, "COP")}</strong>
              </span>
              <span className="treasury-pill">
                {tm.monthlyInstallmentsInfo}: <strong className="treasury-amount">{money(summary.pending_installments_minor, "COP")}</strong>
              </span>
              <span className="muted memory-info-note">{tm.informationalNote}</span>
            </div>
          </section>

          {error && <p className="error" role="alert">{error}</p>}
          {loading && <p className="muted" role="status">{t.common.loading}</p>}

          <div className="memory-nav-row">
            <div className="segments memory-tabs" role="group" aria-label={tm.tabsLabel}>
              <button type="button" aria-pressed={tab === "commitments"} onClick={() => setTab("commitments")}>
                <span>{tm.tabs.commitments}</span>
                <span className="sentinel-tab-badge">{pendingCommitmentsCount}</span>
              </button>
              <button type="button" aria-pressed={tab === "ious"} onClick={() => setTab("ious")}>
                <span>{tm.tabs.ious}</span>
                <span className="sentinel-tab-badge">{openIousCount}</span>
              </button>
              <button type="button" aria-pressed={tab === "installments"} onClick={() => setTab("installments")}>
                <span>{tm.tabs.installments}</span>
                <span className="sentinel-tab-badge">{activeInstallmentsCount}</span>
              </button>
              <button type="button" aria-pressed={tab === "funds"} onClick={() => setTab("funds")}>
                <span>{tm.tabs.funds}</span>
                <span className="sentinel-tab-badge">{activeFundsCount}</span>
              </button>
              <button type="button" aria-pressed={tab === "simulators"} onClick={() => setTab("simulators")}>
                <span>{tm.tabs.simulators}</span>
              </button>
            </div>

            <div className="memory-tab-cta">
              {tab === "commitments" && (
                <button type="button" className="primary compact" disabled={busy} onClick={() => setCommitmentModal({ open: true, editing: null })}>
                  <Plus size={14} aria-hidden />
                  {tm.commitments.newAction}
                </button>
              )}
              {tab === "ious" && (
                <button type="button" className="primary compact" disabled={busy} onClick={() => setIouModal({ open: true, editing: null })}>
                  <Plus size={14} aria-hidden />
                  {tm.ious.newAction}
                </button>
              )}
              {tab === "installments" && (
                <button type="button" className="primary compact" disabled={busy || !hasCreditCards} onClick={() => setInstallmentModal({ open: true, editing: null })}>
                  <Plus size={14} aria-hidden />
                  {tm.installments.newAction}
                </button>
              )}
              {tab === "funds" && (
                <button type="button" className="primary compact" disabled={busy} onClick={() => setFundModal({ open: true, editing: null })}>
                  <Plus size={14} aria-hidden />
                  {tm.funds.newAction}
                </button>
              )}
            </div>
          </div>

          {tab === "commitments" && (
            <section className="memory-list" aria-label={tm.tabs.commitments}>
              {overview.commitments.length === 0 ? (
                <p className="card muted memory-empty-state">{tm.commitments.empty}</p>
              ) : (
                overview.commitments.map((commitment) => {
                  const occ = commitment.occurrence;
                  const isExpanded = Boolean(expandedCommitmentIds[commitment.id]);
                  const hasPendingFx = occ?.shares.some((s) => s.status === "pending_fx");
                  const displayAmount = occ?.actual_amount_minor ?? occ?.expected_amount_minor ?? commitment.expected_amount_minor;
                  const status = occ?.status ?? "pending";

                  return (
                    <article
                      key={commitment.id}
                      className="ms-row memory-item"
                      data-expanded={isExpanded || undefined}
                    >
                      <button
                        type="button"
                        className="ms-row-trigger memory-row-trigger"
                        aria-expanded={isExpanded}
                        onClick={() =>
                          setExpandedCommitmentIds((cur) => ({ ...cur, [commitment.id]: !cur[commitment.id] }))
                        }
                      >
                        <span className="ms-row-main">
                          <span className="ms-row-head">
                            <strong>{commitment.name}</strong>
                            <span
                              className={
                                status === "paid"
                                  ? "treasury-pill is-accent"
                                  : status === "skipped"
                                    ? "treasury-pill"
                                    : "treasury-pill is-warning"
                              }
                            >
                              {tm.commitments.statuses[status]}
                            </span>
                            {commitment.is_shared && <span className="treasury-pill">{tm.commitments.sharedBadge}</span>}
                            {hasPendingFx && <span className="treasury-pill is-warning">{tm.commitments.shareStatuses.pending_fx}</span>}
                          </span>
                          <span className="muted memory-row-sub">
                            {occ
                              ? fmt(tm.commitments.dueDateLabel, { date: occ.due_date })
                              : fmt(tm.commitments.dueDayLabel, { day: commitment.due_day })}
                            {" · "}
                            {tm.commitments.kinds[commitment.kind]}
                            {commitment.default_account_name ? ` · ${commitment.default_account_name}` : ""}
                          </span>
                        </span>
                        <span className="ms-row-trailing">
                          <strong className="treasury-amount">{money(displayAmount, commitment.currency)}</strong>
                          <ChevronDown size={16} className="ms-row-chevron" aria-hidden />
                        </span>
                      </button>

                      {isExpanded && (
                        <div className="ms-row-panel">
                          <div className="ms-row-actions">
                            {occ && status === "pending" && (
                              <>
                                <button
                                  type="button"
                                  className="primary compact"
                                  disabled={busy}
                                  onClick={() => setSettleOccModal({ commitment, occurrence: occ })}
                                >
                                  {tm.commitments.payAction}
                                </button>
                                <button
                                  type="button"
                                  className="secondary compact"
                                  disabled={busy}
                                  onClick={() => {
                                    void runMutation(
                                      "treasury_memory_settle_occurrence",
                                      { p_occurrence_id: occ.id, p_payload: { status: "skipped" } },
                                      tm.settleError,
                                    );
                                  }}
                                >
                                  {tm.commitments.skipAction}
                                </button>
                              </>
                            )}
                            {occ && status === "skipped" && (
                              <button
                                type="button"
                                className="secondary compact"
                                disabled={busy}
                                onClick={() => {
                                  void runMutation(
                                    "treasury_memory_settle_occurrence",
                                    { p_occurrence_id: occ.id, p_payload: { status: "pending" } },
                                    tm.settleError,
                                  );
                                }}
                              >
                                {tm.commitments.reopenAction}
                              </button>
                            )}
                            {occ?.journal_entry_id && (
                              <span className="treasury-pill is-accent">{tm.commitments.linkedEntryBadge}</span>
                            )}
                            <button
                              type="button"
                              className="secondary compact"
                              disabled={busy}
                              onClick={() => setCommitmentModal({ open: true, editing: commitment })}
                            >
                              <Pencil size={13} aria-hidden />
                              {tm.commitments.editAction}
                            </button>
                            {commitment.active && (
                              <button
                                type="button"
                                className="ghost danger-text compact ms-row-dismiss"
                                disabled={busy}
                                onClick={() => {
                                  void runMutation(
                                    "treasury_memory_archive_commitment",
                                    { p_id: commitment.id },
                                    tm.saveError,
                                  );
                                }}
                              >
                                <Archive size={13} aria-hidden />
                                {tm.commitments.archiveAction}
                              </button>
                            )}
                          </div>

                          {commitment.is_shared && occ && occ.shares.length > 0 && (
                            <div className="memory-subledger">
                              <h4 className="treasury-metric-label">{tm.commitments.sharesHeading}</h4>
                              <ul className="memory-share-list">
                                {occ.shares.map((share) => (
                                  <li key={share.id} className="memory-share-row">
                                    <div className="memory-share-info">
                                      <strong>{share.participant_name}</strong>
                                      <span
                                        className={
                                          share.status === "paid" || share.status === "prepaid"
                                            ? "treasury-pill is-accent"
                                            : share.status === "pending_fx" || share.status === "overdue"
                                              ? "treasury-pill is-warning"
                                              : "treasury-pill"
                                        }
                                      >
                                        {tm.commitments.shareStatuses[share.status]}
                                      </span>
                                      <span className="muted treasury-amount">
                                        {share.settled_cop_minor !== null
                                          ? `${tm.commitments.settledCop}: ${money(share.settled_cop_minor, "COP")}`
                                          : share.expected_cop_minor !== null
                                            ? `${tm.commitments.expectedCop}: ${money(share.expected_cop_minor, "COP")}`
                                            : share.source_amount_minor !== null
                                              ? money(share.source_amount_minor, share.source_currency)
                                              : "—"}
                                      </span>
                                    </div>
                                    <div className="memory-share-actions">
                                      {share.status !== "paid" && share.status !== "waived" && (
                                        <button
                                          type="button"
                                          className="secondary compact"
                                          disabled={busy}
                                          onClick={() => setSettleShareModal({ commitmentName: commitment.name, share })}
                                        >
                                          {tm.commitments.confirmCopCollect}
                                        </button>
                                      )}
                                    </div>
                                  </li>
                                ))}
                              </ul>
                            </div>
                          )}
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </section>
          )}

          {tab === "ious" && (
            <section className="memory-list" aria-label={tm.tabs.ious}>
              <div className="segments memory-subfilter" role="group" aria-label={tm.ious.directionLabel}>
                <button type="button" aria-pressed={iouFilter === "all"} onClick={() => setIouFilter("all")}>
                  {tm.ious.filterAll}
                </button>
                <button type="button" aria-pressed={iouFilter === "i_owe"} onClick={() => setIouFilter("i_owe")}>
                  {tm.ious.directions.i_owe}
                </button>
                <button type="button" aria-pressed={iouFilter === "owed_to_me"} onClick={() => setIouFilter("owed_to_me")}>
                  {tm.ious.directions.owed_to_me}
                </button>
              </div>

              {filteredIous.length === 0 ? (
                <p className="card muted memory-empty-state">{tm.ious.empty}</p>
              ) : (
                filteredIous.map((iou) => {
                  const isOpen = iou.status === "open" || iou.status === "partial";
                  return (
                    <article key={iou.id} className="card memory-card-row">
                      <div className="memory-card-row-main">
                        <div className="ms-row-head">
                          <strong>{iou.counterparty}</strong>
                          <span className={iou.direction === "i_owe" ? "treasury-pill is-warning" : "treasury-pill"}>
                            {tm.ious.directions[iou.direction]}
                          </span>
                          <span className={iou.status === "settled" ? "treasury-pill is-accent" : "treasury-pill"}>
                            {tm.ious.statuses[iou.status]}
                          </span>
                        </div>
                        <p className="muted memory-row-sub">
                          {iou.description}
                          {iou.due_date ? ` · ${iou.due_date}` : ""}
                        </p>
                        <small className="muted treasury-amount">
                          {fmt(tm.ious.remainingOf, {
                            remaining: money(iou.remaining_minor, iou.currency),
                            principal: money(iou.principal_minor, iou.currency),
                          })}
                        </small>
                      </div>
                      <div className="memory-card-row-actions">
                        <strong className={iou.direction === "i_owe" && isOpen ? "treasury-amount is-debt" : "treasury-amount"}>
                          {money(iou.remaining_minor, iou.currency)}
                        </strong>
                        <div className="ms-row-actions">
                          {isOpen && (
                            <>
                              <button
                                type="button"
                                className="primary compact"
                                disabled={busy}
                                onClick={() => setSettleIouModal({ iou, mode: "settle" })}
                              >
                                {tm.ious.settleAction}
                              </button>
                              <button
                                type="button"
                                className="ghost danger-text compact"
                                disabled={busy}
                                onClick={() => setSettleIouModal({ iou, mode: "forgive" })}
                              >
                                {tm.ious.forgiveAction}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="secondary compact"
                            disabled={busy}
                            onClick={() => setIouModal({ open: true, editing: iou })}
                          >
                            <Pencil size={13} aria-hidden />
                            {tm.ious.editAction}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </section>
          )}

          {tab === "installments" && (
            <section className="memory-list" aria-label={tm.tabs.installments}>
              {!hasCreditCards && <p className="muted">{tm.installments.noCardsHint}</p>}
              {overview.installment_plans.length === 0 ? (
                <p className="card muted memory-empty-state">{tm.installments.empty}</p>
              ) : (
                overview.installment_plans.map((plan) => {
                  const pct = Math.min(100, Math.round((plan.paid_installments * 100) / Math.max(1, plan.installment_count)));
                  const remainingInstallments = Math.max(0, plan.installment_count - plan.paid_installments);
                  const remainingMinor = remainingInstallments * plan.monthly_amount_minor;
                  return (
                    <article key={plan.id} className="card memory-card-row">
                      <div className="memory-card-row-main">
                        <div className="ms-row-head">
                          <strong>{plan.merchant}</strong>
                          <span className="treasury-pill">{plan.account_name}</span>
                          <span className={plan.status === "paid_off" ? "treasury-pill is-accent" : "treasury-pill"}>
                            {tm.installments.statuses[plan.status]}
                          </span>
                        </div>
                        <div className="treasury-utilization">
                          <div className="treasury-util-track" aria-hidden>
                            <span
                              className="treasury-util-fill"
                              style={{ width: `${pct}%` }}
                              data-tier={plan.status === "paid_off" ? undefined : pct >= 80 ? "warning" : undefined}
                            />
                          </div>
                          <small className="treasury-amount">
                            {fmt(tm.installments.progressLabel, { paid: plan.paid_installments, total: plan.installment_count })}
                            {" · "}
                            {fmt(tm.installments.remainingTotal, { amount: money(remainingMinor, plan.currency) })}
                          </small>
                        </div>
                      </div>

                      <div className="memory-card-row-actions">
                        <strong className="treasury-amount">
                          {fmt(tm.installments.monthlyImpact, { amount: money(plan.monthly_amount_minor, plan.currency) })}
                        </strong>
                        <div className="ms-row-actions">
                          {plan.status === "active" && (
                            <button
                              type="button"
                              className="primary compact"
                              disabled={busy}
                              onClick={() => {
                                void runMutation(
                                  "treasury_memory_advance_installment",
                                  { p_id: plan.id, p_delta: 1 },
                                  tm.saveError,
                                );
                              }}
                            >
                              {tm.installments.advanceAction}
                            </button>
                          )}
                          {plan.status !== "cancelled" && plan.paid_installments > 0 && (
                            <button
                              type="button"
                              className="secondary compact"
                              disabled={busy}
                              onClick={() => {
                                void runMutation(
                                  "treasury_memory_advance_installment",
                                  { p_id: plan.id, p_delta: -1 },
                                  tm.saveError,
                                );
                              }}
                            >
                              {tm.installments.rewindAction}
                            </button>
                          )}
                          <button
                            type="button"
                            className="secondary compact"
                            disabled={busy}
                            onClick={() => setInstallmentModal({ open: true, editing: plan })}
                          >
                            <Pencil size={13} aria-hidden />
                            {tm.installments.editAction}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </section>
          )}

          {tab === "funds" && (
            <section className="memory-list" aria-label={tm.tabs.funds}>
              {overview.sinking_funds.length === 0 ? (
                <p className="card muted memory-empty-state">{tm.funds.empty}</p>
              ) : (
                overview.sinking_funds.map((fund) => {
                  const pct = Math.min(100, Math.round((fund.allocated_minor * 100) / Math.max(1, fund.target_minor)));
                  return (
                    <article key={fund.id} className="card memory-card-row">
                      <div className="memory-card-row-main">
                        <div className="ms-row-head">
                          <strong>{fund.name}</strong>
                          <span className="treasury-pill">{fund.currency}</span>
                          {fund.archived && <span className="treasury-pill">{tr.vaultTabs.archived}</span>}
                          {fund.target_date && (
                            <span className="muted memory-row-sub">{fmt(tm.funds.targetDateLabel, { date: fund.target_date })}</span>
                          )}
                        </div>
                        <div className="treasury-utilization">
                          <div className="treasury-util-track" aria-hidden>
                            <span className="treasury-util-fill" style={{ width: `${pct}%` }} />
                          </div>
                          <small className="treasury-amount">
                            {fmt(tm.funds.progressOf, {
                              allocated: money(fund.allocated_minor, fund.currency),
                              target: money(fund.target_minor, fund.currency),
                              pct,
                            })}
                          </small>
                        </div>
                      </div>

                      <div className="memory-card-row-actions">
                        <strong className="treasury-amount">{money(fund.allocated_minor, fund.currency)}</strong>
                        <div className="ms-row-actions">
                          {!fund.archived && fund.currency === "COP" && (
                            <>
                              <button
                                type="button"
                                className="secondary compact"
                                disabled={busy}
                                onClick={() => {
                                  void runMutation(
                                    "treasury_memory_save_sinking_fund",
                                    { p_payload: { id: fund.id, allocation_delta_minor: QUICK_ALLOC_STEP_COP_MINOR } },
                                    tm.saveError,
                                  );
                                }}
                              >
                                {tm.funds.quickAdd}
                              </button>
                              <button
                                type="button"
                                className="secondary compact"
                                disabled={busy || fund.allocated_minor < QUICK_ALLOC_STEP_COP_MINOR}
                                onClick={() => {
                                  void runMutation(
                                    "treasury_memory_save_sinking_fund",
                                    { p_payload: { id: fund.id, allocation_delta_minor: -QUICK_ALLOC_STEP_COP_MINOR } },
                                    tm.saveError,
                                  );
                                }}
                              >
                                {tm.funds.quickSub}
                              </button>
                            </>
                          )}
                          <button
                            type="button"
                            className="secondary compact"
                            disabled={busy}
                            onClick={() => setFundModal({ open: true, editing: fund })}
                          >
                            <Pencil size={13} aria-hidden />
                            {tm.funds.editAction}
                          </button>
                          <button
                            type="button"
                            className="ghost compact"
                            disabled={busy}
                            onClick={() => {
                              void runMutation(
                                "treasury_memory_save_sinking_fund",
                                { p_payload: { id: fund.id, archived: !fund.archived } },
                                tm.saveError,
                              );
                            }}
                          >
                            {fund.archived ? <ArchiveRestore size={13} aria-hidden /> : <Archive size={13} aria-hidden />}
                            {fund.archived ? tm.funds.restoreAction : tm.funds.archiveAction}
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })
              )}
            </section>
          )}

          {tab === "simulators" && (
            <MemorySimulators
              summary={summary}
              sinkingFunds={overview.sinking_funds}
              privacyMode={privacyMode}
            />
          )}
        </>
      )}

      {commitmentModal.open && (
        <CommitmentModal
          initial={commitmentModal.editing}
          accounts={accounts}
          systemAccounts={systemAccounts}
          busy={busy}
          onSave={async (payload) => {
            const err = await runMutation("treasury_memory_save_commitment", { p_payload: payload }, tm.saveError);
            if (!err) setCommitmentModal({ open: false, editing: null });
            return err;
          }}
          onClose={() => setCommitmentModal({ open: false, editing: null })}
        />
      )}

      {settleOccModal && (
        <SettleOccurrenceModal
          commitment={settleOccModal.commitment}
          occurrence={settleOccModal.occurrence}
          accounts={accounts}
          busy={busy}
          onSettle={async (occurrenceId, payload) => {
            const err = await runMutation(
              "treasury_memory_settle_occurrence",
              { p_occurrence_id: occurrenceId, p_payload: payload },
              tm.settleError,
              true,
            );
            if (!err) setSettleOccModal(null);
            return err;
          }}
          onClose={() => setSettleOccModal(null)}
        />
      )}

      {settleShareModal && (
        <SettleShareModal
          commitmentName={settleShareModal.commitmentName}
          share={settleShareModal.share}
          accounts={accounts}
          busy={busy}
          onSettle={async (shareId, payload) => {
            const err = await runMutation(
              "treasury_memory_settle_shared_share",
              { p_share_id: shareId, p_payload: payload },
              tm.settleError,
              Boolean(payload.target_account_id),
            );
            if (!err) setSettleShareModal(null);
            return err;
          }}
          onClose={() => setSettleShareModal(null)}
        />
      )}

      {iouModal.open && (
        <IouModal
          initial={iouModal.editing}
          accounts={accounts}
          busy={busy}
          onSave={async (payload) => {
            const err = await runMutation(
              "treasury_memory_save_iou",
              { p_payload: payload },
              tm.saveError,
              Boolean(payload.opening_account_id),
            );
            if (!err) setIouModal({ open: false, editing: null });
            return err;
          }}
          onClose={() => setIouModal({ open: false, editing: null })}
        />
      )}

      {settleIouModal && (
        <SettleIouModal
          iou={settleIouModal.iou}
          accounts={accounts}
          mode={settleIouModal.mode}
          busy={busy}
          onSettle={async (iouId, payload) => {
            const err = await runMutation(
              "treasury_memory_settle_iou",
              { p_iou_id: iouId, p_payload: payload },
              tm.settleError,
              Boolean(payload.account_id),
            );
            if (!err) setSettleIouModal(null);
            return err;
          }}
          onClose={() => setSettleIouModal(null)}
        />
      )}

      {installmentModal.open && (
        <InstallmentModal
          initial={installmentModal.editing}
          accounts={accounts}
          busy={busy}
          onSave={async (payload) => {
            const err = await runMutation("treasury_memory_save_installment", { p_payload: payload }, tm.saveError);
            if (!err) setInstallmentModal({ open: false, editing: null });
            return err;
          }}
          onClose={() => setInstallmentModal({ open: false, editing: null })}
        />
      )}

      {fundModal.open && (
        <SinkingFundModal
          initial={fundModal.editing}
          busy={busy}
          onSave={async (payload) => {
            const err = await runMutation("treasury_memory_save_sinking_fund", { p_payload: payload }, tm.saveError);
            if (!err) setFundModal({ open: false, editing: null });
            return err;
          }}
          onClose={() => setFundModal({ open: false, editing: null })}
        />
      )}
    </div>
  );
}
