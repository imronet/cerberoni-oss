"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import { systemAccountLabel } from "@/lib/treasury/display-labels";
import {
  TREASURY_EXPENSE_CATEGORIES,
  TREASURY_INCOME_CATEGORIES,
  buildCardPaymentEntry,
  buildExpenseEntry,
  buildFxConversionEntry,
  buildIncomeEntry,
  buildTransferEntry,
  computeGmfMinor,
  formatMinorCurrency,
  isAssetAccount,
  isLiabilityAccount,
  toMinorUnits,
  type TreasuryAccountSummary,
  type TreasuryEntryPayload,
} from "@/lib/treasury/ledger";
import { useI18n } from "../i18n-provider";

type EntryFormMode = "expense" | "income" | "transfer" | "card_payment" | "fx_conversion";

function todayIso(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export default function EntryModal({
  accounts,
  initialAccountId,
  busy,
  onSubmitEntry,
  onClose,
}: {
  accounts: readonly TreasuryAccountSummary[];
  initialAccountId?: string | null;
  busy: boolean;
  onSubmitEntry: (payload: TreasuryEntryPayload) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const activeAccounts = useMemo(() => accounts.filter((a) => !a.is_archived), [accounts]);
  const assetAccounts = useMemo(() => activeAccounts.filter((a) => isAssetAccount(a.account_type)), [activeAccounts]);
  const liabilityAccounts = useMemo(() => activeAccounts.filter((a) => isLiabilityAccount(a.account_type)), [activeAccounts]);

  const defaultPrimary = initialAccountId && activeAccounts.some((a) => a.id === initialAccountId)
    ? initialAccountId
    : (activeAccounts[0]?.id ?? "");

  const [mode, setMode] = useState<EntryFormMode>("expense");
  const [bookingDate, setBookingDate] = useState(todayIso);
  const [description, setDescription] = useState("");
  const [status, setStatus] = useState<"provisional" | "reconciled">("provisional");
  const [sourceAccountId, setSourceAccountId] = useState(defaultPrimary);
  const [destAccountId, setDestAccountId] = useState("");
  const [expenseCategory, setExpenseCategory] = useState<string>(TREASURY_EXPENSE_CATEGORIES[0].slug);
  const [incomeCategory, setIncomeCategory] = useState<string>(TREASURY_INCOME_CATEGORIES[0].slug);
  const [amountInput, setAmountInput] = useState("");
  const [targetAmountInput, setTargetAmountInput] = useState("");
  const [applyGmf, setApplyGmf] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    firstInputRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog?.open) dialog.close();
      openerRef.current?.focus({ preventScroll: true });
    };
  }, []);

  const sourceOptions = useMemo(() => {
    if (mode === "income" || mode === "card_payment") return assetAccounts;
    if (mode === "transfer" || mode === "fx_conversion") return assetAccounts.length ? assetAccounts : activeAccounts;
    return activeAccounts;
  }, [activeAccounts, assetAccounts, mode]);

  const effectiveSourceId = sourceOptions.some((a) => a.id === sourceAccountId)
    ? sourceAccountId
    : (sourceOptions[0]?.id ?? "");
  const sourceAccount = activeAccounts.find((a) => a.id === effectiveSourceId) ?? null;

  const destOptions = useMemo(() => {
    if (!sourceAccount) return [];
    if (mode === "transfer") {
      return activeAccounts.filter((a) => a.id !== sourceAccount.id && a.currency === sourceAccount.currency);
    }
    if (mode === "card_payment") {
      return liabilityAccounts.filter((a) => a.currency === sourceAccount.currency);
    }
    if (mode === "fx_conversion") {
      return activeAccounts.filter((a) => a.id !== sourceAccount.id && a.currency !== sourceAccount.currency);
    }
    return [];
  }, [activeAccounts, liabilityAccounts, mode, sourceAccount]);

  const effectiveDestId = destOptions.some((a) => a.id === destAccountId)
    ? destAccountId
    : (destOptions[0]?.id ?? "");
  const destAccount = activeAccounts.find((a) => a.id === effectiveDestId) ?? null;

  const sourceIsTaxed = Boolean(sourceAccount && !isLiabilityAccount(sourceAccount.account_type) && sourceAccount.gmf_regime === "taxed");

  // Default GMF checkbox ON when moving money out of a taxed COP bank account.
  useEffect(() => {
    if ((mode === "transfer" || mode === "card_payment") && sourceAccount) {
      setApplyGmf(sourceAccount.currency === "COP" && sourceAccount.gmf_regime === "taxed");
    } else {
      setApplyGmf(false);
    }
  }, [mode, sourceAccount]);

  const previewResult = useMemo<{ payload: TreasuryEntryPayload | null; gmfMinor: number }>(() => {
    if (!sourceAccount || !amountInput.trim()) return { payload: null, gmfMinor: 0 };
    try {
      const amountMinor = toMinorUnits(amountInput);
      if (amountMinor <= 0) return { payload: null, gmfMinor: 0 };
      const desc = description.trim() || tr.entryKinds[mode];

      if (mode === "expense") {
        const cat = TREASURY_EXPENSE_CATEGORIES.find((c) => c.slug === expenseCategory) ?? TREASURY_EXPENSE_CATEGORIES[0];
        return {
          payload: buildExpenseEntry({
            bookingDate,
            description: desc,
            accountId: sourceAccount.id,
            currency: sourceAccount.currency,
            amountMinor,
            expenseSystemAccount: cat.systemAccount,
            categorySlug: cat.slug,
            status,
          }),
          gmfMinor: 0,
        };
      }
      if (mode === "income") {
        const cat = TREASURY_INCOME_CATEGORIES.find((c) => c.slug === incomeCategory) ?? TREASURY_INCOME_CATEGORIES[0];
        return {
          payload: buildIncomeEntry({
            bookingDate,
            description: desc,
            accountId: sourceAccount.id,
            currency: sourceAccount.currency,
            amountMinor,
            incomeSystemAccount: cat.systemAccount,
            categorySlug: cat.slug,
            status,
          }),
          gmfMinor: 0,
        };
      }
      if (mode === "transfer" && destAccount) {
        const gmfMinor = applyGmf ? computeGmfMinor(amountMinor) : 0;
        return {
          payload: buildTransferEntry({
            bookingDate,
            description: desc,
            fromAccountId: sourceAccount.id,
            toAccountId: destAccount.id,
            currency: sourceAccount.currency,
            amountMinor,
            applyGmf,
            status,
          }),
          gmfMinor,
        };
      }
      if (mode === "card_payment" && destAccount) {
        const gmfMinor = applyGmf ? computeGmfMinor(amountMinor) : 0;
        return {
          payload: buildCardPaymentEntry({
            bookingDate,
            description: desc,
            fromAssetAccountId: sourceAccount.id,
            toLiabilityAccountId: destAccount.id,
            currency: sourceAccount.currency,
            amountMinor,
            applyGmf,
            status,
          }),
          gmfMinor,
        };
      }
      if (mode === "fx_conversion" && destAccount && targetAmountInput.trim()) {
        const targetMinor = toMinorUnits(targetAmountInput);
        if (targetMinor <= 0) return { payload: null, gmfMinor: 0 };
        return {
          payload: buildFxConversionEntry({
            bookingDate,
            description: desc,
            fromAccountId: sourceAccount.id,
            fromCurrency: sourceAccount.currency,
            fromAmountMinor: amountMinor,
            toAccountId: destAccount.id,
            toCurrency: destAccount.currency,
            toAmountMinor: targetMinor,
            status,
          }),
          gmfMinor: 0,
        };
      }
      return { payload: null, gmfMinor: 0 };
    } catch {
      return { payload: null, gmfMinor: 0 };
    }
  }, [
    amountInput,
    applyGmf,
    bookingDate,
    description,
    destAccount,
    expenseCategory,
    incomeCategory,
    mode,
    sourceAccount,
    status,
    targetAmountInput,
    tr.entryKinds,
  ]);

  function resolveLegLabel(leg: { account_id?: string; system_account_name?: string }): string {
    if (leg.system_account_name) return systemAccountLabel(leg.system_account_name, tr);
    const match = activeAccounts.find((a) => a.id === leg.account_id);
    return match ? `${match.name} (${match.institution})` : leg.account_id ?? "";
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);
    if (!description.trim()) {
      setError(tr.descriptionRequiredError);
      return;
    }
    if (!previewResult.payload) {
      setError(tr.invalidEntryError);
      return;
    }
    const err = await onSubmitEntry({
      ...previewResult.payload,
      description: description.trim(),
    });
    if (err) setError(err);
  }

  const modes: EntryFormMode[] = ["expense", "income", "transfer", "card_payment", "fx_conversion"];

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal"
      aria-labelledby="treasury-entry-modal-title"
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
          <p className="oracle-monitor-kicker">THE TREASURY / LEDGER</p>
          <h2 id="treasury-entry-modal-title">{tr.recordEntryTitle}</h2>
        </div>
        <button
          type="button"
          className="icon-button outline"
          aria-label={t.common.close}
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} aria-hidden />
        </button>
      </header>

      <div className="segments treasury-entry-modes" role="group" aria-label={tr.entryKindLabel}>
        {modes.map((kind) => (
          <button
            key={kind}
            type="button"
            aria-pressed={mode === kind}
            disabled={busy}
            onClick={() => { setMode(kind); setError(null); }}
          >
            {tr.entryKinds[kind]}
          </button>
        ))}
      </div>

      <form className="treasury-form" onSubmit={(event) => { void handleSubmit(event); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{tr.descriptionLabel}</span>
            <input
              ref={firstInputRef}
              type="text"
              required
              maxLength={240}
              placeholder={tr.descriptionPlaceholder}
              value={description}
              disabled={busy}
              onChange={(event) => setDescription(event.target.value)}
            />
          </label>

          <label className="treasury-field">
            <span>{tr.bookingDateLabel}</span>
            <input
              type="date"
              required
              value={bookingDate}
              disabled={busy}
              onChange={(event) => setBookingDate(event.target.value)}
            />
          </label>
        </div>

        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mode === "income" ? tr.destinationAccountLabel : tr.sourceAccountLabel}</span>
            <select
              value={effectiveSourceId}
              disabled={busy || !sourceOptions.length}
              onChange={(event) => setSourceAccountId(event.target.value)}
            >
              {sourceOptions.map((account) => (
                <option key={account.id} value={account.id}>
                  {account.name} · {account.institution} ({account.currency})
                </option>
              ))}
            </select>
          </label>

          {(mode === "transfer" || mode === "card_payment" || mode === "fx_conversion") && (
            <label className="treasury-field">
              <span>{mode === "card_payment" ? tr.targetLiabilityLabel : tr.destinationAccountLabel}</span>
              <select
                value={effectiveDestId}
                disabled={busy || !destOptions.length}
                onChange={(event) => setDestAccountId(event.target.value)}
              >
                {destOptions.length === 0 ? (
                  <option value="">{tr.noCompatibleAccountOption}</option>
                ) : (
                  destOptions.map((account) => (
                    <option key={account.id} value={account.id}>
                      {account.name} · {account.institution} ({account.currency})
                    </option>
                  ))
                )}
              </select>
            </label>
          )}

          {mode === "expense" && (
            <label className="treasury-field">
              <span>{tr.categoryLabel}</span>
              <select
                value={expenseCategory}
                disabled={busy}
                onChange={(event) => setExpenseCategory(event.target.value)}
              >
                {TREASURY_EXPENSE_CATEGORIES.map((cat) => (
                  <option key={cat.slug} value={cat.slug}>
                    {tr.categories[cat.slug]}
                  </option>
                ))}
              </select>
            </label>
          )}

          {mode === "income" && (
            <label className="treasury-field">
              <span>{tr.categoryLabel}</span>
              <select
                value={incomeCategory}
                disabled={busy}
                onChange={(event) => setIncomeCategory(event.target.value)}
              >
                {TREASURY_INCOME_CATEGORIES.map((cat) => (
                  <option key={cat.slug} value={cat.slug}>
                    {tr.categories[cat.slug]}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>
              {mode === "fx_conversion" && sourceAccount
                ? `${tr.sourceAmountLabel} (${sourceAccount.currency})`
                : `${tr.amountLabel}${sourceAccount ? ` (${sourceAccount.currency})` : ""}`}
            </span>
            <input
              type="text"
              inputMode="decimal"
              required
              placeholder="0"
              value={amountInput}
              disabled={busy}
              onChange={(event) => setAmountInput(event.target.value)}
            />
          </label>

          {mode === "fx_conversion" ? (
            <label className="treasury-field">
              <span>
                {destAccount
                  ? `${tr.targetAmountLabel} (${destAccount.currency})`
                  : tr.targetAmountLabel}
              </span>
              <input
                type="text"
                inputMode="decimal"
                required
                placeholder="0"
                value={targetAmountInput}
                disabled={busy || !destAccount}
                onChange={(event) => setTargetAmountInput(event.target.value)}
              />
            </label>
          ) : (
            <label className="treasury-field">
              <span>{tr.entryStatusLabel}</span>
              <select
                value={status}
                disabled={busy}
                onChange={(event) => setStatus(event.target.value as "provisional" | "reconciled")}
              >
                <option value="provisional">{tr.statuses.provisional}</option>
                <option value="reconciled">{tr.statuses.reconciled}</option>
              </select>
            </label>
          )}
        </div>

        {(mode === "transfer" || mode === "card_payment") && sourceAccount?.currency === "COP" && (
          <label className="check-line">
            <input
              type="checkbox"
              checked={applyGmf}
              disabled={busy}
              onChange={(event) => setApplyGmf(event.target.checked)}
            />
            <span>
              {sourceIsTaxed ? tr.applyGmfTaxedLabel : tr.applyGmfOptionalLabel}
              {previewResult.gmfMinor > 0 ? ` (${formatMinorCurrency(previewResult.gmfMinor, "COP")})` : ""}
            </span>
          </label>
        )}

        {previewResult.payload && (
          <section className="treasury-balance-preview" aria-label={tr.doubleEntryPreviewTitle}>
            <div className="treasury-balance-preview-head">
              <span>{tr.doubleEntryPreviewTitle}</span>
              <span className="treasury-balanced-pill">{tr.balancedLabel}</span>
            </div>
            <ul className="treasury-postings-list">
              {previewResult.payload.postings.map((leg, idx) => (
                <li key={`${leg.account_id ?? leg.system_account_name}-${idx}`}>
                  <span>{resolveLegLabel(leg)}</span>
                  <strong className={`treasury-amount${leg.amount_minor > 0 ? " is-debit" : " is-credit"}`}>
                    {formatMinorCurrency(leg.amount_minor, leg.currency, { signed: true })}
                  </strong>
                </li>
              ))}
            </ul>
          </section>
        )}

        {error && <p className="error" role="alert">{error}</p>}

        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="submit" disabled={busy || !previewResult.payload}>
            {busy ? t.common.saving : tr.recordEntryAction}
          </button>
        </div>
      </form>
    </dialog>
  );
}
