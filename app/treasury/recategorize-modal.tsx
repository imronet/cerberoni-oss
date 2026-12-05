"use client";

import { Tag, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { isStepUpRequiredError } from "@/lib/mfa";
import { getSupabase } from "@/lib/supabase";
import { systemAccountLabel } from "@/lib/treasury/display-labels";
import type { TreasuryJournalEntry, TreasurySystemAccount } from "@/lib/treasury/ledger";
import {
  deriveRulePattern,
  entryCategoryPosting,
  entryDirection,
  entryDisplayTitle,
  entryRawDescription,
  findMatchingUncategorizedEntryIds,
  isEntryReclassifiable,
  isValidDisplayName,
  isValidRulePattern,
  MAX_RECLASSIFY_BATCH_SIZE,
  MAX_RULE_PATTERN_LENGTH,
  type CategorizationMatchKind,
} from "@/lib/treasury/recategorizer";
import { useI18n } from "../i18n-provider";

export interface ReclassifyPayload {
  display_name?: string;
  target_category_account_id?: string;
}

export interface SaveRulePayload {
  id?: string;
  match_pattern: string;
  match_kind: CategorizationMatchKind;
  direction: "outflow" | "inflow" | null;
  target_category_account_id: string;
  display_name: string | null;
  priority: number;
  active: boolean;
}

export default function RecategorizeModal({
  entry,
  systemAccounts,
  busy,
  onReclassifyEntry,
  onReclassifyBatch,
  onSaveRule,
  onRequireAal2,
  onClose,
}: {
  entry: TreasuryJournalEntry;
  systemAccounts: readonly TreasurySystemAccount[];
  busy: boolean;
  onReclassifyEntry: (entryId: string, payload: ReclassifyPayload) => Promise<string | null>;
  onReclassifyBatch: (entryIds: string[], payload: ReclassifyPayload) => Promise<string | null>;
  onSaveRule: (payload: SaveRulePayload) => Promise<string | null>;
  onRequireAal2?: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const rc = tr.recategorizer;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const { canRecategorize } = isEntryReclassifiable(entry);
  const categoryLeg = useMemo(() => entryCategoryPosting(entry), [entry]);
  const direction = useMemo(() => entryDirection(entry), [entry]);
  const rawDesc = entryRawDescription(entry);
  const initialTitle = entryDisplayTitle(entry);

  const eligibleCategoryAccounts = useMemo(() => {
    if (!canRecategorize || !categoryLeg) return [];
    const sameCurrency = systemAccounts.filter(
      (acct) => acct.account_type === categoryLeg.account_type && acct.currency === categoryLeg.currency,
    );
    if (sameCurrency.length > 0) return sameCurrency;
    const seen = new Set<string>();
    return systemAccounts.filter((acct) => {
      if (acct.account_type !== categoryLeg.account_type || seen.has(acct.name)) return false;
      seen.add(acct.name);
      return true;
    });
  }, [canRecategorize, categoryLeg, systemAccounts]);

  const [displayName, setDisplayName] = useState(initialTitle);
  const [targetCategoryId, setTargetCategoryId] = useState(
    categoryLeg?.account_id ?? eligibleCategoryAccounts[0]?.id ?? "",
  );
  const [saveRule, setSaveRule] = useState(false);
  const [rulePattern, setRulePattern] = useState(() => deriveRulePattern(rawDesc));
  const [matchKind, setMatchKind] = useState<CategorizationMatchKind>("contains");
  const [priorityText, setPriorityText] = useState("100");
  const [applySimilar, setApplySimilar] = useState(false);
  const [similarIds, setSimilarIds] = useState<string[]>([]);
  const [checkingSimilar, setCheckingSimilar] = useState(false);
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

  const effectivePattern = rulePattern.trim() || deriveRulePattern(rawDesc);

  useEffect(() => {
    if (!canRecategorize || !isValidRulePattern(effectivePattern)) {
      setSimilarIds([]);
      setCheckingSimilar(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      setCheckingSimilar(true);
      void (async () => {
        try {
          const { data, error: rpcError } = await getSupabase()
            .rpc("treasury_ledger_page", {
              p_limit: MAX_RECLASSIFY_BATCH_SIZE,
              p_query: effectivePattern,
              p_uncategorized_only: true,
            })
            .abortSignal(controller.signal);
          if (controller.signal.aborted) return;
          if (rpcError) {
            if (isStepUpRequiredError(rpcError) || rpcError.message?.includes("TREASURY_AAL2_REQUIRED")) {
              onRequireAal2?.();
            }
            setSimilarIds([]);
            return;
          }
          const payload = (data ?? {}) as { entries?: TreasuryJournalEntry[] };
          const candidates = Array.isArray(payload.entries) ? payload.entries : [];
          const matches = findMatchingUncategorizedEntryIds(candidates, {
            pattern: effectivePattern,
            matchKind,
            direction,
            excludeEntryId: entry.id,
            limit: MAX_RECLASSIFY_BATCH_SIZE - 1,
          });
          setSimilarIds(matches);
        } catch {
          if (!controller.signal.aborted) setSimilarIds([]);
        } finally {
          if (!controller.signal.aborted) setCheckingSimilar(false);
        }
      })();
    }, 220);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [canRecategorize, direction, effectivePattern, entry.id, matchKind, onRequireAal2]);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    const cleanName = displayName.trim();
    if (!isValidDisplayName(cleanName, 240)) {
      setError(rc.invalidDisplayNameError);
      return;
    }

    if (canRecategorize && !targetCategoryId) {
      setError(rc.invalidCategoryError);
      return;
    }

    let parsedPriority = 100;
    if (saveRule) {
      if (!isValidRulePattern(rulePattern)) {
        setError(rc.invalidPatternError);
        return;
      }
      const p = Number.parseInt(priorityText, 10);
      parsedPriority = Number.isFinite(p) && p >= 1 && p <= 10000 ? p : 100;
    }

    const payload: ReclassifyPayload = {
      display_name: cleanName,
      ...(canRecategorize && targetCategoryId ? { target_category_account_id: targetCategoryId } : {}),
    };

    const reclassifyErr =
      canRecategorize && applySimilar && similarIds.length > 0
        ? await onReclassifyBatch([entry.id, ...similarIds.slice(0, MAX_RECLASSIFY_BATCH_SIZE - 1)], payload)
        : await onReclassifyEntry(entry.id, payload);

    if (reclassifyErr) {
      setError(reclassifyErr);
      return;
    }

    if (canRecategorize && saveRule && targetCategoryId) {
      const ruleErr = await onSaveRule({
        match_pattern: rulePattern.trim(),
        match_kind: matchKind,
        direction,
        target_category_account_id: targetCategoryId,
        display_name: cleanName.slice(0, 120),
        priority: parsedPriority,
        active: true,
      });
      if (ruleErr) {
        setError(ruleErr);
        return;
      }
    }

    onClose();
  }

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal"
      aria-labelledby="treasury-reclassify-title"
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
          <p className="oracle-monitor-kicker">THE TREASURY / RECATEGORIZER</p>
          <h2 id="treasury-reclassify-title">
            {canRecategorize ? rc.modalTitle : rc.renameModalTitle}
          </h2>
        </div>
        <button type="button" className="icon-button outline" aria-label={t.common.close} disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>

      <p className="muted">{canRecategorize ? rc.modalDesc : rc.nonCategorizableNote}</p>

      <div className="treasury-raw-callout">
        <span className="treasury-metric-label">{rc.rawDescriptionLabel}</span>
        <code>{rawDesc}</code>
      </div>

      <form className="treasury-form" onSubmit={(event) => { void handleSubmit(event); }}>
        <label className="treasury-field">
          <span>{rc.displayNameLabel}</span>
          <input
            ref={inputRef}
            type="text"
            required
            maxLength={240}
            placeholder={rc.displayNamePlaceholder}
            value={displayName}
            disabled={busy}
            onChange={(event) => setDisplayName(event.target.value)}
          />
        </label>

        {canRecategorize && (
          <label className="treasury-field">
            <span>{rc.categoryLabel}</span>
            <select
              required
              value={targetCategoryId}
              disabled={busy || eligibleCategoryAccounts.length === 0}
              onChange={(event) => setTargetCategoryId(event.target.value)}
            >
              {eligibleCategoryAccounts.map((acct) => (
                <option key={acct.id} value={acct.id}>
                  {systemAccountLabel(acct.name, tr)} ({acct.currency})
                </option>
              ))}
            </select>
          </label>
        )}

        {canRecategorize && (
          <div className="treasury-rule-box">
            <label className="check-line">
              <input
                type="checkbox"
                checked={saveRule}
                disabled={busy}
                onChange={(event) => setSaveRule(event.target.checked)}
              />
              <span>{rc.saveRuleToggle}</span>
            </label>

            {saveRule && (
              <div className="treasury-form-grid">
                <label className="treasury-field">
                  <span>{rc.rulePatternLabel}</span>
                  <input
                    type="text"
                    required
                    maxLength={MAX_RULE_PATTERN_LENGTH}
                    placeholder={rc.rulePatternPlaceholder}
                    value={rulePattern}
                    disabled={busy}
                    onChange={(event) => setRulePattern(event.target.value)}
                  />
                </label>

                <label className="treasury-field">
                  <span>{rc.ruleMatchKindLabel}</span>
                  <select
                    value={matchKind}
                    disabled={busy}
                    onChange={(event) => setMatchKind(event.target.value as CategorizationMatchKind)}
                  >
                    <option value="contains">{rc.ruleMatchKinds.contains}</option>
                    <option value="exact">{rc.ruleMatchKinds.exact}</option>
                  </select>
                </label>

                <label className="treasury-field">
                  <span>{rc.rulePriorityLabel}</span>
                  <input
                    type="number"
                    min={1}
                    max={10000}
                    step={1}
                    value={priorityText}
                    disabled={busy}
                    onChange={(event) => setPriorityText(event.target.value)}
                  />
                </label>
              </div>
            )}

            {checkingSimilar ? (
              <p className="muted treasury-similar-hint" role="status">{rc.applySimilarChecking}</p>
            ) : similarIds.length > 0 ? (
              <>
                <label className="check-line">
                  <input
                    type="checkbox"
                    checked={applySimilar}
                    disabled={busy}
                    onChange={(event) => setApplySimilar(event.target.checked)}
                  />
                  <span>{fmt(rc.applySimilarToggle, { count: similarIds.length })}</span>
                </label>
                {similarIds.length >= MAX_RECLASSIFY_BATCH_SIZE - 1 && (
                  <small className="muted">{rc.applySimilarCapNote}</small>
                )}
              </>
            ) : (
              <p className="muted treasury-similar-hint">{rc.applySimilarNone}</p>
            )}
          </div>
        )}

        {error && <p className="error" role="alert">{error}</p>}

        <div className="treasury-modal-actions">
          <button type="button" className="secondary" disabled={busy} onClick={onClose}>
            {t.common.cancel}
          </button>
          <button type="submit" disabled={busy}>
            <Tag size={14} aria-hidden />
            {busy ? t.common.saving : rc.confirmReclassifyAction}
          </button>
        </div>
      </form>
    </dialog>
  );
}
