"use client";

import { CARD_ALIAS_LIMIT, cardAliasKinds, validCardAlias, type CardAlias } from "@/lib/treasury/card-aliases";

import { useEffect, useRef, useState, type FormEvent } from "react";
import { X } from "lucide-react";
import {
  COLOMBIAN_INSTITUTIONS,
  TREASURY_CURRENCIES,
  isLiabilityAccount,
  toMinorUnits,
  type RealAccountType,
  type TreasuryAccountSummary,
  type TreasuryCurrency,
  type TreasuryGmfRegime,
} from "@/lib/treasury/ledger";
import { useI18n } from "../i18n-provider";

const ACCOUNT_TYPES: readonly RealAccountType[] = [
  "asset_bank",
  "asset_wallet",
  "asset_cash",
  "liability_credit_card",
  "liability_loan",
];

const GMF_REGIMES: readonly TreasuryGmfRegime[] = [
  "exempt_350_uvt",
  "bajo_monto_65_uvt",
  "taxed",
  "na",
];

function isPresetInstitution(name: string): boolean {
  return (COLOMBIAN_INSTITUTIONS as readonly string[]).includes(name);
}

export default function AccountModal({
  initial,
  busy,
  onSave,
  onClose,
}: {
  initial: TreasuryAccountSummary | null;
  busy: boolean;
  onSave: (payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const dialogRef = useRef<HTMLDialogElement>(null);
  const firstInputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const isEdit = Boolean(initial);
  const initialPreset = initial
    ? (isPresetInstitution(initial.institution) ? initial.institution : "__custom__")
    : COLOMBIAN_INSTITUTIONS[0];

  const [name, setName] = useState(initial?.name ?? "");
  const [institutionChoice, setInstitutionChoice] = useState<string>(initialPreset);
  const [customInstitution, setCustomInstitution] = useState(
    initial && !isPresetInstitution(initial.institution) ? initial.institution : "",
  );
  const [accountType, setAccountType] = useState<RealAccountType>(initial?.account_type ?? "asset_bank");
  const [currency, setCurrency] = useState<TreasuryCurrency>(initial?.currency ?? "COP");
  const [last4, setLast4] = useState(initial?.last4 ?? "");
  const [aliases, setAliases] = useState<CardAlias[]>(initial?.aliases ?? []);
  const [gmfRegime, setGmfRegime] = useState<TreasuryGmfRegime>(initial?.gmf_regime ?? "taxed");
  const [isGmfExempt, setIsGmfExempt] = useState(initial?.is_gmf_exempt ?? false);
  const [creditLimit, setCreditLimit] = useState(
    initial?.credit_limit_minor != null ? String(initial.credit_limit_minor / 100) : "",
  );
  const [cutoffDay, setCutoffDay] = useState(initial?.cutoff_day != null ? String(initial.cutoff_day) : "");
  const [paymentDueDay, setPaymentDueDay] = useState(
    initial?.payment_due_day != null ? String(initial.payment_due_day) : "",
  );
  const [interestEa, setInterestEa] = useState(
    initial?.interest_rate_ea != null ? String(Number((initial.interest_rate_ea * 100).toFixed(2))) : "",
  );
  const [yieldEa, setYieldEa] = useState(
    initial?.yield_rate_ea != null ? String(Number((initial.yield_rate_ea * 100).toFixed(2))) : "",
  );
  const [breBKey, setBreBKey] = useState(initial?.bre_b_key ?? "");
  const [isSecondary, setIsSecondary] = useState(Boolean(initial?.is_secondary));
  const [openingBalance, setOpeningBalance] = useState("");
  const [error, setError] = useState<string | null>(null);

  const liability = isLiabilityAccount(accountType);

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

  function handleGmfExemptChange(checked: boolean) {
    setIsGmfExempt(checked);
    if (checked) setGmfRegime("exempt_350_uvt");
    else if (gmfRegime === "exempt_350_uvt") setGmfRegime("taxed");
  }

  function handleGmfRegimeChange(next: TreasuryGmfRegime) {
    setGmfRegime(next);
    setIsGmfExempt(next === "exempt_350_uvt");
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    const institution = (institutionChoice === "__custom__" ? customInstitution : institutionChoice).trim();
    if (!name.trim() || !institution) {
      setError(tr.accountFormRequiredError);
      return;
    }
    if (last4.trim() && !/^\d{4}$/.test(last4.trim())) {
      setError(tr.invalidLast4Error);
      return;
    }
    if (!aliases.every(validCardAlias)) {
      setError(tr.alias.invalid);
      return;
    }

    let creditLimitMinor: number | null = null;
    if (liability && creditLimit.trim()) {
      try {
        const parsed = toMinorUnits(creditLimit);
        if (parsed < 0) throw new Error();
        creditLimitMinor = parsed;
      } catch {
        setError(tr.invalidAmountError);
        return;
      }
    }

    let openingMinor = 0;
    if (!isEdit && openingBalance.trim()) {
      try {
        openingMinor = toMinorUnits(openingBalance);
        if (openingMinor < 0) {
          setError(tr.positiveOpeningHint);
          return;
        }
      } catch {
        setError(tr.invalidAmountError);
        return;
      }
    }

    const parsedCutoff = cutoffDay.trim() ? Number(cutoffDay.trim()) : null;
    const parsedDue = paymentDueDay.trim() ? Number(paymentDueDay.trim()) : null;
    if (
      (parsedCutoff !== null && (!Number.isInteger(parsedCutoff) || parsedCutoff < 1 || parsedCutoff > 31))
      || (parsedDue !== null && (!Number.isInteger(parsedDue) || parsedDue < 1 || parsedDue > 31))
    ) {
      setError(tr.invalidDayError);
      return;
    }

    const parsedInterest = interestEa.trim() ? Number(interestEa.trim()) / 100 : null;
    const parsedYield = yieldEa.trim() ? Number(yieldEa.trim()) / 100 : null;
    if (
      (parsedInterest !== null && (!Number.isFinite(parsedInterest) || parsedInterest < 0 || parsedInterest > 2))
      || (parsedYield !== null && (!Number.isFinite(parsedYield) || parsedYield < 0 || parsedYield > 2))
    ) {
      setError(tr.invalidRateError);
      return;
    }

    const payload: Record<string, unknown> = {
      ...(initial ? { id: initial.id } : {}),
      name: name.trim(),
      institution,
      account_type: accountType,
      currency,
      last4: last4.trim() || null,
      aliases,
      is_gmf_exempt: !liability && isGmfExempt,
      gmf_regime: liability ? "na" : gmfRegime,
      credit_limit_minor: creditLimitMinor,
      cutoff_day: liability ? parsedCutoff : null,
      payment_due_day: liability ? parsedDue : null,
      interest_rate_ea: liability ? parsedInterest : null,
      yield_rate_ea: !liability ? parsedYield : null,
      bre_b_key: !liability ? (breBKey.trim() || null) : null,
      is_secondary: isSecondary,
      ...(!isEdit && openingMinor > 0 ? { opening_balance_minor: openingMinor } : {}),
    };

    const err = await onSave(payload);
    if (err) setError(err);
  }

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal"
      aria-labelledby="treasury-account-modal-title"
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
          <p className="oracle-monitor-kicker">THE TREASURY / VAULT</p>
          <h2 id="treasury-account-modal-title">{isEdit ? tr.editAccountTitle : tr.newAccountTitle}</h2>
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

      <form className="treasury-form" onSubmit={(event) => { void handleSubmit(event); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{tr.accountNameLabel}</span>
            <input
              ref={firstInputRef}
              type="text"
              required
              maxLength={120}
              placeholder={tr.accountNamePlaceholder}
              value={name}
              disabled={busy}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <label className="treasury-field">
            <span>{tr.institutionLabel}</span>
            <select
              value={institutionChoice}
              disabled={busy}
              onChange={(event) => setInstitutionChoice(event.target.value)}
            >
              {COLOMBIAN_INSTITUTIONS.map((entity) => (
                <option key={entity} value={entity}>{entity}</option>
              ))}
              <option value="__custom__">{tr.customInstitutionOption}</option>
            </select>
          </label>
        </div>

        {institutionChoice === "__custom__" && (
          <label className="treasury-field">
            <span>{tr.customInstitutionLabel}</span>
            <input
              type="text"
              required
              maxLength={120}
              placeholder={tr.customInstitutionPlaceholder}
              value={customInstitution}
              disabled={busy}
              onChange={(event) => setCustomInstitution(event.target.value)}
            />
          </label>
        )}

        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{tr.accountTypeLabel}</span>
            <select
              value={accountType}
              disabled={busy || isEdit}
              onChange={(event) => {
                const nextType = event.target.value as RealAccountType;
                setAccountType(nextType);
                if (isLiabilityAccount(nextType)) {
                  setIsGmfExempt(false);
                  setGmfRegime("na");
                }
              }}
            >
              {ACCOUNT_TYPES.map((kind) => (
                <option key={kind} value={kind}>{tr.accountTypes[kind]}</option>
              ))}
            </select>
          </label>

          <label className="treasury-field">
            <span>{tr.currencyLabel}</span>
            <select
              value={currency}
              disabled={busy || isEdit}
              onChange={(event) => setCurrency(event.target.value as TreasuryCurrency)}
            >
              {TREASURY_CURRENCIES.map((code) => (
                <option key={code} value={code}>{code}</option>
              ))}
            </select>
          </label>
        </div>

        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{tr.last4Label}</span>
            <input
              type="text"
              inputMode="numeric"
              maxLength={4}
              placeholder="1234"
              value={last4}
              disabled={busy}
              onChange={(event) => setLast4(event.target.value.replace(/\D/g, "").slice(0, 4))}
            />
          </label>

          {!isEdit && (
            <label className="treasury-field">
              <span>{liability ? tr.openingDebtLabel : tr.openingBalanceLabel}</span>
              <input
                type="text"
                inputMode="decimal"
                placeholder="0"
                value={openingBalance}
                disabled={busy}
                onChange={(event) => setOpeningBalance(event.target.value)}
              />
            </label>
          )}
        </div>

        {!liability && (
          <>
            <div className="treasury-form-grid">
              <label className="treasury-field">
                <span>{tr.gmfRegimeLabel}</span>
                <select
                  value={gmfRegime}
                  disabled={busy}
                  onChange={(event) => handleGmfRegimeChange(event.target.value as TreasuryGmfRegime)}
                >
                  {GMF_REGIMES.map((regime) => (
                    <option key={regime} value={regime}>{tr.gmfRegimes[regime]}</option>
                  ))}
                </select>
              </label>

              <label className="treasury-field">
                <span>{tr.yieldRateLabel}</span>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  max="200"
                  placeholder="9.50"
                  value={yieldEa}
                  disabled={busy}
                  onChange={(event) => setYieldEa(event.target.value)}
                />
              </label>
            </div>

            <label className="check-line">
              <input
                type="checkbox"
                checked={isGmfExempt}
                disabled={busy}
                onChange={(event) => handleGmfExemptChange(event.target.checked)}
              />
              <span>{tr.gmfExemptToggle}</span>
            </label>

            <label className="treasury-field">
              <span>{tr.breBKeyLabel}</span>
              <input
                type="text"
                maxLength={120}
                placeholder={tr.breBKeyPlaceholder}
                value={breBKey}
                disabled={busy}
                onChange={(event) => setBreBKey(event.target.value)}
              />
            </label>
          </>
        )}

        {liability && (
          <div className="treasury-form-grid">
            <label className="treasury-field">
              <span>{tr.creditLimitLabel}</span>
              <input
                type="text"
                inputMode="decimal"
                placeholder="5000000"
                value={creditLimit}
                disabled={busy}
                onChange={(event) => setCreditLimit(event.target.value)}
              />
            </label>

            <label className="treasury-field">
              <span>{tr.interestRateLabel}</span>
              <input
                type="number"
                step="0.01"
                min="0"
                max="200"
                placeholder="26.50"
                value={interestEa}
                disabled={busy}
                onChange={(event) => setInterestEa(event.target.value)}
              />
            </label>

            <label className="treasury-field">
              <span>{tr.cutoffDayLabel}</span>
              <input
                type="number"
                min="1"
                max="31"
                placeholder="15"
                value={cutoffDay}
                disabled={busy}
                onChange={(event) => setCutoffDay(event.target.value)}
              />
            </label>

            <label className="treasury-field">
              <span>{tr.paymentDueDayLabel}</span>
              <input
                type="number"
                min="1"
                max="31"
                placeholder="5"
                value={paymentDueDay}
                disabled={busy}
                onChange={(event) => setPaymentDueDay(event.target.value)}
              />
            </label>
          </div>
        )}

        <label className="check-line">
          <input
            type="checkbox"
            checked={isSecondary}
            disabled={busy}
            onChange={(event) => setIsSecondary(event.target.checked)}
          />
          <span>{tr.secondaryAccountToggle}</span>
        </label>

        <fieldset className="treasury-aliases">
          <legend>{tr.alias.title}</legend>
          {aliases.map((alias, index) => <div key={index} className="treasury-alias-row">
            <label className="treasury-field"><span>{tr.alias.kind}</span>
              <select value={alias.kind} disabled={busy} onChange={(event) => {
                const kind = event.target.value as CardAlias["kind"];
                setAliases((current) => current.map((item, at) => at === index ? { ...item, kind } : item));
              }}>
                {cardAliasKinds.map((kind) => <option key={kind} value={kind}>{tr.alias.kinds[kind]}</option>)}
              </select>
            </label>
            <label className="treasury-field"><span>{tr.alias.value}</span>
              <input required value={alias.value} maxLength={alias.kind === "last4" ? 4 : 80}
                inputMode={alias.kind === "last4" ? "numeric" : "text"} disabled={busy} onChange={(event) => {
                  const value = event.target.value;
                  setAliases((current) => current.map((item, at) => at === index ? { ...item, value } : item));
                }} />
            </label>
            <button className="secondary compact" type="button" disabled={busy}
              onClick={() => setAliases((current) => current.filter((_, at) => at !== index))}>{tr.alias.remove}</button>
          </div>)}
          <button className="secondary compact" type="button" disabled={busy || aliases.length >= CARD_ALIAS_LIMIT}
            onClick={() => setAliases((current) => [...current, { kind: "wallet_name", value: "" }])}>{tr.alias.add}</button>
        </fieldset>

        {error && <p className="error" role="alert">{error}</p>}

        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="submit" disabled={busy}>
            {busy ? t.common.saving : isEdit ? tr.saveAccountAction : tr.createAccountAction}
          </button>
        </div>
      </form>
    </dialog>
  );
}
