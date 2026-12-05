// Pure TypeScript domain types and deterministic Bogotá period helpers for The Treasury -> The Memory.
// Zero runtime relative imports so Node 24 --experimental-strip-types tests can import directly.

import type { TreasuryCurrency } from "./ledger.ts";

export type CommitmentKind = "fixed" | "estimated";
export type OccurrenceStatus = "pending" | "paid" | "skipped";
export type ShareMode = "fixed_minor" | "bps";
export type SharedShareStatus = "pending" | "pending_fx" | "paid" | "prepaid" | "overdue" | "waived";
export type IouDirection = "i_owe" | "owed_to_me";
export type IouStatus = "open" | "partial" | "settled" | "forgiven";
export type InstallmentStatus = "active" | "paid_off" | "cancelled";

export interface MemorySummaryCurrency {
  currency: TreasuryCurrency;
  liquid_cash_minor: number;
  reserved_sinking_funds_minor: number;
  pending_commitments_minor: number;
  pending_installments_minor: number;
  i_owe_open_minor: number;
  owed_to_me_open_minor: number;
  pending_shared_receivables_minor: number;
  unallocated_liquid_cash_minor: number;
}

export interface MemorySharedParticipant {
  id: string;
  participant_name: string;
  share_mode: ShareMode;
  share_value: number;
  active: boolean;
}

export interface MemorySharedParticipantShare {
  id: string;
  participant_id: string;
  participant_name: string;
  share_mode: ShareMode;
  share_value: number;
  status: SharedShareStatus;
  source_currency: TreasuryCurrency;
  source_amount_minor: number | null;
  expected_cop_minor: number | null;
  settled_cop_minor: number | null;
  settled_journal_entry_id: string | null;
  settled_at: string | null;
}

export interface MemoryCommitmentOccurrence {
  id: string;
  period_month: string;
  due_date: string;
  expected_amount_minor: number;
  actual_amount_minor: number | null;
  currency: TreasuryCurrency;
  status: OccurrenceStatus;
  journal_entry_id: string | null;
  shares: MemorySharedParticipantShare[];
}

export interface MemoryCommitment {
  id: string;
  name: string;
  kind: CommitmentKind;
  expected_amount_minor: number;
  currency: TreasuryCurrency;
  due_day: number;
  default_account_id: string | null;
  default_account_name: string | null;
  category_account_id: string | null;
  category_account_name: string | null;
  category_slug: string | null;
  is_shared: boolean;
  fx_tolerance_bps: number;
  match_keywords: string | null;
  active: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
  participants: MemorySharedParticipant[];
  occurrence: MemoryCommitmentOccurrence | null;
}

export interface MemoryInformalObligation {
  id: string;
  direction: IouDirection;
  counterparty: string;
  description: string;
  currency: TreasuryCurrency;
  principal_minor: number;
  remaining_minor: number;
  due_date: string | null;
  status: IouStatus;
  opening_journal_entry_id: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryInstallmentPlan {
  id: string;
  account_id: string;
  account_name: string;
  institution: string;
  merchant: string;
  currency: TreasuryCurrency;
  total_amount_minor: number;
  installment_count: number;
  paid_installments: number;
  monthly_amount_minor: number;
  start_month: string;
  status: InstallmentStatus;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemorySinkingFund {
  id: string;
  name: string;
  currency: TreasuryCurrency;
  target_minor: number;
  allocated_minor: number;
  target_date: string | null;
  priority: number;
  archived: boolean;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemoryOverviewPayload {
  period_month: string;
  summary: MemorySummaryCurrency;
  summary_by_currency: MemorySummaryCurrency[];
  commitments: MemoryCommitment[];
  informal_obligations: MemoryInformalObligation[];
  installment_plans: MemoryInstallmentPlan[];
  sinking_funds: MemorySinkingFund[];
}

export const EMPTY_COP_SUMMARY: MemorySummaryCurrency = {
  currency: "COP",
  liquid_cash_minor: 0,
  reserved_sinking_funds_minor: 0,
  pending_commitments_minor: 0,
  pending_installments_minor: 0,
  i_owe_open_minor: 0,
  owed_to_me_open_minor: 0,
  pending_shared_receivables_minor: 0,
  unallocated_liquid_cash_minor: 0,
};

export function currentBogotaPeriodMonth(now: Date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(now);
  const year = parts.find((p) => p.type === "year")?.value ?? "2026";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  return `${year}-${month}-01`;
}

export function shiftPeriodMonth(periodMonth: string, deltaMonths: number): string {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(periodMonth);
  if (!match) return currentBogotaPeriodMonth();
  const baseYear = Number(match[1]);
  const baseMonthIndex = Number(match[2]) - 1;
  const totalMonths = baseYear * 12 + baseMonthIndex + deltaMonths;
  const year = Math.floor(totalMonths / 12);
  const month = ((totalMonths % 12) + 12) % 12 + 1;
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-01`;
}

export function formatPeriodMonthLabel(periodMonth: string, locale: string): string {
  const match = /^(\d{4})-(\d{2})-\d{2}$/.exec(periodMonth);
  if (!match) return periodMonth;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 15));
  const raw = new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(date);
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}
