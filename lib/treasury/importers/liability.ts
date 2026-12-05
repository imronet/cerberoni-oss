import type { ParsedStatementRow } from "./types.ts";

// Treasury uses debit-positive postings. A liability's debt balance is negative.
// Charges credit the liability (negative), and payments or credits debit it (positive).
export function liabilityDelta(amountMinor: number, direction: "charge" | "credit"): number {
  return direction === "charge" ? -Math.abs(amountMinor) : Math.abs(amountMinor);
}

export function liabilityBalance(printedDebt: number | null): number | null {
  return printedDebt === null ? null : -printedDebt || 0;
}

export function interestCharge(
  bookingDate: string,
  description: string,
  amountMinor: number,
): ParsedStatementRow {
  return {
    bookingDate,
    description,
    amountMinor: liabilityDelta(amountMinor, "charge"),
    suggestedKind: "fee_or_tax",
    suggestedCategorySlug: "finance_charges",
  };
}

export function addStatementDays(iso: string, days: number): string {
  const [year, month, day] = iso.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + days)).toISOString().slice(0, 10);
}

export function previousStatementMonth(iso: string): string {
  const [year, month, day] = iso.split("-").map(Number);
  const prior = new Date(Date.UTC(year, month - 1, 0));
  prior.setUTCDate(Math.min(day, prior.getUTCDate()));
  return prior.toISOString().slice(0, 10);
}
