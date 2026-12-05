"use client";

import { Plus, Trash2, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { fmt } from "@/lib/i18n";
import { systemAccountLabel } from "@/lib/treasury/display-labels";
import {
  isAssetAccount,
  toMinorUnits,
  TREASURY_CURRENCIES,
  type TreasuryAccountSummary,
  type TreasuryCurrency,
  type TreasurySystemAccount,
} from "@/lib/treasury/ledger";
import type {
  CommitmentKind,
  IouDirection,
  MemoryCommitment,
  MemoryCommitmentOccurrence,
  MemoryInformalObligation,
  MemoryInstallmentPlan,
  MemorySharedParticipantShare,
  MemorySinkingFund,
  ShareMode,
  SharedShareStatus,
} from "@/lib/treasury/memory";
import { useI18n } from "../i18n-provider";

function minorToInputString(minor: number | null | undefined): string {
  if (minor === null || minor === undefined) return "";
  const abs = Math.abs(minor);
  const whole = Math.floor(abs / 100);
  const cents = abs % 100;
  return cents === 0 ? String(whole) : `${whole}.${String(cents).padStart(2, "0")}`;
}

function ModalShell({
  title,
  kicker,
  busy,
  onClose,
  children,
}: {
  title: string;
  kicker: string;
  busy: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeBtnRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    closeBtnRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog?.open) dialog.close();
      openerRef.current?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal"
      aria-label={title}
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
          <p className="oracle-monitor-kicker">{kicker}</p>
          <h2>{title}</h2>
        </div>
        <button
          ref={closeBtnRef}
          type="button"
          className="icon-button outline"
          aria-label={t.common.close}
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} aria-hidden />
        </button>
      </header>
      {children}
    </dialog>
  );
}

interface ParticipantDraft {
  id?: string;
  participant_name: string;
  share_mode: ShareMode;
  valueText: string;
}

