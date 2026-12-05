"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isStepUpRequiredError } from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import type {
  TreasuryAccountSummary,
  TreasuryEntryPayload,
  TreasuryJournalEntry,
  TreasuryVaultOverview,
} from "@/lib/treasury/ledger";
import type { StatementImportBatchSummary } from "@/lib/treasury/importers/types";
import type { ImportBatchRpcPayload } from "@/lib/treasury/reconcile";
import { ledgerSearchLabels } from "@/lib/treasury/display-labels";
import type { CardAlias } from "@/lib/treasury/card-aliases";
import type { TreasuryCategorizationRule } from "@/lib/treasury/recategorizer";
import { useI18n } from "../i18n-provider";
import InnerSanctumGate, { type InnerSanctumContext } from "../inner-sanctum-gate";
import AccountModal from "./account-modal";
import EntryModal from "./entry-modal";
import ImportStatementModal from "./import-modal";
import LedgerView from "./ledger-view";
import MemoryPanel from "./memory-panel";
import type { ReclassifyPayload, SaveRulePayload } from "./recategorize-modal";
import VaultView from "./vault-view";

const LEDGER_PAGE_SIZE = 30;
const PRIVACY_STORAGE_KEY = "cerberoni.treasury.privacy";
type LedgerCursor = Pick<TreasuryJournalEntry, "booking_date" | "created_at" | "id">;

