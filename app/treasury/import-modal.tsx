"use client";

import { AlertTriangle, CheckCircle2, FileSpreadsheet, Lock, Upload, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { isStepUpRequiredError } from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import {
  formatMinorCurrencyParts,
  groupVaultAccounts,
  isAssetAccount,
  isLiabilityAccount,
  type TreasuryAccountSummary,
  type TreasuryJournalEntry,
} from "@/lib/treasury/ledger";
import {
  applyPdfColumnMapping,
  inspectTabularPreview,
  parseStatementFile,
  parseStatementWithRegistry,
  type CsvColumnMapping,
  type CsvPreviewInfo,
  type ImportEntryKind,
  type ParsedStatement,
  type StatementInput,
  type StatementSourceFormat,
} from "@/lib/treasury/importers";
import { hasStatementCurrencyMismatch } from "@/lib/treasury/importers/parse-utils";
import { extractPdfTextItemsInBrowser, PdfPasswordRequiredError } from "@/lib/treasury/importers/pdf-browser";
import {
  applyCounterpartToMatchingRows,
  buildImportBatchPayload,
  computeFileSha256,
  countMatchingCounterpartRows,
  evaluateMathGate,
  isBalancedLoanPayment,
  isVerifiedZeroActivity,
  prepareSmartImportRows,
  rankCounterpartAccounts,
  statementMatchRange,
  statementPredatesOpeningBalance,
  type ImportBatchRpcPayload,
  type MathGateResult,
  type PreparedImportRow,
} from "@/lib/treasury/reconcile";
import type { TreasuryCategorizationRule } from "@/lib/treasury/recategorizer";
import { useI18n } from "../i18n-provider";

const MAX_FILE_BYTES = 15 * 1024 * 1024;

const EXPENSE_CATEGORIES = [
  "food",
  "transport",
  "housing",
  "utilities",
  "entertainment",
  "health",
  "shopping",
  "subscriptions",
  "gmf",
  "finance_charges",
  "other",
] as const;

const INCOME_CATEGORIES = ["salary", "other_income"] as const;

function inferFormat(filename: string): StatementSourceFormat | null {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".pdf")) return "pdf";
  if (lower.endsWith(".xls") || lower.endsWith(".xlsx") || lower.endsWith(".html") || lower.endsWith(".htm")) return "xls";
  if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".txt")) return "csv";
  return null;
}