export function CommitmentModal({
  initial,
  accounts,
  systemAccounts,
  busy,
  onSave,
  onClose,
}: {
  initial: MemoryCommitment | null;
  accounts: readonly TreasuryAccountSummary[];
  systemAccounts: readonly TreasurySystemAccount[];
  busy: boolean;
  onSave: (payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mc = tr.memory.commitments;

  const activeAccounts = accounts.filter((a) => !a.is_archived);
  const expenseCategories = systemAccounts.filter((a) => a.account_type === "expense" && a.currency === "COP");

  const [name, setName] = useState(initial?.name ?? "");
  const [kind, setKind] = useState<CommitmentKind>(initial?.kind ?? "fixed");
  const [currency, setCurrency] = useState<TreasuryCurrency>(initial?.currency ?? "COP");
  const [amountText, setAmountText] = useState(minorToInputString(initial?.expected_amount_minor));
  const [dueDay, setDueDay] = useState(String(initial?.due_day ?? 5));
  const [defaultAccountId, setDefaultAccountId] = useState(initial?.default_account_id ?? "");
  const [categoryAccountId, setCategoryAccountId] = useState(initial?.category_account_id ?? "");
  const [keywords, setKeywords] = useState(initial?.match_keywords ?? "");
  const [fxToleranceBps, setFxToleranceBps] = useState(String(initial?.fx_tolerance_bps ?? 500));
  const [isShared, setIsShared] = useState(Boolean(initial?.is_shared));
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [participants, setParticipants] = useState<ParticipantDraft[]>(() =>
    (initial?.participants ?? []).map((p) => ({
      id: p.id,
      participant_name: p.participant_name,
      share_mode: p.share_mode,
      valueText: p.share_mode === "bps" ? String(p.share_value / 100) : minorToInputString(p.share_value),
    })),
  );
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let expectedMinor: number;
    try {
      expectedMinor = toMinorUnits(amountText);
      if (expectedMinor <= 0) throw new Error();
    } catch {
      setError(tr.invalidAmountError);
      return;
    }

    const parsedDueDay = Number.parseInt(dueDay, 10);
    if (!Number.isInteger(parsedDueDay) || parsedDueDay < 1 || parsedDueDay > 31) {
      setError(tr.invalidDayError);
      return;
    }

    const parsedTol = Number.parseInt(fxToleranceBps, 10);
    if (!Number.isInteger(parsedTol) || parsedTol < 0 || parsedTol > 5000) {
      setError(tr.invalidAmountError);
      return;
    }

    const serializedParticipants: Record<string, unknown>[] = [];
    if (isShared) {
      for (const p of participants) {
        const cleanName = p.participant_name.trim();
        if (!cleanName) continue;
        let shareValue: number;
        if (p.share_mode === "bps") {
          const pct = Number(p.valueText.replace(",", "."));
          shareValue = Math.round(pct * 100);
          if (!Number.isSafeInteger(shareValue) || shareValue < 1 || shareValue > 10000) {
            setError(tr.invalidRateError);
            return;
          }
        } else {
          try {
            shareValue = toMinorUnits(p.valueText);
            if (shareValue <= 0) throw new Error();
          } catch {
            setError(tr.invalidAmountError);
            return;
          }
        }
        serializedParticipants.push({
          ...(p.id ? { id: p.id } : {}),
          participant_name: cleanName,
          share_mode: p.share_mode,
          share_value: shareValue,
        });
      }
    }

    const err = await onSave({
      ...(initial ? { id: initial.id } : {}),
      name: name.trim(),
      kind,
      expected_amount_minor: expectedMinor,
      currency,
      due_day: parsedDueDay,
      default_account_id: defaultAccountId || null,
      category_account_id: categoryAccountId || null,
      is_shared: isShared,
      fx_tolerance_bps: parsedTol,
      match_keywords: keywords.trim() || null,
      notes: notes.trim() || null,
      participants: serializedParticipants,
    });
    if (err) setError(err);
  }

  return (
    <ModalShell
      title={initial ? mc.modalEditTitle : mc.modalCreateTitle}
      kicker="THE TREASURY / THE MEMORY"
      busy={busy}
      onClose={onClose}
    >
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mc.nameLabel}</span>
            <input required maxLength={120} placeholder={mc.namePlaceholder} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mc.kindLabel}</span>
            <select value={kind} onChange={(e) => setKind(e.target.value as CommitmentKind)}>
              <option value="fixed">{mc.kinds.fixed}</option>
              <option value="estimated">{mc.kinds.estimated}</option>
            </select>
          </label>
          <label className="treasury-field">
            <span>{tr.currencyLabel}</span>
            <select value={currency} onChange={(e) => setCurrency(e.target.value as TreasuryCurrency)}>
              {TREASURY_CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="treasury-field">
            <span>{mc.expectedAmountLabel}</span>
            <input required inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} maxLength={24} />
          </label>
          <label className="treasury-field">
            <span>{mc.dueDayField}</span>
            <input required type="number" min={1} max={31} value={dueDay} onChange={(e) => setDueDay(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mc.fxToleranceLabel}</span>
            <input type="number" min={0} max={5000} value={fxToleranceBps} onChange={(e) => setFxToleranceBps(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mc.defaultAccountLabel}</span>
            <select value={defaultAccountId} onChange={(e) => setDefaultAccountId(e.target.value)}>
              <option value="">—</option>
              {activeAccounts.map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>
              ))}
            </select>
          </label>
          <label className="treasury-field">
            <span>{mc.categoryAccountLabel}</span>
            <select value={categoryAccountId} onChange={(e) => setCategoryAccountId(e.target.value)}>
              <option value="">—</option>
              {expenseCategories.map((cat) => (
                <option key={cat.id} value={cat.id}>{systemAccountLabel(cat.name, tr)}</option>
              ))}
            </select>
          </label>
          <label className="treasury-field">
            <span>{mc.keywordsLabel}</span>
            <input maxLength={240} placeholder={mc.keywordsPlaceholder} value={keywords} onChange={(e) => setKeywords(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mc.notesLabel}</span>
            <input maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
        </div>

        <label className="check-line">
          <input type="checkbox" checked={isShared} onChange={(e) => setIsShared(e.target.checked)} />
          <span>{mc.isSharedToggle}</span>
        </label>

        {isShared && (
          <div className="memory-participants-editor">
            <div className="memory-participants-head">
              <strong>{mc.participantsLabel}</strong>
              <button
                type="button"
                className="secondary compact"
                onClick={() => setParticipants((cur) => [...cur, { participant_name: "", share_mode: "bps", valueText: "25" }])}
              >
                <Plus size={14} aria-hidden />
                {mc.addParticipant}
              </button>
            </div>
            {participants.map((p, idx) => (
              <div key={p.id ?? idx} className="memory-participant-row">
                <input
                  placeholder={mc.participantNamePlaceholder}
                  maxLength={80}
                  value={p.participant_name}
                  onChange={(e) => setParticipants((cur) => cur.map((x, i) => i === idx ? { ...x, participant_name: e.target.value } : x))}
                />
                <select
                  value={p.share_mode}
                  onChange={(e) => setParticipants((cur) => cur.map((x, i) => i === idx ? { ...x, share_mode: e.target.value as ShareMode } : x))}
                >
                  <option value="bps">{mc.shareModes.bps}</option>
                  <option value="fixed_minor">{mc.shareModes.fixed_minor}</option>
                </select>
                <input
                  inputMode="decimal"
                  value={p.valueText}
                  onChange={(e) => setParticipants((cur) => cur.map((x, i) => i === idx ? { ...x, valueText: e.target.value } : x))}
                />
                <button
                  type="button"
                  className="icon-button outline"
                  aria-label={t.common.remove}
                  onClick={() => setParticipants((cur) => cur.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={14} aria-hidden />
                </button>
              </div>
            ))}
          </div>
        )}

        {error && <p className="error" role="alert">{error}</p>}

        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? t.common.saving : t.common.save}</button>
        </div>
      </form>
    </ModalShell>
  );
}

export function SettleOccurrenceModal({
  commitment,
  occurrence,
  accounts,
  busy,
  onSettle,
  onClose,
}: {
  commitment: MemoryCommitment;
  occurrence: MemoryCommitmentOccurrence;
  accounts: readonly TreasuryAccountSummary[];
  busy: boolean;
  onSettle: (occurrenceId: string, payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mc = tr.memory.commitments;

  const eligibleAccounts = accounts.filter(
    (a) =>
      !a.is_archived &&
      (a.currency === occurrence.currency || (a.currency === "COP" && (occurrence.currency === "USD" || occurrence.currency === "EUR"))),
  );

  const [accountId, setAccountId] = useState(
    eligibleAccounts.some((a) => a.id === commitment.default_account_id)
      ? (commitment.default_account_id ?? "")
      : (eligibleAccounts[0]?.id ?? ""),
  );
  const [amountText, setAmountText] = useState(minorToInputString(occurrence.expected_amount_minor));
  const [finalCopText, setFinalCopText] = useState("");
  const [bookingDate, setBookingDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [error, setError] = useState<string | null>(null);

  const selectedAccount = eligibleAccounts.find((a) => a.id === accountId);
  const isCrossFx = Boolean(selectedAccount && selectedAccount.currency === "COP" && occurrence.currency !== "COP");

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let actualMinor: number;
    try {
      actualMinor = toMinorUnits(amountText);
      if (actualMinor <= 0) throw new Error();
    } catch {
      setError(tr.invalidAmountError);
      return;
    }

    let finalCopMinor: number | undefined;
    if (finalCopText.trim()) {
      try {
        finalCopMinor = toMinorUnits(finalCopText);
        if (finalCopMinor <= 0) throw new Error();
      } catch {
        setError(tr.invalidAmountError);
        return;
      }
    } else if (isCrossFx) {
      setError(tr.invalidAmountError);
      return;
    }

    const err = await onSettle(occurrence.id, {
      status: "paid",
      account_id: accountId,
      actual_amount_minor: actualMinor,
      booking_date: bookingDate,
      ...(finalCopMinor ? { final_cop_total_minor: finalCopMinor } : {}),
    });
    if (err) setError(err);
  }

  return (
    <ModalShell title={mc.settleModalTitle} kicker="THE TREASURY / THE MEMORY" busy={busy} onClose={onClose}>
      <p className="muted">{mc.settleModalDesc}</p>
      <p><strong>{commitment.name}</strong> · {occurrence.due_date}</p>
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mc.payAccountLabel}</span>
            <select required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">{tr.noCompatibleAccountOption}</option>
              {eligibleAccounts.map((a) => (
                <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>
              ))}
            </select>
          </label>
          <label className="treasury-field">
            <span>{fmt(mc.actualAmountLabel, { currency: occurrence.currency })}</span>
            <input required inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} maxLength={24} />
          </label>
          {(occurrence.currency !== "COP" || isCrossFx) && (
            <label className="treasury-field">
              <span>{mc.finalCopTotalLabel}</span>
              <input required={isCrossFx} inputMode="decimal" value={finalCopText} onChange={(e) => setFinalCopText(e.target.value)} maxLength={24} />
            </label>
          )}
          <label className="treasury-field">
            <span>{tr.bookingDateLabel}</span>
            <input required type="date" value={bookingDate} onChange={(e) => setBookingDate(e.target.value)} />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className="primary" disabled={busy || !accountId}>{busy ? t.common.saving : mc.confirmPayAction}</button>
        </div>
      </form>
    </ModalShell>
  );
}

export function SettleShareModal({
  commitmentName,
  share,
  accounts,
  busy,
  onSettle,
  onClose,
}: {
  commitmentName: string;
  share: MemorySharedParticipantShare;
  accounts: readonly TreasuryAccountSummary[];
  busy: boolean;
  onSettle: (shareId: string, payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mc = tr.memory.commitments;

  const copAssets = accounts.filter((a) => !a.is_archived && a.currency === "COP" && isAssetAccount(a.account_type));
  const [status, setStatus] = useState<SharedShareStatus>(share.status === "prepaid" ? "prepaid" : "paid");
  const [copText, setCopText] = useState(
    minorToInputString(share.settled_cop_minor ?? share.expected_cop_minor ?? (share.source_currency === "COP" ? share.source_amount_minor : null)),
  );
  const [targetAccountId, setTargetAccountId] = useState(copAssets[0]?.id ?? "");
  const [accountingMode, setAccountingMode] = useState<"contra_expense" | "receivable_bridge">("contra_expense");
  const [error, setError] = useState<string | null>(null);

  const isCashStatus = status === "paid" || status === "prepaid";

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let copMinor: number | undefined;
    if (isCashStatus || copText.trim()) {
      try {
        copMinor = toMinorUnits(copText);
        if (copMinor <= 0) throw new Error();
      } catch {
        setError(tr.invalidAmountError);
        return;
      }
    }

    const err = await onSettle(share.id, {
      status,
      ...(isCashStatus ? { settled_cop_minor: copMinor } : { expected_cop_minor: copMinor }),
      ...(isCashStatus && targetAccountId ? { target_account_id: targetAccountId, accounting_mode: accountingMode } : {}),
    });
    if (err) setError(err);
  }

  return (
    <ModalShell title={mc.settleShareModalTitle} kicker="THE TREASURY / CONTRA-EXPENSE" busy={busy} onClose={onClose}>
      <p className="muted">{mc.settleShareModalDesc}</p>
      <p><strong>{commitmentName}</strong> · {share.participant_name}</p>
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mc.shareStatusLabel}</span>
            <select value={status} onChange={(e) => setStatus(e.target.value as SharedShareStatus)}>
              <option value="paid">{mc.shareStatuses.paid}</option>
              <option value="prepaid">{mc.shareStatuses.prepaid}</option>
              <option value="overdue">{mc.shareStatuses.overdue}</option>
              <option value="waived">{mc.shareStatuses.waived}</option>
              <option value="pending">{mc.shareStatuses.pending}</option>
            </select>
          </label>
          <label className="treasury-field">
            <span>{mc.shareCopAmountLabel}</span>
            <input required={isCashStatus} inputMode="decimal" value={copText} onChange={(e) => setCopText(e.target.value)} maxLength={24} />
          </label>
          {isCashStatus && (
            <>
              <label className="treasury-field">
                <span>{mc.targetVaultAccountLabel}</span>
                <select value={targetAccountId} onChange={(e) => setTargetAccountId(e.target.value)}>
                  <option value="">{mc.noCashMovementOption}</option>
                  {copAssets.map((a) => (
                    <option key={a.id} value={a.id}>{a.name}</option>
                  ))}
                </select>
              </label>
              {targetAccountId && (
                <label className="treasury-field">
                  <span>{mc.accountingModeLabel}</span>
                  <select value={accountingMode} onChange={(e) => setAccountingMode(e.target.value as "contra_expense" | "receivable_bridge")}>
                    <option value="contra_expense">{mc.accountingModes.contra_expense}</option>
                    <option value="receivable_bridge">{mc.accountingModes.receivable_bridge}</option>
                  </select>
                </label>
              )}
            </>
          )}
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? t.common.saving : mc.confirmShareAction}</button>
        </div>
      </form>
    </ModalShell>
  );
}

