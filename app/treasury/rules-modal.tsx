"use client";

import { Pencil, Plus, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { systemAccountLabel } from "@/lib/treasury/display-labels";
import type { TreasurySystemAccount } from "@/lib/treasury/ledger";
import {
  isValidDisplayName,
  isValidRulePattern,
  MAX_RULE_DISPLAY_NAME_LENGTH,
  MAX_RULE_PATTERN_LENGTH,
  sortCategorizationRules,
  type CategorizationDirection,
  type CategorizationMatchKind,
  type TreasuryCategorizationRule,
} from "@/lib/treasury/recategorizer";
import { useI18n } from "../i18n-provider";
import type { SaveRulePayload } from "./recategorize-modal";

type RuleDirectionChoice = "outflow" | "inflow" | "any";

export default function RulesModal({
  rules,
  systemAccounts,
  busy,
  onSaveRule,
  onDeleteRule,
  onClose,
}: {
  rules: readonly TreasuryCategorizationRule[];
  systemAccounts: readonly TreasurySystemAccount[];
  busy: boolean;
  onSaveRule: (payload: SaveRulePayload) => Promise<string | null>;
  onDeleteRule: (ruleId: string) => Promise<string | null>;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const rc = tr.recategorizer;

  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  const orderedRules = useMemo(() => sortCategorizationRules(rules), [rules]);

  // Deduplicate system category accounts by name (preferring COP as canonical template; SQL maps system accounts across currencies).
  const canonicalCategoryAccounts = useMemo(() => {
    const byName = new Map<string, TreasurySystemAccount>();
    for (const acct of systemAccounts) {
      if (acct.account_type !== "expense" && acct.account_type !== "income") continue;
      const existing = byName.get(acct.name);
      if (!existing || acct.currency === "COP") {
        byName.set(acct.name, acct);
      }
    }
    return [...byName.values()].sort((a, b) =>
      a.account_type === b.account_type
        ? a.name.localeCompare(b.name)
        : a.account_type === "expense"
          ? -1
          : 1,
    );
  }, [systemAccounts]);

  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [matchPattern, setMatchPattern] = useState("");
  const [matchKind, setMatchKind] = useState<CategorizationMatchKind>("contains");
  const [direction, setDirection] = useState<RuleDirectionChoice>("outflow");
  const [targetCategoryId, setTargetCategoryId] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [priorityText, setPriorityText] = useState("100");
  const [active, setActive] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    dialog?.showModal();
    closeRef.current?.focus({ preventScroll: true });
    return () => {
      if (dialog?.open) dialog.close();
      openerRef.current?.focus({ preventScroll: true });
    };
  }, []);

  const compatibleAccounts = useMemo(() => {
    if (direction === "outflow") {
      return canonicalCategoryAccounts.filter((a) => a.account_type === "expense");
    }
    if (direction === "inflow") {
      return canonicalCategoryAccounts.filter((a) => a.account_type === "income");
    }
    return canonicalCategoryAccounts;
  }, [canonicalCategoryAccounts, direction]);

  function openNewRule() {
    setError(null);
    setEditingId(null);
    setMatchPattern("");
    setMatchKind("contains");
    setDirection("outflow");
    const firstExpense = canonicalCategoryAccounts.find((a) => a.account_type === "expense");
    setTargetCategoryId(firstExpense?.id ?? canonicalCategoryAccounts[0]?.id ?? "");
    setDisplayName("");
    setPriorityText("100");
    setActive(true);
    setEditorOpen(true);
  }

  function openEditRule(rule: TreasuryCategorizationRule) {
    setError(null);
    setEditingId(rule.id);
    setMatchPattern(rule.match_pattern);
    setMatchKind(rule.match_kind);
    setDirection(rule.direction ?? "any");
    setTargetCategoryId(rule.target_category_account_id);
    setDisplayName(rule.display_name ?? "");
    setPriorityText(String(rule.priority));
    setActive(rule.active);
    setEditorOpen(true);
  }

  function handleDirectionChange(next: RuleDirectionChoice) {
    setDirection(next);
    const nextAccounts =
      next === "outflow"
        ? canonicalCategoryAccounts.filter((a) => a.account_type === "expense")
        : next === "inflow"
          ? canonicalCategoryAccounts.filter((a) => a.account_type === "income")
          : canonicalCategoryAccounts;
    if (!nextAccounts.some((a) => a.id === targetCategoryId)) {
      setTargetCategoryId(nextAccounts[0]?.id ?? "");
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setError(null);

    if (!isValidRulePattern(matchPattern)) {
      setError(rc.invalidPatternError);
      return;
    }

    const cleanName = displayName.trim();
    if (cleanName && !isValidDisplayName(cleanName, MAX_RULE_DISPLAY_NAME_LENGTH)) {
      setError(rc.invalidDisplayNameError);
      return;
    }

    if (!targetCategoryId) {
      setError(rc.invalidCategoryError);
      return;
    }

    const parsedPriority = Number.parseInt(priorityText, 10);
    const priority =
      Number.isFinite(parsedPriority) && parsedPriority >= 1 && parsedPriority <= 10000
        ? parsedPriority
        : 100;

    const sqlDirection: CategorizationDirection | null = direction === "any" ? null : direction;

    const err = await onSaveRule({
      ...(editingId ? { id: editingId } : {}),
      match_pattern: matchPattern.trim(),
      match_kind: matchKind,
      direction: sqlDirection,
      target_category_account_id: targetCategoryId,
      display_name: cleanName || null,
      priority,
      active,
    });
    if (err) {
      setError(err);
      return;
    }
    setEditorOpen(false);
    setEditingId(null);
  }

  async function handleToggleActive(rule: TreasuryCategorizationRule) {
    if (busy) return;
    setError(null);
    const err = await onSaveRule({
      id: rule.id,
      match_pattern: rule.match_pattern,
      match_kind: rule.match_kind,
      direction: rule.direction,
      target_category_account_id: rule.target_category_account_id,
      display_name: rule.display_name,
      priority: rule.priority,
      active: !rule.active,
    });
    if (err) setError(err);
  }

  async function handleDelete(ruleId: string) {
    if (busy) return;
    setError(null);
    const err = await onDeleteRule(ruleId);
    if (err) setError(err);
    if (editingId === ruleId) {
      setEditorOpen(false);
      setEditingId(null);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="delete-dialog treasury-modal treasury-rules-modal"
      aria-labelledby="treasury-rules-title"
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
          <p className="oracle-monitor-kicker">THE TREASURY / DETERMINISTIC RULES</p>
          <h2 id="treasury-rules-title">{rc.rulesModalTitle}</h2>
        </div>
        <button
          ref={closeRef}
          type="button"
          className="icon-button outline"
          aria-label={t.common.close}
          disabled={busy}
          onClick={onClose}
        >
          <X size={16} aria-hidden />
        </button>
      </header>

      <div className="treasury-rules-toolbar">
        <p className="muted">{rc.rulesModalDesc}</p>
        {!editorOpen && (
          <button
            type="button"
            className="secondary compact"
            disabled={busy || canonicalCategoryAccounts.length === 0}
            onClick={openNewRule}
          >
            <Plus size={14} aria-hidden />
            {rc.newRuleAction}
          </button>
        )}
      </div>

      {editorOpen && (
        <form className="treasury-form treasury-rule-box" onSubmit={(event) => { void handleSave(event); }}>
          <strong>{editingId ? rc.editRuleAction : rc.newRuleAction}</strong>
          <div className="treasury-form-grid">
            <label className="treasury-field">
              <span>{rc.rulePatternLabel}</span>
              <input
                type="text"
                required
                maxLength={MAX_RULE_PATTERN_LENGTH}
                placeholder={rc.rulePatternPlaceholder}
                value={matchPattern}
                disabled={busy}
                onChange={(event) => setMatchPattern(event.target.value)}
              />
            </label>

            <label className="treasury-field">
              <span>{rc.displayNameLabel}</span>
              <input
                type="text"
                maxLength={MAX_RULE_DISPLAY_NAME_LENGTH}
                placeholder={rc.displayNamePlaceholder}
                value={displayName}
                disabled={busy}
                onChange={(event) => setDisplayName(event.target.value)}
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
              <span>{rc.ruleDirectionLabel}</span>
              <select
                value={direction}
                disabled={busy}
                onChange={(event) => handleDirectionChange(event.target.value as RuleDirectionChoice)}
              >
                <option value="outflow">{rc.ruleDirections.outflow}</option>
                <option value="inflow">{rc.ruleDirections.inflow}</option>
                <option value="any">{rc.ruleDirections.any}</option>
              </select>
            </label>

            <label className="treasury-field">
              <span>{tr.categoryLabel}</span>
              <select
                required
                value={targetCategoryId}
                disabled={busy}
                onChange={(event) => setTargetCategoryId(event.target.value)}
              >
                {compatibleAccounts.map((acct) => (
                  <option key={acct.id} value={acct.id}>
                    {systemAccountLabel(acct.name, tr)}
                  </option>
                ))}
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

          <label className="check-line">
            <input
              type="checkbox"
              checked={active}
              disabled={busy}
              onChange={(event) => setActive(event.target.checked)}
            />
            <span>{rc.activeRuleLabel}</span>
          </label>

          <div className="treasury-modal-actions">
            <button
              type="button"
              className="secondary compact"
              disabled={busy}
              onClick={() => {
                setEditorOpen(false);
                setEditingId(null);
                setError(null);
              }}
            >
              {t.common.cancel}
            </button>
            <button type="submit" className="compact" disabled={busy}>
              {busy ? t.common.saving : rc.saveRuleAction}
            </button>
          </div>
        </form>
      )}

      {error && <p className="error" role="alert">{error}</p>}

      {orderedRules.length === 0 ? (
        <p className="muted treasury-rules-empty">{rc.emptyRules}</p>
      ) : (
        <div className="treasury-rules-list">
          {orderedRules.map((rule) => (
            <div key={rule.id} className={`treasury-rule-row${!rule.active ? " is-paused" : ""}`}>
              <div className="treasury-rule-row-main">
                <div className="treasury-rule-row-head">
                  <code>{rule.match_pattern}</code>
                  <span className="treasury-pill">{rc.ruleMatchKinds[rule.match_kind]}</span>
                  <span className="treasury-pill">
                    {rule.direction ? rc.ruleDirections[rule.direction] : rc.ruleDirections.any}
                  </span>
                  <span className="treasury-pill">{fmt(rc.priorityShort, { priority: rule.priority })}</span>
                </div>
                <small className="muted">
                  {systemAccountLabel(rule.target_category_account_name, tr)}
                  {rule.display_name ? ` · ${rule.display_name}` : ""}
                </small>
              </div>
              <div className="treasury-rule-row-actions">
                <button
                  type="button"
                  className="secondary compact"
                  disabled={busy}
                  aria-pressed={rule.active}
                  onClick={() => { void handleToggleActive(rule); }}
                >
                  {rule.active ? rc.activeRuleLabel : rc.pausedRuleLabel}
                </button>
                <button
                  type="button"
                  className="icon-button outline"
                  aria-label={rc.editRuleAction}
                  title={rc.editRuleAction}
                  disabled={busy}
                  onClick={() => openEditRule(rule)}
                >
                  <Pencil size={14} aria-hidden />
                </button>
                <button
                  type="button"
                  className="icon-button outline danger-text"
                  aria-label={rc.deleteRuleAction}
                  title={rc.deleteRuleAction}
                  disabled={busy}
                  onClick={() => { void handleDelete(rule.id); }}
                >
                  <Trash2 size={14} aria-hidden />
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <div className="treasury-modal-actions">
        <button type="button" className="secondary" disabled={busy} onClick={onClose}>
          {t.common.close}
        </button>
      </div>
    </dialog>
  );
}