function readInitialPrivacyMode(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage.getItem(PRIVACY_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

function TreasuryWorkspace({
  view,
  mfa,
  ownerDisplayNames,
}: {
  view: "vault" | "ledger" | "memory";
  mfa: InnerSanctumContext;
  ownerDisplayNames?: readonly (string | null | undefined)[];
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const refreshMfa = mfa.refresh;

  const [privacyMode, setPrivacyMode] = useState<boolean>(readInitialPrivacyMode);
  const togglePrivacyMode = useCallback(() => {
    setPrivacyMode((prev) => {
      const next = !prev;
      try {
        window.localStorage.setItem(PRIVACY_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage quota / private mode failures.
      }
      return next;
    });
  }, []);

  const [overview, setOverview] = useState<TreasuryVaultOverview>({
    accounts: [],
    system_accounts: [],
    totals_by_currency: [],
  });
  const vaultLoadedRef = useRef(false);
  const [vaultLoading, setVaultLoading] = useState(true);
  const [vaultRefreshing, setVaultRefreshing] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);
  const [migrationMissing, setMigrationMissing] = useState(false);

  const [entries, setEntries] = useState<TreasuryJournalEntry[]>([]);
  const [ledgerTotal, setLedgerTotal] = useState(0);
  const [nextCursor, setNextCursor] = useState<LedgerCursor | null>(null);
  const [query, setQuery] = useState("");
  const [ledgerQuery, setLedgerQuery] = useState("");
  const searchLabels = useMemo(() => ledgerSearchLabels(tr), [tr]);
  const ledgerRequest = useRef<AbortController | null>(null);
  const refreshCurrentLedger = useRef<() => Promise<void>>(async () => {});
  const ledgerLoadedRef = useRef(false);
  const [ledgerLoading, setLedgerLoading] = useState(true);
  const [ledgerRefreshing, setLedgerRefreshing] = useState(false);
  const [ledgerError, setLedgerError] = useState<string | null>(null);
  const [statusTab, setStatusTab] = useState<"all" | "reconciled" | "provisional">("all");
  const [kindFilter, setKindFilter] = useState<"all" | "expense" | "income" | "transfer" | "card_payment" | "fx_conversion">("all");
  const [accountFilter, setAccountFilter] = useState("");
  const [uncategorizedOnly, setUncategorizedOnly] = useState(false);
  const [categorizationRules, setCategorizationRules] = useState<TreasuryCategorizationRule[]>([]);

  const [busy, setBusy] = useState(false);
  const [accountModal, setAccountModal] = useState<{ open: boolean; editing: TreasuryAccountSummary | null }>({
    open: false,
    editing: null,
  });
  const [entryModal, setEntryModal] = useState<{ open: boolean; accountId: string | null }>({
    open: false,
    accountId: null,
  });
  const [importModal, setImportModal] = useState<{ open: boolean; accountId: string | null }>({
    open: false,
    accountId: null,
  });
  const [importBatches, setImportBatches] = useState<StatementImportBatchSummary[]>([]);

  const handleRpcFailure = useCallback(
    (rpcError: { code?: string; message?: string }, fallback: string): string => {
      if (isStepUpRequiredError(rpcError) || rpcError.message?.includes("TREASURY_AAL2_REQUIRED")) {
        void refreshMfa();
        return tr.aal2RequiredError;
      }
      if (rpcError.code === "23505" && rpcError.message?.includes("single_gmf_exempt")) {
        return tr.duplicateGmfExemptError;
      }
      if (rpcError.code === "23505" && rpcError.message?.includes("reversal_of")) {
        return tr.alreadyReversedHint;
      }
      if (rpcError.message?.includes("UNBALANCED_JOURNAL_ENTRY")) {
        return tr.unbalancedEntryError;
      }
      return fallback;
    },
    [refreshMfa, tr.aal2RequiredError, tr.alreadyReversedHint, tr.duplicateGmfExemptError, tr.unbalancedEntryError],
  );

  const loadVault = useCallback(async () => {
    if (vaultLoadedRef.current) {
      setVaultRefreshing(true);
    } else {
      setVaultLoading(true);
    }
    setVaultError(null);
    setMigrationMissing(false);
    try {
      const { data, error } = await getSupabase().rpc("treasury_vault_with_aliases");
      if (error?.code === "PGRST202") {
        setMigrationMissing(true);
        return;
      }
      if (error) {
        setVaultError(handleRpcFailure(error, tr.loadVaultError));
        return;
      }
      const payload = (data ?? {}) as Partial<TreasuryVaultOverview> & { aliases?: Record<string, CardAlias[]> };
      setOverview({
        accounts: Array.isArray(payload.accounts) ? payload.accounts.map((account) => ({
          ...account, aliases: payload.aliases?.[account.id] ?? [],
        })) : [],
        system_accounts: Array.isArray(payload.system_accounts) ? payload.system_accounts : [],
        totals_by_currency: Array.isArray(payload.totals_by_currency) ? payload.totals_by_currency : [],
      });
      vaultLoadedRef.current = true;
    } catch {
      setVaultError(tr.loadVaultError);
    } finally {
      setVaultLoading(false);
      setVaultRefreshing(false);
    }
  }, [handleRpcFailure, tr.loadVaultError]);

  useEffect(() => {
    const timer = setTimeout(() => setLedgerQuery(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const loadLedger = useCallback(async (cursor: LedgerCursor | null = null) => {
    ledgerRequest.current?.abort();
    const request = new AbortController();
    ledgerRequest.current = request;
    if (ledgerLoadedRef.current) {
      setLedgerRefreshing(true);
    } else {
      setLedgerLoading(true);
    }
    setLedgerError(null);
    try {
      const { data, error } = await getSupabase().rpc("treasury_ledger_page", {
        p_limit: LEDGER_PAGE_SIZE,
        p_account_id: accountFilter || null,
        p_entry_kind: kindFilter === "all" ? null : kindFilter,
        p_status: statusTab === "all" ? null : statusTab,
        p_query: ledgerQuery || null,
        ...(ledgerQuery ? { p_labels: searchLabels } : {}),
        ...(cursor ? {
          p_before_date: cursor.booking_date, p_before_created_at: cursor.created_at, p_before_id: cursor.id,
        } : {}),
        ...(uncategorizedOnly ? { p_uncategorized_only: true } : {}),
      }).abortSignal(request.signal);
      if (request.signal.aborted) return;
      if (error?.code === "PGRST202") {
        setMigrationMissing(true);
        return;
      }
      if (error) {
        setLedgerError(handleRpcFailure(error, tr.loadLedgerError));
        return;
      }
      const payload = (data ?? {}) as { total?: number; entries?: TreasuryJournalEntry[]; next_cursor?: LedgerCursor };
      const page = Array.isArray(payload.entries) ? payload.entries : [];
      if (!cursor) setLedgerTotal(typeof payload.total === "number" ? payload.total : 0);
      setEntries((current) => cursor ? [...current, ...page] : page);
      setNextCursor(payload.next_cursor ?? null);
      ledgerLoadedRef.current = true;
    } catch {
      if (!request.signal.aborted) setLedgerError(tr.loadLedgerError);
    } finally {
      if (!request.signal.aborted) {
        setLedgerLoading(false);
        setLedgerRefreshing(false);
      }
    }
  }, [accountFilter, handleRpcFailure, kindFilter, ledgerQuery, searchLabels, statusTab, tr.loadLedgerError, uncategorizedOnly]);
  useEffect(() => { refreshCurrentLedger.current = loadLedger; }, [loadLedger]);

  const loadCategorizationRules = useCallback(async () => {
    try {
      const { data, error } = await getSupabase().rpc("treasury_categorization_rules_list");
      if (error) {
        if (error.code === "PGRST202") return;
        handleRpcFailure(error, tr.recategorizer.loadRulesError);
        return;
      }
      const payload = (data ?? {}) as { rules?: TreasuryCategorizationRule[] };
      setCategorizationRules(Array.isArray(payload.rules) ? payload.rules : []);
    } catch {
      // Gracefully degrade if 11-recategorizer-and-rules.sql is not yet applied.
    }
  }, [handleRpcFailure, tr.recategorizer.loadRulesError]);

  const loadImportHistory = useCallback(async () => {
    try {
      const { data, error } = await getSupabase().rpc("treasury_import_history", { p_limit: 20 });
      if (error) return;
      const payload = (data ?? {}) as { batches?: StatementImportBatchSummary[] };
      setImportBatches(Array.isArray(payload.batches) ? payload.batches : []);
    } catch {
      // Gracefully degrade if 04-statement-imports.sql is not yet applied.
    }
  }, []);

  useEffect(() => { void loadVault(); }, [loadVault]);
  useEffect(() => { void loadCategorizationRules(); }, [loadCategorizationRules]);
  useEffect(() => {
    if (view !== "ledger") return;
    setNextCursor(null);
    void loadLedger();
    return () => ledgerRequest.current?.abort();
  }, [loadLedger, view]);
  useEffect(() => { if (view === "ledger") void loadImportHistory(); }, [loadImportHistory, view]);

  async function saveAccount(payload: Record<string, unknown>): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_save_account_with_aliases", { p_payload: payload });
      if (error) return handleRpcFailure(error, tr.saveAccountError);
      setAccountModal({ open: false, editing: null });
      await loadVault();
      if (view === "ledger") await refreshCurrentLedger.current();
      return null;
    } catch {
      return tr.saveAccountError;
    } finally {
      setBusy(false);
    }
  }

  async function toggleArchiveAccount(account: TreasuryAccountSummary) {
    if (busy) return;
    setBusy(true);
    setVaultError(null);
    try {
      const { error } = await getSupabase().rpc("treasury_archive_account", {
        p_account_id: account.id,
        p_archived: !account.is_archived,
      });
      if (error) {
        setVaultError(handleRpcFailure(error, tr.saveAccountError));
        return;
      }
      await loadVault();
    } catch {
      setVaultError(tr.saveAccountError);
    } finally {
      setBusy(false);
    }
  }

  async function toggleSecondaryAccount(account: TreasuryAccountSummary) {
    if (busy) return;
    setBusy(true);
    setVaultError(null);
    try {
      const { error } = await getSupabase().rpc("treasury_set_account_secondary", {
        p_account_id: account.id,
        p_secondary: !Boolean(account.is_secondary),
      });
      if (error) {
        setVaultError(handleRpcFailure(error, tr.saveAccountError));
        return;
      }
      await loadVault();
    } catch {
      setVaultError(tr.saveAccountError);
    } finally {
      setBusy(false);
    }
  }

  async function recordEntry(payload: TreasuryEntryPayload): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_record_entry", { p_payload: payload });
      if (error) return handleRpcFailure(error, tr.recordEntryError);
      setEntryModal({ open: false, accountId: null });
      await Promise.all([loadVault(), refreshCurrentLedger.current()]);
      return null;
    } catch {
      return tr.recordEntryError;
    } finally {
      setBusy(false);
    }
  }

  async function reverseEntry(entryId: string, reason: string): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_reverse_entry", {
        p_entry_id: entryId,
        p_reason: reason || null,
      });
      if (error) return handleRpcFailure(error, tr.reverseEntryError);
      await Promise.all([loadVault(), refreshCurrentLedger.current()]);
      return null;
    } catch {
      return tr.reverseEntryError;
    } finally {
      setBusy(false);
    }
  }

  async function commitImportBatch(
    payload: ImportBatchRpcPayload,
  ): Promise<{ error: string | null; inserted?: number; reconciled?: number; skipped?: number }> {
    setBusy(true);
    try {
      const { data, error } = await getSupabase().rpc("treasury_import_statement_batch", { p_payload: payload });
      if (error) return { error: error.code === "PT409" ? tr.importMatchChanged : handleRpcFailure(error, tr.importCommitError) };
      const res = (data ?? {}) as { inserted?: number; reconciled?: number; skipped_duplicates?: number };
      await Promise.all([loadVault(), refreshCurrentLedger.current(), loadImportHistory()]);
      return {
        error: null,
        inserted: typeof res.inserted === "number" ? res.inserted : 0,
        reconciled: typeof res.reconciled === "number" ? res.reconciled : 0,
        skipped: typeof res.skipped_duplicates === "number" ? res.skipped_duplicates : 0,
      };
    } catch {
      return { error: tr.importCommitError };
    } finally {
      setBusy(false);
    }
  }

  async function revertImportBatch(batchId: string, reason: string): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_revert_import_batch", {
        p_batch_id: batchId,
        p_reason: reason || null,
      });
      if (error) return handleRpcFailure(error, tr.revertBatchError);
      await Promise.all([loadVault(), refreshCurrentLedger.current(), loadImportHistory()]);
      return null;
    } catch {
      return tr.revertBatchError;
    } finally {
      setBusy(false);
    }
  }

  async function reclassifyEntry(entryId: string, payload: ReclassifyPayload): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_reclassify_entry", {
        p_entry_id: entryId,
        p_payload: payload,
      });
      if (error) return handleRpcFailure(error, tr.recategorizer.reclassifyError);
      await Promise.all([loadVault(), refreshCurrentLedger.current()]);
      return null;
    } catch {
      return tr.recategorizer.reclassifyError;
    } finally {
      setBusy(false);
    }
  }

  async function reclassifyBatch(entryIds: string[], payload: ReclassifyPayload): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_reclassify_batch", {
        p_entry_ids: entryIds,
        p_payload: payload,
      });
      if (error) return handleRpcFailure(error, tr.recategorizer.batchReclassifyError);
      await Promise.all([loadVault(), refreshCurrentLedger.current()]);
      return null;
    } catch {
      return tr.recategorizer.batchReclassifyError;
    } finally {
      setBusy(false);
    }
  }

  async function saveCategorizationRule(payload: SaveRulePayload): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_categorization_rule_save", {
        p_payload: payload,
      });
      if (error) {
        if (error.code === "23505") return tr.recategorizer.duplicateRuleError;
        return handleRpcFailure(error, tr.recategorizer.saveRuleError);
      }
      await loadCategorizationRules();
      return null;
    } catch {
      return tr.recategorizer.saveRuleError;
    } finally {
      setBusy(false);
    }
  }

  async function deleteCategorizationRule(ruleId: string): Promise<string | null> {
    setBusy(true);
    try {
      const { error } = await getSupabase().rpc("treasury_categorization_rule_delete", {
        p_id: ruleId,
      });
      if (error) return handleRpcFailure(error, tr.recategorizer.deleteRuleError);
      await loadCategorizationRules();
      return null;
    } catch {
      return tr.recategorizer.deleteRuleError;
    } finally {
      setBusy(false);
    }
  }

  return <>
    {view === "vault" ? (
      <VaultView
        accounts={overview.accounts}
        totals={overview.totals_by_currency}
        loading={vaultLoading}
        refreshing={vaultRefreshing}
        busy={busy}
        error={vaultError}
        migrationMissing={migrationMissing}
        privacyMode={privacyMode}
        onTogglePrivacy={togglePrivacyMode}
        onRefresh={() => { void loadVault(); }}
        onCreateAccount={() => setAccountModal({ open: true, editing: null })}
        onEditAccount={(account) => setAccountModal({ open: true, editing: account })}
        onArchiveToggle={(account) => { void toggleArchiveAccount(account); }}
        onSecondaryToggle={(account) => { void toggleSecondaryAccount(account); }}
        onNewEntryForAccount={(accountId) => setEntryModal({ open: true, accountId })}
        onImportForAccount={(accountId) => setImportModal({ open: true, accountId })}
      />
    ) : view === "memory" ? (
      <MemoryPanel
        accounts={overview.accounts}
        systemAccounts={overview.system_accounts}
        privacyMode={privacyMode}
        onTogglePrivacy={togglePrivacyMode}
        onLedgerChanged={() => Promise.all([loadVault(), refreshCurrentLedger.current()])}
        onRequireAal2={() => { void refreshMfa(); }}
      />
    ) : (
      <LedgerView
        entries={entries}
        total={ledgerTotal}
        hasMore={nextCursor !== null}
        query={query}
        onQueryChange={setQuery}
        accounts={overview.accounts}
        systemAccounts={overview.system_accounts}
        rules={categorizationRules}
        importBatches={importBatches}
        loading={ledgerLoading}
        refreshing={ledgerRefreshing}
        busy={busy}
        error={ledgerError}
        migrationMissing={migrationMissing}
        privacyMode={privacyMode}
        onTogglePrivacy={togglePrivacyMode}
        statusTab={statusTab}
        kindFilter={kindFilter}
        accountFilter={accountFilter}
        uncategorizedOnly={uncategorizedOnly}
        onStatusTabChange={setStatusTab}
        onKindFilterChange={setKindFilter}
        onAccountFilterChange={setAccountFilter}
        onUncategorizedOnlyChange={setUncategorizedOnly}
        onLoadMore={() => { if (nextCursor && query === ledgerQuery) void loadLedger(nextCursor); }}
        onRefresh={() => { void Promise.all([loadVault(), loadLedger(), loadImportHistory(), loadCategorizationRules()]); }}
        onRecordEntry={() => setEntryModal({ open: true, accountId: accountFilter || null })}
        onImportStatement={() => setImportModal({ open: true, accountId: accountFilter || null })}
        onReclassifyEntry={reclassifyEntry}
        onReclassifyBatch={reclassifyBatch}
        onSaveRule={saveCategorizationRule}
        onDeleteRule={deleteCategorizationRule}
        onReverseEntry={reverseEntry}
        onRevertBatch={revertImportBatch}
        onSentinelPromoted={() => Promise.all([loadVault(), refreshCurrentLedger.current()])}
        onRequireAal2={() => { void refreshMfa(); }}
      />
    )}

    {accountModal.open && (
      <AccountModal
        initial={accountModal.editing}
        busy={busy}
        onSave={saveAccount}
        onClose={() => setAccountModal({ open: false, editing: null })}
      />
    )}

    {entryModal.open && (
      <EntryModal
        accounts={overview.accounts}
        initialAccountId={entryModal.accountId}
        busy={busy}
        onSubmitEntry={recordEntry}
        onClose={() => setEntryModal({ open: false, accountId: null })}
      />
    )}

    {importModal.open && (
      <ImportStatementModal
        accounts={overview.accounts}
        rules={categorizationRules}
        ownerDisplayNames={ownerDisplayNames}
        initialAccountId={importModal.accountId}
        privacyMode={privacyMode}
        busy={busy}
        onCommitBatch={commitImportBatch}
        onRequireAal2={() => { void refreshMfa(); }}
        onClose={() => setImportModal({ open: false, accountId: null })}
      />
    )}
  </>;
}

export default function TreasuryPanel({
  view,
  ownerDisplayNames,
}: {
  view: "vault" | "ledger" | "memory";
  ownerDisplayNames?: readonly (string | null | undefined)[];
}) {
  return (
    <InnerSanctumGate>
      {(mfa) => <TreasuryWorkspace view={view} mfa={mfa} ownerDisplayNames={ownerDisplayNames} />}
    </InnerSanctumGate>
  );
}
