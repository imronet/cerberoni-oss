"use client";

import { ChevronDown, Eye, EyeOff, Filter, Plus, RefreshCw, RotateCcw, Search, SlidersHorizontal, Tag, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { BRAND } from "@/lib/branding";
import { ledgerCategoryLabel, systemAccountLabel } from "@/lib/treasury/display-labels";
import {
  formatMinorCurrency,
  ledgerHeadlineAmount,
  maskMonetaryValue,
  type TreasuryAccountSummary,
  type TreasuryCurrency,
  type TreasuryEntryKind,
  type TreasuryJournalEntry,
  type TreasurySystemAccount,
} from "@/lib/treasury/ledger";
import {
  entryDisplayTitle,
  entryRawDescription,
  isEntryReclassifiable,
  type TreasuryCategorizationRule,
} from "@/lib/treasury/recategorizer";
import type { StatementImportBatchSummary } from "@/lib/treasury/importers/types";
import { useI18n } from "../i18n-provider";
import WorkspaceLibrary from "../workspace-library";
import { WorkspaceComposer, WorkspaceWelcome } from "../workspace-ui";
import { WorkspaceMosaic } from "../workspace-mosaic";
import ImportHistoryPanel from "./import-history-panel";
import RecategorizeModal, { type ReclassifyPayload, type SaveRulePayload } from "./recategorize-modal";
import RulesModal from "./rules-modal";
import SentinelPanel from "./sentinel-panel";

type LedgerStatusTab = "all" | "reconciled" | "provisional";
type LedgerKindFilter = "all" | "expense" | "income" | "transfer" | "card_payment" | "fx_conversion";

function ReverseEntryDialog({
  entry,
  busy,
  onConfirm,
  onClose,
}: {
  entry: TreasuryJournalEntry;
  busy: boolean;
  onConfirm: (reason: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    inputRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog?.open) dialog.close();
      openerRef.current?.focus({ preventScroll: true });
    };
  }, []);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    const err = await onConfirm(reason.trim());
    if (err) setError(err);
  }

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal"
      aria-labelledby="treasury-reverse-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <header className="treasury-modal-header">
        <div>
          <p className="oracle-monitor-kicker">THE TREASURY / APPEND-ONLY</p>
          <h2 id="treasury-reverse-title">{tr.reverseModalTitle}</h2>
        </div>
        <button type="button" className="icon-button outline" aria-label={t.common.close} disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>

      <p className="muted">{tr.reverseModalDesc}</p>
      <p><strong>{entryDisplayTitle(entry)}</strong> · {entry.booking_date}</p>

      <form className="treasury-form" onSubmit={(event) => { void handleSubmit(event); }}>
        <label className="treasury-field">
          <span>{tr.reverseReasonLabel}</span>
          <input
            ref={inputRef}
            type="text"
            maxLength={120}
            placeholder={tr.reverseReasonPlaceholder}
            value={reason}
            disabled={busy}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>

        {error && <p className="error" role="alert">{error}</p>}

        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="submit" className="danger" disabled={busy}>
            {busy ? t.common.saving : tr.confirmReverseAction}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export default function LedgerView({
  entries,
  total,
  hasMore,
  query,
  onQueryChange,
  accounts,
  systemAccounts,
  rules,
  importBatches,
  loading,
  refreshing,
  busy,
  error,
  migrationMissing,
  privacyMode,
  onTogglePrivacy,
  statusTab,
  kindFilter,
  accountFilter,
  uncategorizedOnly,
  onStatusTabChange,
  onKindFilterChange,
  onAccountFilterChange,
  onUncategorizedOnlyChange,
  onLoadMore,
  onRefresh,
  onRecordEntry,
  onImportStatement,
  onReclassifyEntry,
  onReclassifyBatch,
  onSaveRule,
  onDeleteRule,
  onReverseEntry,
  onRevertBatch,
  onSentinelPromoted,
  onRequireAal2,
}: {
  entries: readonly TreasuryJournalEntry[];
  total: number;
  hasMore: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  accounts: readonly TreasuryAccountSummary[];
  systemAccounts: readonly TreasurySystemAccount[];
  rules: readonly TreasuryCategorizationRule[];
  importBatches: readonly StatementImportBatchSummary[];
  loading: boolean;
  refreshing: boolean;
  busy: boolean;
  error: string | null;
  migrationMissing: boolean;
  privacyMode: boolean;
  onTogglePrivacy: () => void;
  statusTab: LedgerStatusTab;
  kindFilter: LedgerKindFilter;
  accountFilter: string;
  uncategorizedOnly: boolean;
  onStatusTabChange: (tab: LedgerStatusTab) => void;
  onKindFilterChange: (kind: LedgerKindFilter) => void;
  onAccountFilterChange: (accountId: string) => void;
  onUncategorizedOnlyChange: (next: boolean) => void;
  onLoadMore: () => void;
  onRefresh: () => void;
  onRecordEntry: () => void;
  onImportStatement: () => void;
  onReclassifyEntry: (entryId: string, payload: ReclassifyPayload) => Promise<string | null>;
  onReclassifyBatch: (entryIds: string[], payload: ReclassifyPayload) => Promise<string | null>;
  onSaveRule: (payload: SaveRulePayload) => Promise<string | null>;
  onDeleteRule: (ruleId: string) => Promise<string | null>;
  onReverseEntry: (entryId: string, reason: string) => Promise<string | null>;
  onRevertBatch: (batchId: string, reason: string) => Promise<string | null>;
  onSentinelPromoted: () => Promise<unknown>;
  onRequireAal2?: () => void;
}) {
  const { intlLocale, t } = useI18n();
  const tr = t.treasury;
  const rc = tr.recategorizer;

  const money = (minor: number, currency: TreasuryCurrency, options?: { signed?: boolean }) =>
    maskMonetaryValue(formatMinorCurrency(minor, currency, options), privacyMode);

  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [reversingEntry, setReversingEntry] = useState<TreasuryJournalEntry | null>(null);
  const [reclassifyingEntry, setReclassifyingEntry] = useState<TreasuryJournalEntry | null>(null);
  const [rulesModalOpen, setRulesModalOpen] = useState(false);

  const dayFormat = useMemo(
    () => new Intl.DateTimeFormat(intlLocale, { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" }),
    [intlLocale],
  );

  const tabs = [
    { id: "all" as const, label: tr.ledgerTabs.all },
    { id: "reconciled" as const, label: tr.ledgerTabs.reconciled },
    { id: "provisional" as const, label: tr.ledgerTabs.provisional },
  ];

  const sorts: { id: LedgerKindFilter; label: string }[] = [
    { id: "all", label: tr.kindFilters.all },
    { id: "expense", label: tr.kindFilters.expense },
    { id: "income", label: tr.kindFilters.income },
    { id: "transfer", label: tr.kindFilters.transfer },
    { id: "card_payment", label: tr.kindFilters.card_payment },
    { id: "fx_conversion", label: tr.kindFilters.fx_conversion },
  ];

  const telemetry = loading
    ? undefined
    : fmt(tr.ledgerTelemetry, {
        count: entries.length,
        total,
      });
  const canImport = !busy && !migrationMissing && accounts.some((account) => !account.is_archived);

  const composer = (
    <WorkspaceComposer
      onSubmit={(event) => { event.preventDefault(); }}
      label={tr.filterLedgerLabel}
      icon={Search}
      action={tr.filterAction}
      field={{
        id: "treasury-ledger-query",
        type: "search",
        placeholder: tr.filterLedgerPlaceholder,
        maxLength: 100,
        value: query,
        onChange: (event) => { onQueryChange(event.target.value); setSelectedKey(null); },
      }}
    />
  );

  function kindBadgeLabel(kind: TreasuryEntryKind): string {
    return tr.entryKinds[kind];
  }

  return <>
    <WorkspaceMosaic
      intro={<WorkspaceWelcome symbol="treasury" title={BRAND.navigation.treasury} description={tr.ledgerIntro} />}
      composer={composer}
      side={<SentinelPanel accounts={accounts} rules={rules} privacyMode={privacyMode}
        onPromoted={onSentinelPromoted} onRequireAal2={onRequireAal2} />}
      primary={<WorkspaceLibrary
      id="treasury-ledger-title"
      title={tr.ledgerTitle}
      mode="list"
      scrollHeader
      tabs={tabs}
      activeTab={statusTab}
      onTabChange={(next) => { onStatusTabChange(next); setSelectedKey(null); }}
      tabsLabel={tr.ledgerStatusLabel}
      sorts={sorts}
      activeSort={kindFilter}
      onSortChange={(next) => { onKindFilterChange(next); setSelectedKey(null); }}
      sortsLabel={tr.entryKindLabel}
      telemetry={telemetry}
      headerActions={<>
        <button
          type="button"
          className={`secondary compact treasury-filter-pill${uncategorizedOnly ? " is-active" : ""}`}
          aria-pressed={uncategorizedOnly}
          disabled={migrationMissing}
          onClick={() => { onUncategorizedOnlyChange(!uncategorizedOnly); setSelectedKey(null); }}
        >
          <Filter size={13} aria-hidden />
          {rc.uncategorizedFilter}
        </button>
        {accounts.length > 0 && (
          <select
            className="treasury-account-filter"
            aria-label={tr.accountFilterLabel}
            value={accountFilter}
            onChange={(event) => { onAccountFilterChange(event.target.value); setSelectedKey(null); }}
          >
            <option value="">{tr.allAccountsOption}</option>
            {accounts.map((acc) => (
              <option key={acc.id} value={acc.id}>
                {acc.name} ({acc.currency})
              </option>
            ))}
          </select>
        )}
        <button
          type="button"
          className="secondary compact treasury-rules-btn"
          disabled={migrationMissing}
          onClick={() => setRulesModalOpen(true)}
        >
          <SlidersHorizontal size={13} aria-hidden />
          {rc.rulesButton}
          {rules.length > 0 && <span className="sentinel-tab-badge">{rules.length}</span>}
        </button>
        <button
          type="button"
          className="icon-button outline treasury-privacy-btn"
          aria-pressed={privacyMode}
          aria-label={privacyMode ? tr.showAmountsLabel : tr.hideAmountsLabel}
          title={privacyMode ? tr.showAmountsLabel : tr.hideAmountsLabel}
          onClick={onTogglePrivacy}
        >
          {privacyMode ? <EyeOff size={14} aria-hidden /> : <Eye size={14} aria-hidden />}
        </button>
        <button
          type="button"
          className="secondary compact treasury-primary-btn"
          disabled={!canImport}
          onClick={onImportStatement}
        >
          <Upload size={14} aria-hidden />
          {tr.importStatementAction}
        </button>
        <button
          type="button"
          className="secondary compact treasury-primary-btn"
          disabled={!canImport}
          onClick={onRecordEntry}
        >
          <Plus size={14} aria-hidden />
          {tr.recordEntryShortAction}
        </button>
        <button
          type="button"
          className="icon-button outline workspace-library-sync-btn"
          aria-label={tr.refreshLabel}
          title={tr.refreshLabel}
          disabled={loading || refreshing || busy}
          onClick={onRefresh}
        >
          <RefreshCw size={14} className={loading || refreshing ? "spinning" : undefined} aria-hidden />
        </button>
      </>}
      headerNotice={<>
        {error && <p className="error" role="alert">{error}</p>}
        <ImportHistoryPanel
          batches={importBatches}
          privacyMode={privacyMode}
          busy={busy}
          onRevertBatch={onRevertBatch}
        />
      </>}
      items={entries}
      getKey={(entry) => entry.id}
      getGroupLabel={(entry) => dayFormat.format(new Date(`${entry.booking_date}T00:00:00Z`))}
      selectedKey={selectedKey}
      onSelect={setSelectedKey}
      closeLabel={t.common.close}
      detailTitle={(entry) => entryDisplayTitle(entry)}
      loading={loading}
      loadingState={<p className="muted workspace-library-empty" role="status">{tr.loadingLedger}</p>}
      emptyState={migrationMissing ? (
        <p className="muted workspace-library-empty">{tr.migrationPending}</p>
      ) : entries.length === 0 ? (
        <div className="workspace-library-empty">
          <p className="muted">{tr.emptyLedger}</p>
          {accounts.some((a) => !a.is_archived) && (
            <button type="button" className="secondary compact" onClick={onRecordEntry}>
              <Plus size={14} aria-hidden /> {tr.recordEntryShortAction}
            </button>
          )}
        </div>
      ) : (
        <p className="muted workspace-library-empty">{tr.noLedgerMatches}</p>
      )}
      footer={hasMore ? (
        <div className="archive-footer">
          <button type="button" className="secondary load-more" disabled={loading || refreshing} onClick={onLoadMore}>
            {tr.loadMoreEntries}
          </button>
        </div>
      ) : undefined}
      renderRow={(entry, { selected, onToggle, buttonRef }) => {
        const headline = ledgerHeadlineAmount(entry);
        const title = entryDisplayTitle(entry);
        const realAccounts = entry.postings.filter((p) => !p.is_system).map((p) => p.account_name);
        const firstPosting = entry.postings[0];
        const accountLine = realAccounts.length > 0
          ? realAccounts.join(" -> ")
          : firstPosting ? systemAccountLabel(firstPosting.account_name, tr) : "";
        const isNeutral = entry.entry_kind === "transfer" || entry.entry_kind === "card_payment" || entry.entry_kind === "fx_conversion";
        const amountClass = isNeutral
          ? "treasury-amount"
          : headline && headline.amountMinor > 0
            ? "treasury-amount is-positive"
            : "treasury-amount";

        return (
          <button
            ref={buttonRef}
            type="button"
            className="workspace-library-row treasury-ledger-row"
            data-selected={selected || undefined}
            aria-expanded={selected}
            onClick={onToggle}
          >
            <span className="treasury-ledger-main">
              <strong>{title}</strong>
              <small>
                {accountLine}
                {entry.category_slug ? ` · ${ledgerCategoryLabel(entry.category_slug, tr)}` : ""}
              </small>
            </span>

            <span className="treasury-ledger-pills">
              <span className="treasury-pill">{kindBadgeLabel(entry.entry_kind)}</span>
              <span className={`treasury-pill${entry.status === "reconciled" ? " is-reconciled" : ""}`}>
                {tr.statuses[entry.status]}
              </span>
              {entry.is_reversed && <span className="treasury-pill is-reversed">{tr.reversedBadge}</span>}
            </span>

            <span className="treasury-ledger-amount-col">
              {headline && (
                <strong className={amountClass}>
                  {money(headline.amountMinor, headline.currency, { signed: !isNeutral })}
                </strong>
              )}
              {headline?.secondary && (
                <small className="treasury-amount">
                  {money(headline.secondary.amountMinor, headline.secondary.currency, { signed: true })}
                </small>
              )}
            </span>

            <ChevronDown className="activity-chevron workspace-library-row-chevron" size={16} aria-hidden />
          </button>
        );
      }}
      renderDetail={(entry) => {
        const canReverse = entry.entry_kind !== "reversal" && entry.status !== "voided" && !entry.is_reversed;
        const { canRename, canRecategorize } = isEntryReclassifiable(entry);
        const title = entryDisplayTitle(entry);
        const rawDesc = entryRawDescription(entry);
        const showRawDesc = rawDesc !== title;
        return (
          <div className="treasury-detail">
            <div className="treasury-detail-head">
              <div>
                <h3>{title}</h3>
                {showRawDesc && (
                  <p className="muted treasury-raw-inline">
                    <span>{rc.rawDescriptionLabel}:</span> <code>{rawDesc}</code>
                  </p>
                )}
                <p className="muted">
                  {entry.booking_date} · {kindBadgeLabel(entry.entry_kind)} · {tr.statuses[entry.status]} · {tr.entrySources[entry.source]}
                </p>
              </div>
            </div>

            <div className="treasury-postings-table-wrap">
              <table className="treasury-postings-table treasury-ledger-postings" role="table">
                <thead role="rowgroup">
                  <tr role="row">
                    <th scope="col" role="columnheader" className="treasury-posting-account">{tr.postingAccountCol}</th>
                    <th scope="col" role="columnheader" className="treasury-posting-currency">{tr.currencyLabel}</th>
                    <th scope="col" role="columnheader" className="treasury-col-right treasury-posting-amount">{tr.postingAmountCol}</th>
                  </tr>
                </thead>
                <tbody role="rowgroup">
                  {entry.postings.map((leg) => (
                    <tr key={leg.id} role="row">
                      <td role="cell" className="treasury-posting-account">
                        <span>{leg.is_system ? systemAccountLabel(leg.account_name, tr) : leg.account_name}</span>
                        {!leg.is_system && <small className="muted"> · {leg.institution}</small>}
                      </td>
                      <td role="cell" className="treasury-posting-currency">{leg.currency}</td>
                      <td role="cell" className={`treasury-col-right treasury-posting-amount treasury-amount${leg.amount_minor > 0 ? " is-debit" : " is-credit"}`}>
                        {money(leg.amount_minor, leg.currency, { signed: true })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="treasury-detail-actions">
              {canRename && (
                <button
                  type="button"
                  className="secondary compact"
                  disabled={busy}
                  onClick={() => setReclassifyingEntry(entry)}
                >
                  <Tag size={14} aria-hidden />
                  {canRecategorize ? rc.reclassifyAction : rc.renameAction}
                </button>
              )}
              {canReverse ? (
                <button
                  type="button"
                  className="cinema-library-delete-btn"
                  disabled={busy}
                  onClick={() => setReversingEntry(entry)}
                >
                  <RotateCcw size={14} aria-hidden />
                  {tr.reverseAction}
                </button>
              ) : (
                <span className="muted">
                  {entry.is_reversed
                    ? tr.alreadyReversedHint
                    : entry.entry_kind === "reversal"
                      ? tr.isReversalHint
                      : tr.cannotReverseHint}
                </span>
              )}
            </div>
          </div>
        );
      }}
    />}
    />

    {reclassifyingEntry && (
      <RecategorizeModal
        entry={reclassifyingEntry}
        systemAccounts={systemAccounts}
        busy={busy}
        onReclassifyEntry={onReclassifyEntry}
        onReclassifyBatch={onReclassifyBatch}
        onSaveRule={onSaveRule}
        onRequireAal2={onRequireAal2}
        onClose={() => setReclassifyingEntry(null)}
      />
    )}

    {rulesModalOpen && (
      <RulesModal
        rules={rules}
        systemAccounts={systemAccounts}
        busy={busy}
        onSaveRule={onSaveRule}
        onDeleteRule={onDeleteRule}
        onClose={() => setRulesModalOpen(false)}
      />
    )}

    {reversingEntry && (
      <ReverseEntryDialog
        entry={reversingEntry}
        busy={busy}
        onConfirm={async (reason) => {
          const err = await onReverseEntry(reversingEntry.id, reason);
          if (!err) setReversingEntry(null);
          return err;
        }}
        onClose={() => setReversingEntry(null)}
      />
    )}
  </>;
}