export default function ImportStatementModal({
  accounts,
  rules = [],
  ownerDisplayNames = [],
  initialAccountId,
  privacyMode,
  busy,
  onCommitBatch,
  onRequireAal2,
  onClose,
}: {
  accounts: readonly TreasuryAccountSummary[];
  rules?: readonly TreasuryCategorizationRule[];
  ownerDisplayNames?: readonly (string | null | undefined)[];
  initialAccountId: string | null;
  privacyMode: boolean;
  busy: boolean;
  onCommitBatch: (
    payload: ImportBatchRpcPayload,
  ) => Promise<{ error: string | null; inserted?: number; reconciled?: number; skipped?: number }>;
  onRequireAal2?: () => void;
  onClose: () => void;
}) {
  const { t, intlLocale } = useI18n();
  const tr = t.treasury;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const { activeAccounts, accountGroups } = useMemo(() => {
    const collator = new Intl.Collator(intlLocale, { sensitivity: "base", numeric: true });
    const sorted = [...accounts].sort((a, b) => collator.compare(a.name, b.name));
    const active = sorted.filter((account) => !account.is_archived);
    const { primaryAssets, primaryLiabilities } = groupVaultAccounts(active, { tab: "active" });
    const secondary = sorted.filter((account) => account.is_secondary || account.is_archived);
    return {
      activeAccounts: [...primaryAssets, ...primaryLiabilities, ...secondary.filter((account) => !account.is_archived)],
      accountGroups: [
        { key: "assets", accounts: primaryAssets },
        { key: "liabilities", accounts: primaryLiabilities },
        { key: "secondary", accounts: secondary },
      ] as const,
    };
  }, [accounts, intlLocale]);
  const [accountId, setAccountId] = useState<string>(
    initialAccountId && activeAccounts.some((a) => a.id === initialAccountId)
      ? initialAccountId
      : (activeAccounts[0]?.id ?? ""),
  );

  const selectedAccount = useMemo(
    () => activeAccounts.find((a) => a.id === accountId) ?? null,
    [accountId, activeAccounts],
  );

  const otherAccounts = useMemo(
    () => activeAccounts.filter((a) => selectedAccount && a.id !== selectedAccount.id && a.currency === selectedAccount.currency),
    [activeAccounts, selectedAccount],
  );

  const [filename, setFilename] = useState("");
  const [pdfBuffer, setPdfBuffer] = useState<ArrayBuffer | null>(null);
  const [tabularInput, setTabularInput] = useState<StatementInput | null>(null);
  const [fileSha256, setFileSha256] = useState("");

  const [needsPassword, setNeedsPassword] = useState(false);
  const [wrongPassword, setWrongPassword] = useState(false);
  const [pdfPassword, setPdfPassword] = useState("");
  const [parsing, setParsing] = useState(false);

  const [csvPreview, setCsvPreview] = useState<CsvPreviewInfo | null>(null);
  const [columnMapping, setColumnMapping] = useState<CsvColumnMapping | null>(null);

  const [preview, setPreview] = useState<{ statement: ParsedStatement; mathGate: MathGateResult } | null>(null);
  const { statement, mathGate } = preview ?? {};
  const pdfTable = statement?.pdfTable;
  const loanPayment = statement?.loanPayment;
  const expectedAccountType = statement?.expectedAccountType;
  const fundingAccounts = otherAccounts.filter((account) => isAssetAccount(account.account_type));
  const [rows, setRows] = useState<PreparedImportRow[]>([]);
  const [overrideMathGate, setOverrideMathGate] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [commitResult, setCommitResult] = useState<{ inserted: number; reconciled: number; skipped: number } | null>(null);

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
      openerRef.current?.focus({ preventScroll: true });
    };
  }, []);

  const [openingBalance, setOpeningBalance] = useState<{ accountId: string; date: string | null; failed: boolean } | null>(null);

  useEffect(() => {
    if (!accountId) return;
    const controller = new AbortController();

    async function loadOpeningBalance() {
      try {
        const { data, error } = await getSupabase().rpc("treasury_opening_balance_date", {
          p_account_id: accountId,
        }).abortSignal(controller.signal);
        if (error) {
          if (isStepUpRequiredError(error) || error.message?.includes("TREASURY_AAL2_REQUIRED")) {
            onRequireAal2?.();
            if (!controller.signal.aborted) setError(tr.aal2RequiredError);
          }
          throw error;
        }
        if (!controller.signal.aborted) {
          setOpeningBalance({ accountId, date: typeof data === "string" ? data : null, failed: false });
        }
      } catch {
        if (!controller.signal.aborted) setOpeningBalance({ accountId, date: null, failed: true });
      }
    }

    void loadOpeningBalance();
    return () => controller.abort();
  }, [accountId, onRequireAal2, tr.aal2RequiredError]);

  const verifiedZeroActivity = statement !== undefined && isVerifiedZeroActivity(statement);
  const openingDate = openingBalance?.accountId === accountId ? openingBalance.date : null;
  const openingBalancePending = openingBalance?.accountId !== accountId;
  const openingBalanceFailed = !openingBalancePending && openingBalance.failed;
  const predatesOpeningBalance = rows.length > 0 && statement && openingDate &&
    statementPredatesOpeningBalance(statement, openingDate);

  const selectedRowCount = useMemo(() => rows.filter((r) => r.include).length, [rows]);
  const reconcileCount = rows.filter((row) => row.include && row.provisionalMatch).length;
  const transferMatchCount = rows.filter((row) => row.transferMatch).length;
  const smartSummary = useMemo(() => ({
    autoLinkedCount: rows.filter((row) => row.counterpartySuggested && row.counterpartyAccountId).length,
    thirdPartyP2pCount: rows.filter((row) => row.smartReason === "third_party_p2p").length,
    restructuringExcludedCount: rows.filter((row) => row.smartReason === "restructuring_pair" && !row.include).length,
  }), [rows]);
  const smartSummaryParts = useMemo(() => {
    const parts: string[] = [];
    if (smartSummary.autoLinkedCount > 0) {
      parts.push(fmt(tr.importSmartAutoLinked, { count: smartSummary.autoLinkedCount }));
    }
    if (smartSummary.thirdPartyP2pCount > 0) {
      parts.push(fmt(tr.importSmartThirdPartyP2p, { count: smartSummary.thirdPartyP2pCount }));
    }
    if (smartSummary.restructuringExcludedCount > 0) {
      parts.push(fmt(tr.importSmartRestructuringSkipped, { count: smartSummary.restructuringExcludedCount }));
    }
    return parts;
  }, [
    smartSummary,
    tr.importSmartAutoLinked,
    tr.importSmartRestructuringSkipped,
    tr.importSmartThirdPartyP2p,
  ]);

  async function finalizeParsedStatement(
    parsed: ParsedStatement,
    target: TreasuryAccountSummary,
  ) {
    try {
      setPreview({ statement: parsed, mathGate: evaluateMathGate(parsed) });
    } catch {
      setPreview(null);
      setRows([]);
      setError(tr.importParseError);
      return;
    }
    setOverrideMathGate(false);

    if (!parsed.rows.length) {
      setRows([]);
      setError(isVerifiedZeroActivity(parsed)
        ? null
        : parsed.adapterId === "unknown" ? tr.importUnrecognizedStatement : tr.importNoRowsError);
      return;
    }

    const [start, end] = statementMatchRange(parsed.rows);
    const candidates: TreasuryJournalEntry[] = [];
    for (let offset = 0; ; offset += 100) {
      const { data, error } = await getSupabase().rpc("treasury_statement_match_candidates", {
        p_start: start, p_end: end, p_offset: offset,
      });
      if (error || !Array.isArray(data)) {
        if (error && (isStepUpRequiredError(error) || error.message?.includes("TREASURY_AAL2_REQUIRED"))) {
          onRequireAal2?.();
          setRows([]);
          setError(tr.aal2RequiredError);
          return;
        }
        setRows([]);
        setError(tr.importMatchLoadError);
        return;
      }
      candidates.push(...data);
      if (data.length < 100) break;
    }

    const prepared = await prepareSmartImportRows({
      statement: parsed,
      targetAccount: target,
      vaultAccounts: activeAccounts,
      ownerDisplayNames,
      recentLedgerEntries: candidates,
      rules,
    });

    setRows(prepared.rows);
    setError(null);
  }

  async function parsePdfBytes(
    buffer: ArrayBuffer,
    name: string,
    target: TreasuryAccountSummary,
    password?: string,
  ) {
    setParsing(true);
    setError(null);
    try {
      const items = await extractPdfTextItemsInBrowser(new Uint8Array(buffer), password);
      setNeedsPassword(false);
      setPdfBuffer(null);
      setWrongPassword(false);
      setPdfPassword("");
      const parsed = parseStatementWithRegistry({
        filename: name,
        format: "pdf",
        currency: target.currency,
        pdfItems: items,
      });
      setColumnMapping(parsed.pdfTable?.suggestedMapping ?? null);
      await finalizeParsedStatement(parsed, target);
    } catch (err: unknown) {
      if (err instanceof PdfPasswordRequiredError) {
        setNeedsPassword(true);
        setPdfBuffer(buffer);
        setWrongPassword(err.reason === "INCORRECT_PASSWORD");
        setPreview(null);
        setRows([]);
      } else {
        setError(tr.importParseError);
      }
    } finally {
      setParsing(false);
    }
  }

  function resetImport() {
    setFilename("");
    setError(null);
    setCommitResult(null);
    setPreview(null);
    setRows([]);
    setNeedsPassword(false);
    setWrongPassword(false);
    setPdfPassword("");
    setPdfBuffer(null);
    setTabularInput(null);
    setCsvPreview(null);
    setColumnMapping(null);
    setFileSha256("");
  }

  async function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0];
    if (!file || !selectedAccount) return;
    event.currentTarget.value = "";
    resetImport();

    if (file.size > MAX_FILE_BYTES) {
      setError(tr.importFileTooLarge);
      return;
    }

    const format = inferFormat(file.name);
    if (!format) {
      setError(tr.importUnsupportedFormat);
      return;
    }

    setFilename(file.name);
    setParsing(true);

    try {
      const buffer = await file.arrayBuffer();
      const sha = await computeFileSha256(new Uint8Array(buffer));
      setFileSha256(sha);

      if (format === "pdf") {
        await parsePdfBytes(buffer, file.name, selectedAccount);
      } else {
        const { input, statement: parsed } = await parseStatementFile({
          buffer,
          filename: file.name,
          format,
          currency: selectedAccount.currency,
        });
        if (parsed.adapterId === "generic-csv" || parsed.adapterId === "generic-xlsx") {
          const columns = inspectTabularPreview(input);
          setTabularInput(input);
          setCsvPreview(columns);
          setColumnMapping(columns.suggestedMapping);
        }
        await finalizeParsedStatement(parsed, selectedAccount);
      }
    } catch {
      setError(tr.importParseError);
    } finally {
      setParsing(false);
    }
  }

  async function handleUnlockPdf(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!pdfBuffer || !selectedAccount || !pdfPassword.trim()) return;
    await parsePdfBytes(pdfBuffer, filename, selectedAccount, pdfPassword.trim());
  }

  async function handleAccountChange(nextId: string) {
    const target = activeAccounts.find((account) => account.id === nextId);
    if (!target || nextId === accountId || parsing) return;
    setAccountId(nextId);
    if (commitResult) {
      resetImport();
      return;
    }
    if (!statement) return;

    setParsing(true);
    try {
      await finalizeParsedStatement(statement, target);
    } catch {
      setRows([]);
      setError(tr.importParseError);
    } finally {
      setParsing(false);
    }
  }

  async function handleColumnMappingChange(next: CsvColumnMapping) {
    if (!selectedAccount || parsing) return;
    setParsing(true);
    setColumnMapping(next);
    try {
      if (statement?.pdfTable) {
        await finalizeParsedStatement(applyPdfColumnMapping(statement, next), selectedAccount);
      } else if (tabularInput) {
        await finalizeParsedStatement(
          parseStatementWithRegistry({ ...tabularInput, csvMapping: next }), selectedAccount,
        );
      }
    } catch {
      setPreview(null);
      setRows([]);
      setError(tr.importParseError);
    } finally {
      setParsing(false);
    }
  }

  function updateRow(idx: number, patch: Partial<PreparedImportRow>) {
    setRows((prev) => prev.map((r) => (r.index === idx ? { ...r, ...patch } : r)));
  }

  const mathBlocked = mathGate?.status === "failed" && !overrideMathGate;
  const wrongAccountType = !!expectedAccountType && selectedAccount?.account_type !== expectedAccountType;
  const loanMismatch = !!loanPayment && !isBalancedLoanPayment(loanPayment);
  const needsFundingAccount = rows.some((row) =>
    row.include && !row.provisionalMatch && (row.entryKind === "card_payment" || row.entryKind === "transfer") && !row.counterpartyAccountId,
  );
  const currencyMismatch = statement?.currency && selectedAccount && hasStatementCurrencyMismatch(statement, selectedAccount.currency)
    ? { statement: statement.currency, account: selectedAccount.currency }
    : null;
  const commitBlocked = mathBlocked || wrongAccountType || loanMismatch || needsFundingAccount ||
    openingBalancePending || openingBalanceFailed || currencyMismatch !== null;

  async function handleCommit() {
    if (!selectedAccount || !statement || !fileSha256 || busy || parsing || commitBlocked || selectedRowCount === 0) return;
    setError(null);
    let payload: ImportBatchRpcPayload;
    try {
      payload = buildImportBatchPayload({ account: selectedAccount, statement, filename, fileSha256, rows });
    } catch {
      setError(tr.importCommitError);
      return;
    }
    const res = await onCommitBatch(payload);
    if (res.error) {
      setError(res.error);
      return;
    }
    setCommitResult({ inserted: res.inserted ?? 0, reconciled: res.reconciled ?? 0, skipped: res.skipped ?? 0 });
  }

  const moneyText = (minor: number) => {
    const currency = statement?.currency ?? selectedAccount?.currency;
    if (!currency) return "";
    const parts = formatMinorCurrencyParts(minor, currency, { hidden: privacyMode });
    return `${parts.amount} ${parts.currency}`;
  };

  const adapterLabels: Readonly<Record<string, string>> = tr.importAdapterLabels;
  const adapterBadge = statement && statement.adapterId !== "unknown" && (
    <span className="treasury-pill">
      <FileSpreadsheet size={11} aria-hidden /> {adapterLabels[statement.adapterId] ?? statement.adapterLabel}
    </span>
  );

  const isSpreadsheetMapping = tabularInput?.spreadsheetRows !== undefined;
  const hasExtendedMapping = Boolean(pdfTable || tabularInput);
  const mappingHeaders = pdfTable?.headers ?? csvPreview?.headers;
  const mappingOptions = mappingHeaders?.map((header, index) => {
    if (header) return header;
    const column = fmt(tr.importCsvColumnLabel, { index: index + 1 });
    if (!hasExtendedMapping || privacyMode) return column;
    const sampleRows = pdfTable?.cells.slice(0, 5) ?? csvPreview?.sampleRows;
    const sample = sampleRows?.find((cells) => cells[index])?.[index];
    return sample ? column + " · " + sample.slice(0, 48) : column;
  });

  function mappingField(
    key: "dateCol" | "descriptionCol" | "amountCol" | "debitCol" | "creditCol" | "balanceCol",
    label: string,
    placeholder = tr.importUnmappedColumn,
  ) {
    if (!columnMapping || !mappingOptions) return null;
    return (
      <label className="treasury-field">
        <span>{label}</span>
        <select
          value={columnMapping[key] ?? (hasExtendedMapping ? -1 : 0)}
          disabled={busy || parsing}
          onChange={(event) => {
            const column = Number(event.target.value);
            const next = { ...columnMapping, [key]: column < 0 ? undefined : column };
            if (key === "amountCol" && column >= 0) {
              next.debitCol = undefined;
              next.creditCol = undefined;
            }
            void handleColumnMappingChange(next);
          }}
        >
          {hasExtendedMapping && (
            <option value={-1} disabled={key === "dateCol" || key === "descriptionCol"}>{placeholder}</option>
          )}
          {mappingOptions.map((name, index) => <option key={index} value={index}>{name}</option>)}
        </select>
      </label>
    );
  }

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal treasury-import-modal"
      aria-labelledby="treasury-import-modal-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy && !parsing) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy && !parsing) onClose();
      }}
    >
      <header className="treasury-modal-header">
        <h2 id="treasury-import-modal-title">{tr.importModalTitle}</h2>
        <button
          type="button"
          className="icon-button outline"
          aria-label={t.common.close}
          autoFocus
          disabled={busy || parsing}
          onClick={onClose}
        >
          <X size={16} aria-hidden />
        </button>
      </header>

      <div className="treasury-form">
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{tr.importTargetAccountLabel}</span>
            <select
              value={accountId}
              disabled={busy || parsing}
              onChange={(event) => void handleAccountChange(event.target.value)}
            >
              {accountGroups.filter((group) => group.accounts.length > 0).map((group) => (
                <optgroup key={group.key} label={tr.importAccountGroups[group.key]}>
                  {group.accounts.map((acc) => (
                    <option key={acc.id} value={acc.id} disabled={acc.is_archived}>
                      {acc.name} ({acc.institution} · {acc.currency})
                      {acc.is_archived ? " · " + tr.importArchivedAccount : ""}
                    </option>
                  ))}
                </optgroup>
              ))}
            </select>
          </label>

          <label className="treasury-field">
            <span>{tr.importFileLabel}</span>
            <div className="treasury-file-drop">
              <Upload size={14} aria-hidden />
              <span>{filename || tr.importFileHint}</span>
              <input
                type="file"
                accept=".xls,.xlsx,.csv,.tsv,.pdf"
                disabled={busy || parsing || !selectedAccount}
                onChange={(event) => { void handleFileChange(event); }}
              />
            </div>
          </label>
        </div>

        <p className="muted treasury-import-privacy-note">
          <Lock size={13} aria-hidden /> {tr.importLocalOnlyNote}
        </p>

        {needsPassword && (
          <form className="treasury-password-box" onSubmit={(event) => { void handleUnlockPdf(event); }}>
            <p className="muted">{tr.importPdfPasswordDesc}</p>
            <div className="treasury-password-row">
              <input
                type="password"
                autoComplete="off"
                placeholder={tr.importPdfPasswordPlaceholder}
                value={pdfPassword}
                disabled={parsing}
                onChange={(event) => setPdfPassword(event.target.value)}
              />
              <button type="submit" disabled={parsing || !pdfPassword.trim()}>
                {parsing ? tr.importParsing : tr.importUnlockPdfAction}
              </button>
            </div>
            {wrongPassword && <p className="error" role="alert">{tr.importWrongPassword}</p>}
          </form>
        )}

        {mappingOptions && columnMapping && (
          <div className="treasury-csv-mapper">
            <span className="treasury-metric-label">{pdfTable ? tr.importPdfMapperTitle
              : isSpreadsheetMapping ? tr.importSpreadsheetMapperTitle : tr.importCsvMapperTitle}</span>
            {pdfTable && <p className="muted">{tr.importPdfMapperHelp}</p>}
            <div className="treasury-form-grid">
              {mappingField("dateCol", tr.bookingDateLabel)}
              {mappingField("descriptionCol", tr.descriptionLabel)}
              {mappingField("amountCol", tr.amountLabel, tr.importSeparateDebitCredit)}
              {hasExtendedMapping && columnMapping.amountCol === undefined && (
                <>
                  {mappingField("debitCol", tr.importDebitColumn)}
                  {mappingField("creditCol", tr.importCreditColumn)}
                </>
              )}
              {hasExtendedMapping && mappingField("balanceCol", tr.importBalanceColumn)}
            </div>
            {hasExtendedMapping && (
              <label className="check-line">
                <input
                  type="checkbox"
                  checked={columnMapping.invertSign ?? false}
                  disabled={busy || parsing}
                  onChange={(event) => {
                    void handleColumnMappingChange({ ...columnMapping, invertSign: event.target.checked });
                  }}
                />
                <span>{tr.importInvertAmounts}</span>
              </label>
            )}
          </div>
        )}

        {currencyMismatch && (
          <div className="treasury-math-gate is-failed" role="alert">
            <div className="treasury-math-gate-head">
              <AlertTriangle size={16} aria-hidden />
              <strong>{fmt(tr.importCurrencyMismatch, currencyMismatch)}</strong>
            </div>
          </div>
        )}

        {predatesOpeningBalance && (
          <div className="treasury-math-gate is-warning" role="alert">
            <div className="treasury-math-gate-head">
              <AlertTriangle size={16} aria-hidden />
              <strong>{fmt(tr.importBeforeOpeningBalanceTitle, { date: openingDate })}</strong>
            </div>
            <p>{tr.importBeforeOpeningBalanceDescription}</p>
          </div>
        )}

        {rows.length === 0 && !statement?.noActivityReported && adapterBadge && <div>{adapterBadge}</div>}

        {statement && mathGate && (rows.length > 0 || verifiedZeroActivity || statement.noActivityReported) && (
          <div role={verifiedZeroActivity ? "status" : undefined} className={`treasury-math-gate is-${mathGate.status}`}>
            <div className="treasury-math-gate-head">
              {mathGate.status === "passed" ? (
                <CheckCircle2 size={16} aria-hidden />
              ) : (
                <AlertTriangle size={16} aria-hidden />
              )}
              <strong>
                {verifiedZeroActivity
                  ? tr.importVerifiedZeroActivity
                  : mathGate.status === "passed"
                    ? tr.mathGatePassed
                    : mathGate.status === "failed"
                      ? tr.mathGateFailed
                      : pdfTable ? tr.importPdfUnverifiedMath : tr.mathGateUnavailable}
              </strong>
              {adapterBadge}
            </div>

            {mathGate.openingBalanceMinor !== null && mathGate.closingBalanceMinor !== null && (
              <p className="muted treasury-amount">
                {fmt(tr.mathGateSummary, {
                  opening: moneyText(mathGate.openingBalanceMinor),
                  delta: moneyText(mathGate.sumDeltaMinor),
                  closing: moneyText(mathGate.closingBalanceMinor),
                })}
                {mathGate.status === "failed" && ` · ${fmt(tr.mathGateDiscrepancy, { diff: moneyText(mathGate.discrepancyMinor) })}`}
              </p>
            )}

            {expectedAccountType && statement.periodStart && statement.periodEnd && (
              <p className="muted">{fmt(tr.importStatementPeriod, { start: statement.periodStart, end: statement.periodEnd })}</p>
            )}
            {statement.paymentDueDate && <p className="muted">{fmt(tr.importPaymentDueDate, { date: statement.paymentDueDate })}</p>}
            {expectedAccountType && mathGate.openingBalanceMinor === null && mathGate.closingBalanceMinor !== null && (
              <p className="muted treasury-amount">{fmt(tr.importClosingDebt, { amount: moneyText(-mathGate.closingBalanceMinor) })}</p>
            )}
            {verifiedZeroActivity && <p>{tr.importVerifiedZeroActivityDescription}</p>}

            {mathGate.status === "failed" && rows.length > 0 && (
              <label className="check-line">
                <input
                  type="checkbox"
                  checked={overrideMathGate}
                  onChange={(event) => setOverrideMathGate(event.target.checked)}
                />
                <span>{tr.mathGateOverrideLabel}</span>
              </label>
            )}
          </div>
        )}

        {loanPayment && (
          <div className="treasury-math-gate">
            <strong>{fmt(tr.importLoanPayment, { amount: moneyText(loanPayment.paidMinor) })}</strong>
            <p className="muted treasury-amount">
              {fmt(tr.importLoanBreakdown, {
                principal: moneyText(loanPayment.principalMinor),
                interest: moneyText(loanPayment.currentInterestMinor),
                fees: moneyText(loanPayment.otherChargesMinor),
              })}
            </p>
            {loanPayment.lateInterestMinor > 0 && (
              <p className="muted treasury-amount">{fmt(tr.importLateInterest, { amount: moneyText(loanPayment.lateInterestMinor) })}</p>
            )}
            {loanPayment.charges.length > 0 && (
              <ul>
                {loanPayment.charges.map((charge, index) => (
                  <li key={index}>{charge.description} · {moneyText(charge.amountMinor)}</li>
                ))}
              </ul>
            )}
            {rows[0] && !rows[0].provisionalMatch && !commitResult && (
              <label className="treasury-field">
                <span>{tr.importFundingAccount}</span>
                <select
                  value={rows[0].counterpartyAccountId ?? ""}
                  disabled={busy || parsing}
                  onChange={(event) => updateRow(rows[0].index, { counterpartyAccountId: event.target.value || null })}
                >
                  <option value="">{tr.importSelectFundingAccount}</option>
                  {fundingAccounts.map((account) => <option key={account.id} value={account.id}>{account.name}</option>)}
                </select>
              </label>
            )}
          </div>
        )}

        {wrongAccountType && (
          <p className="error" role="alert">
            {expectedAccountType === "liability_loan" ? tr.importRequiresLoanAccount : tr.importRequiresCardAccount}
          </p>
        )}
        {loanMismatch && <p className="error" role="alert">{tr.importLoanPaymentMismatch}</p>}
        {needsFundingAccount && !loanPayment && <p className="muted">{tr.importCardPaymentFundingRequired}</p>}

        {rows.length > 0 && !commitResult && (
          <>
            <div className="treasury-import-stats muted">
              <span>{fmt(tr.importSelectedCount, { selected: selectedRowCount, total: rows.length })}</span>
              <span>{fmt(tr.importNewCount, { count: selectedRowCount - reconcileCount })}</span>
              <span>{fmt(tr.importReconcileCount, { count: reconcileCount })}</span>
              <span>{fmt(tr.importTransferMatchesCount, { count: transferMatchCount })}</span>
            </div>

            {smartSummaryParts.length > 0 && (
              <div className="treasury-import-smart-summary" role="status">
                <span className="treasury-pill is-accent">{tr.importSmartSummaryLabel}</span>
                <span className="muted treasury-amount">{smartSummaryParts.join(" · ")}</span>
              </div>
            )}

            {transferMatchCount > 0 && <p className="muted">{tr.importTransferReviewHelp}</p>}
            <div className="treasury-postings-table-wrap treasury-import-preview-wrap" role="region" aria-label={tr.importPreviewLabel} tabIndex={0}>
              <table className="treasury-postings-table">
                <thead>
                  <tr>
                    <th aria-label={tr.importIncludeCol} />
                    <th>{tr.bookingDateLabel}</th>
                    <th>{tr.descriptionLabel}</th>
                    <th>{tr.categoryLabel}</th>
                    <th className="treasury-col-right">{tr.amountLabel}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => {
                    const isTransferRow = row.entryKind === "transfer" || row.entryKind === "card_payment";
                    const baseCounterparts = expectedAccountType ? fundingAccounts : otherAccounts;
                    const rankedCounterparts = rankCounterpartAccounts(baseCounterparts, row.candidateAccountIds);
                    const batchMatchCount =
                      !row.provisionalMatch && isTransferRow && row.counterpartyAccountId
                        ? countMatchingCounterpartRows(rows, row.index, row.counterpartyAccountId)
                        : 0;

                    return (
                    <tr key={row.index} className={!row.include ? "is-excluded" : undefined}>
                      <td>
                        <input
                          type="checkbox"
                          checked={row.include}
                          aria-label={row.description}
                          onChange={(e) => updateRow(row.index, { include: e.target.checked })}
                        />
                      </td>
                      <td className="treasury-amount">{row.bookingDate}</td>
                      <td>
                        <span className="treasury-import-desc">
                          {row.displayName ? <strong>{row.displayName}</strong> : row.description}
                          {row.matchedRuleId && (
                            <span className="treasury-pill is-accent treasury-import-rule-pill">
                              {tr.recategorizer.ruleBadge}
                            </span>
                          )}
                          {row.smartReason === "restructuring_pair" && (
                            <span className="treasury-pill treasury-import-rule-pill">
                              {tr.importRestructuringBadge}
                            </span>
                          )}
                        </span>
                        {row.displayName && row.displayName !== row.description && (
                          <small className="muted treasury-import-raw-sub">{row.description}</small>
                        )}
                        {row.provisionalMatch && (
                          <div className="treasury-form treasury-import-match">
                            <span className="treasury-amount">{fmt(tr.importProvisionalSummary, {
                              description: privacyMode ? tr.importPrivateMatch : row.provisionalMatch.description,
                              date: row.provisionalMatch.bookingDate,
                              amount: moneyText(row.provisionalMatch.amountMinor),
                            })}</span>
                            {row.provisionalMatch.fx && <span className="muted">{tr.importFxSettlement}</span>}
                            <button className="secondary" type="button" disabled={busy}
                              onClick={() => updateRow(row.index, { provisionalMatch: null })}>
                              {tr.importUnmatch}
                            </button>
                          </div>
                        )}
                        {row.transferMatch && (
                          <small className="treasury-pill is-accent">
                            {fmt(row.transferMatch.recordedTogether ? tr.importTransferAlreadyRecorded : tr.importTransferMatchBadge, {
                              account: privacyMode ? tr.importPrivateMatch : row.transferMatch.counterpartyAccountName,
                            })}
                          </small>
                        )}
                      </td>
                      <td>
                        {row.provisionalMatch ? tr.importKeepExistingCategory : loanPayment ? tr.importLoanPrincipal : (
                          <div className="treasury-import-cat-cell">
                            <select
                              className="treasury-import-cat-select"
                              value={isTransferRow ? `link:${row.counterpartyAccountId ?? ""}` : row.categorySlug}
                              onChange={(e) => {
                                const val = e.target.value;
                                if (val.startsWith("link:")) {
                                  const cpId = val.slice(5) || null;
                                  const cp = otherAccounts.find((a) => a.id === cpId);
                                  const paysCard = expectedAccountType === "liability_credit_card" && row.amountMinor > 0;
                                  const isCashAdvance = row.smartReason === "cash_advance";
                                  const kind: ImportEntryKind = isCashAdvance
                                    ? "transfer"
                                    : paysCard || (cp && isLiabilityAccount(cp.account_type) && cp.account_type === "liability_credit_card")
                                      ? "card_payment" : "transfer";
                                  updateRow(row.index, {
                                    entryKind: kind,
                                    categorySlug: kind,
                                    counterpartyAccountId: cpId,
                                    counterpartySuggested: false,
                                  });
                                } else {
                                  const nextKind: ImportEntryKind =
                                    val === "gmf" || val === "finance_charges"
                                      ? "fee_or_tax"
                                      : val === "salary" || val === "other_income"
                                        ? "income"
                                        : "expense";
                                  updateRow(row.index, {
                                    entryKind: nextKind,
                                    categorySlug: val,
                                    counterpartyAccountId: null,
                                    counterpartySuggested: false,
                                  });
                                }
                              }}
                            >
                              {row.amountMinor > 0 ? (
                                INCOME_CATEGORIES.map((slug) => (
                                  <option key={slug} value={slug}>{tr.categories[slug]}</option>
                                ))
                              ) : (
                                EXPENSE_CATEGORIES.map((slug) => (
                                  <option key={slug} value={slug}>{tr.categories[slug]}</option>
                                ))
                              )}
                              {isTransferRow && (
                                <option value="link:">{tr.importSelectFundingAccount}</option>
                              )}
                              {rankedCounterparts.length > 0 && (
                                <optgroup label={tr.importTransferOptGroup}>
                                  {rankedCounterparts.map((acc) => (
                                    <option key={acc.id} value={`link:${acc.id}`}>
                                      {acc.name}
                                    </option>
                                  ))}
                                </optgroup>
                              )}
                            </select>
                            {(row.counterpartySuggested && row.counterpartyAccountId) || batchMatchCount > 0 ? (
                              <div className="treasury-import-cat-meta">
                                {row.counterpartySuggested && row.counterpartyAccountId && (
                                  <span className="treasury-pill is-accent">{tr.importSuggestedCounterpart}</span>
                                )}
                                {batchMatchCount > 0 && row.counterpartyAccountId && (
                                  <button
                                    type="button"
                                    className="secondary treasury-import-batch-btn"
                                    disabled={busy}
                                    onClick={() => {
                                      const targetCp = row.counterpartyAccountId!;
                                      const nextKind = row.entryKind === "card_payment" ? "card_payment" : "transfer";
                                      setRows((prev) => applyCounterpartToMatchingRows(prev, row.index, targetCp, nextKind));
                                    }}
                                  >
                                    {fmt(tr.importApplyCounterpartBatch, { count: batchMatchCount })}
                                  </button>
                                )}
                              </div>
                            ) : null}
                          </div>
                        )}
                      </td>
                      <td className={`treasury-col-right treasury-amount${row.amountMinor > 0 ? " is-positive" : ""}`}>
                        {moneyText(row.amountMinor)}
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}

        {commitResult && (
          <div className="treasury-math-gate is-passed" role="status">
            <div className="treasury-math-gate-head">
              <CheckCircle2 size={16} aria-hidden />
              <strong>{fmt(tr.importCommitSuccess, commitResult)}</strong>
            </div>
          </div>
        )}

        {(error || openingBalanceFailed) && <p className="error" role="alert">{error || tr.loadLedgerError}</p>}

        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy || parsing} onClick={onClose}>
            {commitResult || verifiedZeroActivity ? t.common.close : t.common.cancel}
          </button>
          {!commitResult && !verifiedZeroActivity && (
            <button
              type="button"
              disabled={busy || parsing || selectedRowCount === 0 || commitBlocked}
              onClick={() => { void handleCommit(); }}
            >
              {busy ? t.common.saving : fmt(tr.importCommitAction, { count: selectedRowCount })}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
