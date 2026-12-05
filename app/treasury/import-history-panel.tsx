"use client";

import { ChevronDown, History, RotateCcw, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { fmt } from "@/lib/i18n";
import { formatMinorCurrencyParts } from "@/lib/treasury/ledger";
import type { StatementImportBatchSummary } from "@/lib/treasury/importers/types";
import { useI18n } from "../i18n-provider";

function RevertBatchDialog({
  batch,
  busy,
  onConfirm,
  onClose,
}: {
  batch: StatementImportBatchSummary;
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
      aria-labelledby="treasury-revert-batch-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <header className="treasury-modal-header">
        <h2 id="treasury-revert-batch-title">{tr.revertBatchModalTitle}</h2>
        <button type="button" className="icon-button outline" aria-label={t.common.close} disabled={busy} onClick={onClose}>
          <X size={16} aria-hidden />
        </button>
      </header>

      <p className="muted">{tr.revertBatchModalDesc}</p>
      <p><strong>{batch.filename}</strong> · {batch.account_name} ({batch.tx_count})</p>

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
            {busy ? t.common.saving : tr.confirmRevertBatchAction}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export default function ImportHistoryPanel({
  batches,
  privacyMode,
  busy,
  onRevertBatch,
}: {
  batches: readonly StatementImportBatchSummary[];
  privacyMode: boolean;
  busy: boolean;
  onRevertBatch: (batchId: string, reason: string) => Promise<string | null>;
}) {
  const { t } = useI18n();
  const tr = t.treasury;
  const [expanded, setExpanded] = useState(false);
  const [reverting, setReverting] = useState<StatementImportBatchSummary | null>(null);

  if (!batches.length) return null;

  return (
    <section className="treasury-import-history" aria-label={tr.importHistoryTitle}>
      <button
        type="button"
        className="workspace-library-band-header is-collapsible"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="workspace-library-band-title">
          <ChevronDown
            size={14}
            className={`workspace-library-band-chevron${expanded ? "" : " is-collapsed"}`}
            aria-hidden
          />
          <History size={13} aria-hidden />
          <span>{tr.importHistoryTitle}</span>
          <span className="workspace-library-band-count">{batches.length}</span>
        </span>
      </button>

      {expanded && (
        <div className="treasury-import-history-list">
          {batches.map((batch) => {
            const closing = batch.closing_balance_minor != null
              ? formatMinorCurrencyParts(batch.closing_balance_minor, batch.currency, { hidden: privacyMode })
              : null;
            return (
              <div key={batch.id} className="treasury-import-batch-row">
                <div className="treasury-import-batch-main">
                  <strong>{batch.filename}</strong>
                  <small className="muted">
                    {batch.account_name} · {batch.source_format.toUpperCase()}
                    {batch.period_start && batch.period_end ? ` · ${batch.period_start} -> ${batch.period_end}` : ""}
                    {` · ${fmt(tr.importBatchTxCount, { count: batch.tx_count })}`}
                  </small>
                </div>

                <div className="treasury-import-batch-meta">
                  {closing && (
                    <span className="treasury-amount">
                      {closing.amount}
                      <small className="treasury-currency-tag">{closing.currency}</small>
                    </span>
                  )}
                  <span className={`treasury-pill${batch.status === "reverted" ? " is-reversed" : " is-reconciled"}`}>
                    {batch.status === "reverted" ? tr.importStatusReverted : tr.importStatusCommitted}
                  </span>
                  {batch.status === "committed" && (
                    <button
                      type="button"
                      className="secondary compact"
                      disabled={busy}
                      onClick={() => setReverting(batch)}
                    >
                      <RotateCcw size={13} aria-hidden />
                      {tr.revertBatchAction}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {reverting && (
        <RevertBatchDialog
          batch={reverting}
          busy={busy}
          onConfirm={async (reason) => {
            const err = await onRevertBatch(reverting.id, reason);
            if (!err) setReverting(null);
            return err;
          }}
          onClose={() => setReverting(null)}
        />
      )}
    </section>
  );
}
