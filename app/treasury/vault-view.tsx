"use client";

import {
  Archive,
  ArchiveRestore,
  Eye,
  EyeOff,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Star,
  Upload,
} from "lucide-react";
import { useMemo, useState } from "react";
import { fmt } from "@/lib/i18n";
import { resolveBankBrandAccent } from "@/lib/treasury/brand-accent";
import {
  creditCardUtilization,
  formatMinorCurrency,
  formatMinorCurrencyParts,
  formatUtilizationDisplay,
  groupVaultAccounts,
  isAssetAccount,
  isLiabilityAccount,
  maskMonetaryValue,
  selectTelemetryCurrency,
  summarizeBandByCurrency,
  type TreasuryAccountSummary,
  type TreasuryCurrency,
  type TreasuryCurrencyTotals,
  type VaultBandSubtotal,
  type VaultTabFilter,
} from "@/lib/treasury/ledger";
import { normalizeLibraryText } from "@/lib/workspace-library";
import { useI18n } from "../i18n-provider";
import WorkspaceLibrary, { type WorkspaceLibraryGroup } from "../workspace-library";
import { WorkspaceComposer } from "../workspace-ui";

type CurrencyFilter = "all" | TreasuryCurrency;

export default function VaultView({
  accounts,
  totals,
  loading,
  refreshing,
  busy,
  error,
  migrationMissing,
  privacyMode,
  onTogglePrivacy,
  onRefresh,
  onCreateAccount,
  onEditAccount,
  onArchiveToggle,
  onSecondaryToggle,
  onNewEntryForAccount,
  onImportForAccount,
}: {
  accounts: readonly TreasuryAccountSummary[];
  totals: readonly TreasuryCurrencyTotals[];
  loading: boolean;
  refreshing: boolean;
  busy: boolean;
  error: string | null;
  migrationMissing: boolean;
  privacyMode: boolean;
  onTogglePrivacy: () => void;
  onRefresh: () => void;
  onCreateAccount: () => void;
  onEditAccount: (account: TreasuryAccountSummary) => void;
  onArchiveToggle: (account: TreasuryAccountSummary) => void;
  onSecondaryToggle: (account: TreasuryAccountSummary) => void;
  onNewEntryForAccount: (accountId: string) => void;
  onImportForAccount: (accountId: string) => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;

  const [tab, setTab] = useState<VaultTabFilter>("active");
  const [currencyFilter, setCurrencyFilter] = useState<CurrencyFilter>("all");
  const [query, setQuery] = useState("");
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [secondaryExpanded, setSecondaryExpanded] = useState(false);

  const money = (minor: number, currency: TreasuryCurrency, options?: { signed?: boolean }) =>
    maskMonetaryValue(formatMinorCurrency(minor, currency, options), privacyMode);

  const moneyParts = (minor: number, currency: TreasuryCurrency, options?: { signed?: boolean }) =>
    formatMinorCurrencyParts(minor, currency, { ...options, hidden: privacyMode });

  const presentCurrencies = useMemo(() => {
    const set = new Set<TreasuryCurrency>();
    for (const a of accounts) set.add(a.currency);
    return (["COP", "USD", "EUR"] as const).filter((c) => set.has(c));
  }, [accounts]);

  const filtered = useMemo(() => {
    const needle = normalizeLibraryText(query);
    return accounts.filter((account) => {
      if (tab === "archived") {
        if (!account.is_archived) return false;
      } else {
        if (account.is_archived) return false;
        if (tab === "assets" && !isAssetAccount(account.account_type)) return false;
        if (tab === "liabilities" && !isLiabilityAccount(account.account_type)) return false;
      }
      if (currencyFilter !== "all" && account.currency !== currencyFilter) return false;
      if (!needle) return true;
      const haystack = normalizeLibraryText(
        `${account.name} ${account.institution} ${account.last4 ?? ""} ${account.currency}`,
      );
      return haystack.includes(needle);
    });
  }, [accounts, currencyFilter, query, tab]);

  const grouped = useMemo(
    () => groupVaultAccounts(filtered, { tab, query }),
    [filtered, query, tab],
  );

  const telemetrySelection = useMemo(
    () => selectTelemetryCurrency(totals, currencyFilter),
    [currencyFilter, totals],
  );

  const currencyScopedAccounts = useMemo(
    () => (currencyFilter === "all" ? accounts : accounts.filter((a) => a.currency === currencyFilter)),
    [accounts, currencyFilter],
  );
  const activeCount = currencyScopedAccounts.filter((a) => !a.is_archived).length;
  const archivedCount = currencyScopedAccounts.length - activeCount;
  const totalArchivedCount = accounts.filter((a) => a.is_archived).length;

  const tabs = [
    { id: "active" as const, label: tr.vaultTabs.active, badge: activeCount },
    { id: "assets" as const, label: tr.vaultTabs.assets },
    { id: "liabilities" as const, label: tr.vaultTabs.liabilities },
    ...(totalArchivedCount > 0 ? [{ id: "archived" as const, label: tr.vaultTabs.archived, badge: archivedCount }] : []),
  ];

  const sorts = presentCurrencies.length > 1
    ? [
        { id: "all" as const, label: tr.allCurrencies },
        ...presentCurrencies.map((c) => ({ id: c, label: c })),
      ]
    : undefined;

  const telemetry = loading
    ? undefined
    : fmt(tr.vaultTelemetry, {
        count: filtered.length,
        unit: filtered.length === 1 ? tr.accountSingular : tr.accountPlural,
      });

  function formatBandSubtotals(subtotals: readonly VaultBandSubtotal[]) {
    if (!subtotals.length) return null;
    return (
      <span className="treasury-band-subtotals treasury-amount">
        {subtotals.map((item) => {
          const parts = moneyParts(item.amountMinor, item.currency);
          return (
            <span key={item.currency}>
              {parts.amount}
              <small className="treasury-currency-tag">{parts.currency}</small>
            </span>
          );
        })}
      </span>
    );
  }

  const isSecondaryOpen = secondaryExpanded || grouped.autoExpandSecondary;

  const groups: WorkspaceLibraryGroup<TreasuryAccountSummary>[] = [];
  if (tab === "archived") {
    if (grouped.archivedAccounts.length > 0) {
      groups.push({
        id: "archived",
        title: tr.vaultTabs.archived,
        items: grouped.archivedAccounts,
        summary: formatBandSubtotals(summarizeBandByCurrency(grouped.archivedAccounts, "mixed")),
      });
    }
  } else {
    if (grouped.primaryAssets.length > 0) {
      groups.push({
        id: "primary-assets",
        title: tr.vaultBands.primaryAssets,
        items: grouped.primaryAssets,
        summary: formatBandSubtotals(summarizeBandByCurrency(grouped.primaryAssets, "asset")),
      });
    }
    if (grouped.primaryLiabilities.length > 0) {
      groups.push({
        id: "primary-liabilities",
        title: tr.vaultBands.primaryLiabilities,
        items: grouped.primaryLiabilities,
        summary: formatBandSubtotals(summarizeBandByCurrency(grouped.primaryLiabilities, "liability")),
      });
    }
    if (grouped.secondaryAccounts.length > 0) {
      groups.push({
        id: "secondary-accounts",
        title: tr.vaultBands.secondaryAccounts,
        items: grouped.secondaryAccounts,
        summary: formatBandSubtotals(summarizeBandByCurrency(grouped.secondaryAccounts, "mixed")),
        collapsible: true,
        collapsed: !isSecondaryOpen,
        onToggleCollapse: () => {
          const nextOpen = !isSecondaryOpen;
          setSecondaryExpanded(nextOpen);
          if (!nextOpen && selectedKey && grouped.secondaryAccounts.some((a) => a.id === selectedKey)) {
            setSelectedKey(null);
          }
        },
      });
    }
  }

  const composer = (
    <WorkspaceComposer
      onSubmit={(event) => { event.preventDefault(); }}
      label={tr.filterAccountsLabel}
      icon={Search}
      action={tr.filterAction}
      field={{
        id: "treasury-vault-query",
        type: "search",
        placeholder: tr.filterAccountsPlaceholder,
        maxLength: 100,
        value: query,
        onChange: (event) => setQuery(event.target.value),
      }}
    />
  );

  const activeTelemetry = telemetrySelection.active;

  return (
    <WorkspaceLibrary
      id="treasury-vault-title"
      title={tr.vaultTitle}
      mode="grid"
      className="treasury-vault-library"
      tabs={tabs}
      activeTab={tab}
      onTabChange={(next) => { setTab(next); setSelectedKey(null); }}
      tabsLabel={tr.vaultTabsLabel}
      sorts={sorts}
      activeSort={currencyFilter}
      onSortChange={(next) => { setCurrencyFilter(next); setSelectedKey(null); }}
      sortsLabel={tr.currencyFilterLabel}
      telemetry={telemetry}
      headerActions={<>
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
        <button type="button" className="secondary compact treasury-primary-btn" disabled={busy || migrationMissing} onClick={onCreateAccount}>
          <Plus size={14} aria-hidden />
          {tr.newAccountAction}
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
        {!loading && !migrationMissing && activeTelemetry && (
          <section className="treasury-telemetry-bar" aria-label={tr.summaryHeading}>
            <div className="treasury-telemetry-grid">
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">{tr.liquidCashLabel}</span>
                <strong className="treasury-amount">
                  {moneyParts(activeTelemetry.liquid_cash_minor, activeTelemetry.currency).amount}
                  <small className="treasury-currency-tag">{activeTelemetry.currency}</small>
                </strong>
              </div>
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">{tr.totalDebtLabel}</span>
                <strong className={`treasury-amount${activeTelemetry.credit_debt_minor > 0 ? " is-debt" : ""}`}>
                  {moneyParts(activeTelemetry.credit_debt_minor, activeTelemetry.currency).amount}
                  <small className="treasury-currency-tag">{activeTelemetry.currency}</small>
                </strong>
              </div>
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">{tr.netWorthLabel}</span>
                <strong className="treasury-amount">
                  {moneyParts(activeTelemetry.net_worth_minor, activeTelemetry.currency).amount}
                  <small className="treasury-currency-tag">{activeTelemetry.currency}</small>
                </strong>
                <small className="treasury-metric-sub treasury-amount">
                  {fmt(tr.reconciledVsProvisional, {
                    reconciled: moneyParts(activeTelemetry.reconciled_net_worth_minor, activeTelemetry.currency).amount,
                    provisional: moneyParts(activeTelemetry.provisional_delta_minor, activeTelemetry.currency, { signed: true }).amount,
                  })}
                </small>
              </div>
              <div className="treasury-telemetry-cell">
                <span className="treasury-metric-label">{tr.monthlyNetExpenseLabel}</span>
                <strong className="treasury-amount">
                  {moneyParts(activeTelemetry.monthly_net_expense_minor, activeTelemetry.currency).amount}
                  <small className="treasury-currency-tag">{activeTelemetry.currency}</small>
                </strong>
              </div>
            </div>

            {telemetrySelection.otherNonZero.length > 0 && (
              <div className="treasury-telemetry-other" role="group" aria-label={tr.otherCurrenciesLabel}>
                {telemetrySelection.otherNonZero.map((other) => (
                  <button
                    key={other.currency}
                    type="button"
                    className="treasury-currency-chip treasury-amount"
                    onClick={() => { setCurrencyFilter(other.currency); setSelectedKey(null); }}
                  >
                    <span>{other.currency}</span>
                    <strong>{moneyParts(other.net_worth_minor, other.currency).amount}</strong>
                  </button>
                ))}
              </div>
            )}
          </section>
        )}
      </>}
      items={filtered}
      groups={groups}
      getKey={(item) => item.id}
      accentColor={(account) => resolveBankBrandAccent(account.institution, account.name)}
      scrollHeader
      selectedKey={selectedKey}
      onSelect={setSelectedKey}
      closeLabel={t.common.close}
      detailTitle={(item) => item.name}
      composer={composer}
      loading={loading}
      loadingState={<p className="muted workspace-library-empty" role="status">{tr.loadingVault}</p>}
      emptyState={migrationMissing ? (
        <p className="muted workspace-library-empty">{tr.migrationPending}</p>
      ) : accounts.length === 0 ? (
        <div className="workspace-library-empty">
          <p className="muted">{tr.emptyVault}</p>
          <button type="button" className="secondary compact" onClick={onCreateAccount}>
            <Plus size={14} aria-hidden /> {tr.newAccountAction}
          </button>
        </div>
      ) : (
        <p className="muted workspace-library-empty">{tr.noAccountMatches}</p>
      )}
      renderTile={(account, { selected, onToggle, buttonRef, style }) => {
        const liability = isLiabilityAccount(account.account_type);
        const util = liability ? creditCardUtilization(account.balance_minor, account.credit_limit_minor) : null;
        const utilDisplay = util ? formatUtilizationDisplay(util, account.currency, privacyMode) : null;
        const displayMinor = liability ? Math.max(0, -account.balance_minor) : account.balance_minor;
        const showExemptPill = !liability && account.is_gmf_exempt;
        const showForeignCurrency = account.currency !== "COP";
        const balanceParts = liability && account.balance_minor > 0
          ? moneyParts(account.balance_minor, account.currency, { signed: true })
          : moneyParts(displayMinor, account.currency);

        return (
          <button
            ref={buttonRef}
            type="button"
            className="workspace-library-data-card treasury-account-tile"
            style={style}
            data-selected={selected || undefined}
            aria-expanded={selected}
            onClick={onToggle}
          >
            <div className="treasury-account-tile-top">
              <span className="treasury-account-institution">
                {account.institution}
                {account.last4 ? ` · **** ${account.last4}` : ""}
              </span>
              {(showExemptPill || showForeignCurrency) && (
                <span className="treasury-tile-signals">
                  {showExemptPill && <span className="treasury-pill is-accent">{tr.gmfExemptPill}</span>}
                  {showForeignCurrency && <span className="treasury-pill">{account.currency}</span>}
                </span>
              )}
            </div>

            <div className="treasury-account-tile-body">
              <strong className="treasury-account-title">{account.name}</strong>
              <span className={`treasury-amount treasury-balance-figure${liability && displayMinor > 0 ? " is-debt" : ""}`}>
                {balanceParts.amount}
                <small className="treasury-currency-tag">{balanceParts.currency}</small>
              </span>
            </div>

            {utilDisplay && (
              <div className="treasury-utilization">
                <div
                  className="treasury-util-track"
                  role="progressbar"
                  aria-valuenow={privacyMode ? undefined : utilDisplay.pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={tr.creditUtilizationLabel}
                >
                  <span
                    className="treasury-util-fill"
                    data-tier={utilDisplay.tier}
                    style={{ width: `${utilDisplay.fillWidthPercent}%` }}
                  />
                </div>
                <small className="treasury-amount">{utilDisplay.label}</small>
              </div>
            )}
          </button>
        );
      }}
      renderDetail={(account) => {
        const liability = isLiabilityAccount(account.account_type);
        const util = liability ? creditCardUtilization(account.balance_minor, account.credit_limit_minor) : null;
        const isSecondary = Boolean(account.is_secondary);
        return (
          <div className="treasury-detail">
            <div className="treasury-detail-head">
              <div>
                <h3>{account.name}</h3>
                <p className="muted">
                  {account.institution} · {tr.accountTypes[account.account_type]} · {account.currency}
                  {account.last4 ? ` · **** ${account.last4}` : ""}
                </p>
              </div>
            </div>

            <dl className="treasury-detail-specs">
              <div>
                <dt>{tr.reconciledBalanceLabel}</dt>
                <dd className="treasury-amount">
                  {money(liability ? -account.reconciled_minor : account.reconciled_minor, account.currency)}
                </dd>
              </div>
              <div>
                <dt>{tr.provisionalDeltaLabel}</dt>
                <dd className="treasury-amount">
                  {money(liability ? -account.provisional_minor : account.provisional_minor, account.currency, { signed: true })}
                </dd>
              </div>
              {!liability && (
                <div>
                  <dt>{tr.gmfRegimeLabel}</dt>
                  <dd>{tr.gmfRegimes[account.gmf_regime]}</dd>
                </div>
              )}
              {!liability && account.yield_rate_ea != null && (
                <div>
                  <dt>{tr.vaultDetails.annualYield}</dt>
                  <dd className="treasury-amount">{(account.yield_rate_ea * 100).toFixed(2)}% E.A.</dd>
                </div>
              )}
              {!liability && account.bre_b_key && (
                <div>
                  <dt>{tr.vaultDetails.breBKey}</dt>
                  <dd>{account.bre_b_key}</dd>
                </div>
              )}
              {liability && util && (
                <div>
                  <dt>{tr.vaultDetails.creditLimit}</dt>
                  <dd className="treasury-amount">
                    {money(util.debtMinor, account.currency)} / {money(util.limitMinor, account.currency)} ({privacyMode ? "\u2022\u2022%" : `${Math.round(util.ratio * 100)}%`})
                  </dd>
                </div>
              )}
              {liability && account.cutoff_day != null && (
                <div>
                  <dt>{tr.vaultDetails.cutoffDay}</dt>
                  <dd>{account.cutoff_day}</dd>
                </div>
              )}
              {liability && account.payment_due_day != null && (
                <div>
                  <dt>{tr.vaultDetails.paymentDueDay}</dt>
                  <dd>{account.payment_due_day}</dd>
                </div>
              )}
              {liability && account.interest_rate_ea != null && (
                <div>
                  <dt>{tr.vaultDetails.annualInterest}</dt>
                  <dd className="treasury-amount">{(account.interest_rate_ea * 100).toFixed(2)}% E.A.</dd>
                </div>
              )}
            </dl>

            <div className="treasury-detail-actions">
              {!account.is_archived && (
                <>
                  <button
                    type="button"
                    className="cinema-library-primary-action"
                    disabled={busy}
                    onClick={() => onNewEntryForAccount(account.id)}
                  >
                    <Plus size={14} aria-hidden />
                    {tr.newMovementAction}
                  </button>
                  <button
                    type="button"
                    className="secondary compact"
                    disabled={busy}
                    onClick={() => onImportForAccount(account.id)}
                  >
                    <Upload size={14} aria-hidden />
                    {tr.importStatementAction}
                  </button>
                </>
              )}
              <button
                type="button"
                className="secondary compact"
                disabled={busy}
                onClick={() => onEditAccount(account)}
              >
                <Pencil size={14} aria-hidden />
                {tr.editAction}
              </button>
              {!account.is_archived && (
                <button
                  type="button"
                  className="secondary compact"
                  disabled={busy}
                  onClick={() => onSecondaryToggle(account)}
                >
                  {isSecondary
                    ? <><Star size={14} aria-hidden /> {tr.promoteToPrimaryAction}</>
                    : <><Layers size={14} aria-hidden /> {tr.moveToSecondaryAction}</>}
                </button>
              )}
              <button
                type="button"
                className="secondary compact"
                disabled={busy}
                onClick={() => onArchiveToggle(account)}
              >
                {account.is_archived
                  ? <><ArchiveRestore size={14} aria-hidden /> {tr.restoreAction}</>
                  : <><Archive size={14} aria-hidden /> {tr.archiveAction}</>}
              </button>
            </div>
          </div>
        );
      }}
    />
  );
}