export function IouModal({
  initial,
  accounts,
  busy,
  onSave,
  onClose,
}: {
  initial: MemoryInformalObligation | null;
  accounts: readonly TreasuryAccountSummary[];
  busy: boolean;
  onSave: (payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mi = tr.memory.ious;

  const [direction, setDirection] = useState<IouDirection>(initial?.direction ?? "i_owe");
  const [counterparty, setCounterparty] = useState(initial?.counterparty ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [currency, setCurrency] = useState<TreasuryCurrency>(initial?.currency ?? "COP");
  const [principalText, setPrincipalText] = useState(minorToInputString(initial?.principal_minor));
  const [dueDate, setDueDate] = useState(initial?.due_date ?? "");
  const [openingAccountId, setOpeningAccountId] = useState("");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [error, setError] = useState<string | null>(null);

  const matchingAccounts = accounts.filter((a) => !a.is_archived && a.currency === currency);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let principalMinor: number;
    try {
      principalMinor = toMinorUnits(principalText);
      if (principalMinor <= 0) throw new Error();
    } catch {
      setError(tr.invalidAmountError);
      return;
    }

    const err = await onSave({
      ...(initial ? { id: initial.id } : {}),
      direction,
      counterparty: counterparty.trim(),
      description: description.trim(),
      currency,
      principal_minor: principalMinor,
      due_date: dueDate || null,
      notes: notes.trim() || null,
      ...(!initial && openingAccountId ? { opening_account_id: openingAccountId } : {}),
    });
    if (err) setError(err);
  }

  return (
    <ModalShell title={initial ? mi.modalEditTitle : mi.modalCreateTitle} kicker="THE TREASURY / IOU" busy={busy} onClose={onClose}>
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mi.directionLabel}</span>
            <select disabled={Boolean(initial)} value={direction} onChange={(e) => setDirection(e.target.value as IouDirection)}>
              <option value="i_owe">{mi.directions.i_owe}</option>
              <option value="owed_to_me">{mi.directions.owed_to_me}</option>
            </select>
          </label>
          <label className="treasury-field">
            <span>{mi.counterpartyLabel}</span>
            <input required maxLength={120} placeholder={mi.counterpartyPlaceholder} value={counterparty} onChange={(e) => setCounterparty(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mi.descriptionLabel}</span>
            <input required maxLength={240} placeholder={mi.descriptionPlaceholder} value={description} onChange={(e) => setDescription(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{tr.currencyLabel}</span>
            <select disabled={Boolean(initial)} value={currency} onChange={(e) => setCurrency(e.target.value as TreasuryCurrency)}>
              {TREASURY_CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="treasury-field">
            <span>{mi.principalLabel}</span>
            <input required disabled={Boolean(initial)} inputMode="decimal" value={principalText} onChange={(e) => setPrincipalText(e.target.value)} maxLength={24} />
          </label>
          <label className="treasury-field">
            <span>{mi.dueDateLabel}</span>
            <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </label>
          {!initial && (
            <label className="treasury-field">
              <span>{mi.openingAccountLabel}</span>
              <select value={openingAccountId} onChange={(e) => setOpeningAccountId(e.target.value)}>
                <option value="">{mi.noOpeningCashOption}</option>
                {matchingAccounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>
                ))}
              </select>
            </label>
          )}
          <label className="treasury-field">
            <span>{tr.memory.commitments.notesLabel}</span>
            <input maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? t.common.saving : t.common.save}</button>
        </div>
      </form>
    </ModalShell>
  );
}

export function SettleIouModal({
  iou,
  accounts,
  mode,
  busy,
  onSettle,
  onClose,
}: {
  iou: MemoryInformalObligation;
  accounts: readonly TreasuryAccountSummary[];
  mode: "settle" | "forgive";
  busy: boolean;
  onSettle: (iouId: string, payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mi = tr.memory.ious;

  const matchingAccounts = accounts.filter((a) => !a.is_archived && a.currency === iou.currency);
  const [amountText, setAmountText] = useState(minorToInputString(iou.remaining_minor));
  const [accountId, setAccountId] = useState(matchingAccounts[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    if (mode === "forgive") {
      const err = await onSettle(iou.id, { action: "forgive" });
      if (err) setError(err);
      return;
    }

    let amountMinor: number;
    try {
      amountMinor = toMinorUnits(amountText);
      if (amountMinor <= 0 || amountMinor > iou.remaining_minor) throw new Error();
    } catch {
      setError(tr.invalidAmountError);
      return;
    }

    const err = await onSettle(iou.id, {
      action: "settle",
      amount_minor: amountMinor,
      ...(accountId ? { account_id: accountId } : {}),
    });
    if (err) setError(err);
  }

  return (
    <ModalShell
      title={mode === "forgive" ? mi.confirmForgiveAction : mi.settleModalTitle}
      kicker="THE TREASURY / BRIDGE SETTLEMENT"
      busy={busy}
      onClose={onClose}
    >
      <p className="muted">{mode === "forgive" ? mi.forgiveConfirmNote : mi.settleModalDesc}</p>
      <p><strong>{iou.counterparty}</strong> · {iou.description}</p>
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        {mode === "settle" && (
          <div className="treasury-form-grid">
            <label className="treasury-field">
              <span>{mi.settleAmountLabel} ({iou.currency})</span>
              <input required inputMode="decimal" value={amountText} onChange={(e) => setAmountText(e.target.value)} maxLength={24} />
            </label>
            <label className="treasury-field">
              <span>{mi.settleAccountLabel}</span>
              <select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">{tr.memory.commitments.noCashMovementOption}</option>
                {matchingAccounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name} ({a.currency})</option>
                ))}
              </select>
            </label>
          </div>
        )}
        {error && <p className="error" role="alert">{error}</p>}
        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className={mode === "forgive" ? "danger" : "primary"} disabled={busy}>
            {busy ? t.common.saving : mode === "forgive" ? mi.confirmForgiveAction : mi.confirmSettleAction}
          </button>
        </div>
      </form>
    </ModalShell>
  );
}

export function InstallmentModal({
  initial,
  accounts,
  busy,
  onSave,
  onClose,
}: {
  initial: MemoryInstallmentPlan | null;
  accounts: readonly TreasuryAccountSummary[];
  busy: boolean;
  onSave: (payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mp = tr.memory.installments;

  const cards = accounts.filter((a) => !a.is_archived && a.account_type === "liability_credit_card");
  const [accountId, setAccountId] = useState(initial?.account_id ?? cards[0]?.id ?? "");
  const [merchant, setMerchant] = useState(initial?.merchant ?? "");
  const [totalText, setTotalText] = useState(minorToInputString(initial?.total_amount_minor));
  const [countText, setCountText] = useState(String(initial?.installment_count ?? 6));
  const [paidText, setPaidText] = useState(String(initial?.paid_installments ?? 0));
  const [monthlyText, setMonthlyText] = useState(minorToInputString(initial?.monthly_amount_minor));
  const [startMonth, setStartMonth] = useState((initial?.start_month ?? new Date().toISOString().slice(0, 7)).slice(0, 7));
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [error, setError] = useState<string | null>(null);

  const selectedCard = cards.find((c) => c.id === accountId);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let totalMinor: number;
    try {
      totalMinor = toMinorUnits(totalText);
      if (totalMinor <= 0) throw new Error();
    } catch {
      setError(tr.invalidAmountError);
      return;
    }

    const count = Number.parseInt(countText, 10);
    const paid = Number.parseInt(paidText, 10);
    if (!Number.isInteger(count) || count < 1 || count > 72 || !Number.isInteger(paid) || paid < 0 || paid > count) {
      setError(tr.invalidAmountError);
      return;
    }

    let monthlyMinor: number | undefined;
    if (monthlyText.trim()) {
      try {
        monthlyMinor = toMinorUnits(monthlyText);
        if (monthlyMinor <= 0) throw new Error();
      } catch {
        setError(tr.invalidAmountError);
        return;
      }
    }

    const err = await onSave({
      ...(initial ? { id: initial.id } : {}),
      account_id: accountId,
      merchant: merchant.trim(),
      currency: selectedCard?.currency ?? initial?.currency ?? "COP",
      total_amount_minor: totalMinor,
      installment_count: count,
      paid_installments: paid,
      ...(monthlyMinor ? { monthly_amount_minor: monthlyMinor } : {}),
      start_month: `${startMonth}-01`,
      notes: notes.trim() || null,
    });
    if (err) setError(err);
  }

  return (
    <ModalShell title={initial ? mp.modalEditTitle : mp.modalCreateTitle} kicker="THE TREASURY / INSTALLMENTS" busy={busy} onClose={onClose}>
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mp.cardLabel}</span>
            <select required value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              {cards.map((c) => (
                <option key={c.id} value={c.id}>{c.name} ({c.currency})</option>
              ))}
            </select>
          </label>
          <label className="treasury-field">
            <span>{mp.merchantLabel}</span>
            <input required maxLength={120} placeholder={mp.merchantPlaceholder} value={merchant} onChange={(e) => setMerchant(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mp.totalAmountLabel}</span>
            <input required inputMode="decimal" value={totalText} onChange={(e) => setTotalText(e.target.value)} maxLength={24} />
          </label>
          <label className="treasury-field">
            <span>{mp.countLabel}</span>
            <input required type="number" min={1} max={72} value={countText} onChange={(e) => setCountText(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mp.paidLabel}</span>
            <input required type="number" min={0} max={72} value={paidText} onChange={(e) => setPaidText(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mp.monthlyAmountLabel}</span>
            <input inputMode="decimal" value={monthlyText} onChange={(e) => setMonthlyText(e.target.value)} maxLength={24} />
          </label>
          <label className="treasury-field">
            <span>{mp.startMonthLabel}</span>
            <input required type="month" value={startMonth} onChange={(e) => setStartMonth(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{tr.memory.commitments.notesLabel}</span>
            <input maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className="primary" disabled={busy || !accountId}>{busy ? t.common.saving : t.common.save}</button>
        </div>
      </form>
    </ModalShell>
  );
}

export function SinkingFundModal({
  initial,
  busy,
  onSave,
  onClose,
}: {
  initial: MemorySinkingFund | null;
  busy: boolean;
  onSave: (payload: Record<string, unknown>) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const mf = tr.memory.funds;

  const [name, setName] = useState(initial?.name ?? "");
  const [currency, setCurrency] = useState<TreasuryCurrency>(initial?.currency ?? "COP");
  const [targetText, setTargetText] = useState(minorToInputString(initial?.target_minor));
  const [allocatedText, setAllocatedText] = useState(minorToInputString(initial?.allocated_minor ?? 0));
  const [targetDate, setTargetDate] = useState(initial?.target_date ?? "");
  const [priority, setPriority] = useState(String(initial?.priority ?? 100));
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    let targetMinor: number;
    let allocatedMinor: number;
    try {
      targetMinor = toMinorUnits(targetText);
      allocatedMinor = allocatedText.trim() ? toMinorUnits(allocatedText) : 0;
      if (targetMinor <= 0 || allocatedMinor < 0) throw new Error();
    } catch {
      setError(tr.invalidAmountError);
      return;
    }

    const parsedPriority = Number.parseInt(priority, 10);
    if (!Number.isInteger(parsedPriority) || parsedPriority < 1 || parsedPriority > 10000) {
      setError(tr.invalidAmountError);
      return;
    }

    const err = await onSave({
      ...(initial ? { id: initial.id } : {}),
      name: name.trim(),
      currency,
      target_minor: targetMinor,
      allocated_minor: allocatedMinor,
      target_date: targetDate || null,
      priority: parsedPriority,
      notes: notes.trim() || null,
    });
    if (err) setError(err);
  }

  return (
    <ModalShell title={initial ? mf.modalEditTitle : mf.modalCreateTitle} kicker="THE TREASURY / SINKING FUND" busy={busy} onClose={onClose}>
      <form className="treasury-form" onSubmit={(e) => { void handleSubmit(e); }}>
        <div className="treasury-form-grid">
          <label className="treasury-field">
            <span>{mf.nameLabel}</span>
            <input required maxLength={120} placeholder={mf.namePlaceholder} value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{tr.currencyLabel}</span>
            <select value={currency} onChange={(e) => setCurrency(e.target.value as TreasuryCurrency)}>
              {TREASURY_CURRENCIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
          <label className="treasury-field">
            <span>{mf.targetLabel}</span>
            <input required inputMode="decimal" value={targetText} onChange={(e) => setTargetText(e.target.value)} maxLength={24} />
          </label>
          <label className="treasury-field">
            <span>{mf.allocatedLabel}</span>
            <input inputMode="decimal" value={allocatedText} onChange={(e) => setAllocatedText(e.target.value)} maxLength={24} />
          </label>
          <label className="treasury-field">
            <span>{mf.targetDateField}</span>
            <input type="date" value={targetDate} onChange={(e) => setTargetDate(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{mf.priorityLabel}</span>
            <input type="number" min={1} max={10000} value={priority} onChange={(e) => setPriority(e.target.value)} />
          </label>
          <label className="treasury-field">
            <span>{tr.memory.commitments.notesLabel}</span>
            <input maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </label>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>{t.common.cancel}</button>
          <button type="submit" className="primary" disabled={busy}>{busy ? t.common.saving : t.common.save}</button>
        </div>
      </form>
    </ModalShell>
  );
}
