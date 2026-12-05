// Pure BigInt deterministic what-if simulators for The Treasury -> The Memory (reusable in Slice 5).
// Strictly integer minor units, zero floating-point arithmetic, zero LLM calls.
// Zero runtime relative imports so Node 24 --experimental-strip-types tests can import directly.

import type { TreasuryCurrency } from "./ledger.ts";

export interface PurchaseSimulationInput {
  priceMinor: bigint;
  unallocatedLiquidCashMinor: bigint;
  sinkingFundAvailableMinor?: bigint;
  monthlyFreeSurplusMinor: bigint;
  installmentMonths: number;
  monthlyRateBps: number; // e.g., 0 for cuota sin interes, 210 for 2.10% M.V.
  monthlySavingContributionMinor: bigint;
}

export interface PurchaseCashOption {
  sinkingFundUsedMinor: bigint;
  freeCashUsedMinor: bigint;
  remainingFreeLiquidityMinor: bigint;
  affordableNow: boolean;
}

export interface PurchaseInstallmentsOption {
  months: number;
  monthlyRateBps: number;
  monthlyPaymentMinor: bigint;
  totalPaidMinor: bigint;
  totalInterestMinor: bigint;
  projectedMonthlyCashFlowMinor: bigint;
  sustainableMonthly: boolean;
}

export interface PurchaseSinkingOption {
  targetRemainingMinor: bigint;
  monthlyContributionMinor: bigint;
  monthsToTarget: number | null; // null if contribution <= 0 and targetRemaining > 0
}

export interface PurchaseSimulationResult {
  priceMinor: bigint;
  cashNow: PurchaseCashOption;
  installments: PurchaseInstallmentsOption;
  sinkingPlan: PurchaseSinkingOption;
}

const RATE_SCALE = 100_000_000n; // 10^8 fixed-point scale for exact BigInt compound factor

function assertNonNegativeBigInt(value: bigint, name: string): void {
  if (typeof value !== "bigint" || value < 0n) {
    throw new Error(`${name} must be a non-negative BigInt.`);
  }
}

function assertPositiveBigInt(value: bigint, name: string): void {
  if (typeof value !== "bigint" || value <= 0n) {
    throw new Error(`${name} must be a positive BigInt.`);
  }
}

function ceilDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error("Denominator must be positive.");
  if (numerator <= 0n) return 0n;
  return (numerator + denominator - 1n) / denominator;
}

function roundHalfUpDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator <= 0n) throw new Error("Denominator must be positive.");
  return (numerator + denominator / 2n) / denominator;
}

/**
 * Pure BigInt fixed-point compound power:
 * Returns ((1 + rateBps / 10000)^months) * RATE_SCALE using integer exponentiation.
 */
function compoundFactorScaled(rateBps: bigint, months: number): bigint {
  let factor = RATE_SCALE;
  const stepNum = 10000n + rateBps;
  for (let i = 0; i < months; i++) {
    factor = roundHalfUpDiv(factor * stepNum, 10000n);
  }
  return factor;
}

/**
 * Pure BigInt annuity payment formula:
 * For r = rateBps / 10000:
 *   payment = P * r * (1+r)^n / ((1+r)^n - 1)
 * For r = 0:
 *   payment = ceil(P / n)
 */
export function computeInstallmentScheduleBigInt(
  principalMinor: bigint,
  months: number,
  monthlyRateBps: number,
): { monthlyPaymentMinor: bigint; totalPaidMinor: bigint; totalInterestMinor: bigint } {
  assertPositiveBigInt(principalMinor, "principalMinor");
  if (!Number.isInteger(months) || months < 1 || months > 120) {
    throw new Error("months must be an integer between 1 and 120.");
  }
  if (!Number.isInteger(monthlyRateBps) || monthlyRateBps < 0 || monthlyRateBps > 10000) {
    throw new Error("monthlyRateBps must be an integer between 0 and 10000.");
  }

  const n = BigInt(months);
  if (monthlyRateBps === 0) {
    const monthly = ceilDiv(principalMinor, n);
    // Exact zero-interest schedule: total paid equals principal (last installment absorbs minor rounding).
    return {
      monthlyPaymentMinor: monthly,
      totalPaidMinor: principalMinor,
      totalInterestMinor: 0n,
    };
  }

  const rBps = BigInt(monthlyRateBps);
  const factor = compoundFactorScaled(rBps, months);
  const numerator = principalMinor * rBps * factor;
  const denominator = 10000n * (factor - RATE_SCALE);
  const monthlyPaymentMinor = ceilDiv(numerator, denominator);
  const totalPaidMinor = monthlyPaymentMinor * n;
  const totalInterestMinor = totalPaidMinor > principalMinor ? totalPaidMinor - principalMinor : 0n;

  return {
    monthlyPaymentMinor,
    totalPaidMinor,
    totalInterestMinor,
  };
}

export function simulatePurchase(input: PurchaseSimulationInput): PurchaseSimulationResult {
  assertPositiveBigInt(input.priceMinor, "priceMinor");
  const sinkingAvail = input.sinkingFundAvailableMinor ?? 0n;
  assertNonNegativeBigInt(sinkingAvail, "sinkingFundAvailableMinor");
  assertNonNegativeBigInt(input.monthlySavingContributionMinor, "monthlySavingContributionMinor");

  // (a) Cash now option
  const sinkingFundUsedMinor = sinkingAvail >= input.priceMinor ? input.priceMinor : sinkingAvail;
  const freeCashUsedMinor = input.priceMinor - sinkingFundUsedMinor;
  const remainingFreeLiquidityMinor = input.unallocatedLiquidCashMinor - freeCashUsedMinor;
  const affordableNow = remainingFreeLiquidityMinor >= 0n;

  // (b) Credit-card installments option
  const schedule = computeInstallmentScheduleBigInt(
    input.priceMinor,
    input.installmentMonths,
    input.monthlyRateBps,
  );
  const projectedMonthlyCashFlowMinor = input.monthlyFreeSurplusMinor - schedule.monthlyPaymentMinor;

  // (c) Sinking-fund saving plan
  const targetRemainingMinor = input.priceMinor > sinkingAvail ? input.priceMinor - sinkingAvail : 0n;
  const monthsToTarget =
    targetRemainingMinor === 0n
      ? 0
      : input.monthlySavingContributionMinor > 0n
        ? Number(ceilDiv(targetRemainingMinor, input.monthlySavingContributionMinor))
        : null;

  return {
    priceMinor: input.priceMinor,
    cashNow: {
      sinkingFundUsedMinor,
      freeCashUsedMinor,
      remainingFreeLiquidityMinor,
      affordableNow,
    },
    installments: {
      months: input.installmentMonths,
      monthlyRateBps: input.monthlyRateBps,
      monthlyPaymentMinor: schedule.monthlyPaymentMinor,
      totalPaidMinor: schedule.totalPaidMinor,
      totalInterestMinor: schedule.totalInterestMinor,
      projectedMonthlyCashFlowMinor,
      sustainableMonthly: projectedMonthlyCashFlowMinor >= 0n,
    },
    sinkingPlan: {
      targetRemainingMinor,
      monthlyContributionMinor: input.monthlySavingContributionMinor,
      monthsToTarget,
    },
  };
}

export type TravelItemCategory = "flights" | "lodging" | "food" | "activities" | "other";
export type TravelFeasibilityStatus = "viable" | "tight" | "over_budget";

export interface TravelLineItem {
  category: TravelItemCategory;
  label?: string;
  amountMinor: bigint;
  currency: TreasuryCurrency;
}

export interface TravelSimulationInput {
  items: readonly TravelLineItem[];
  fxRatesToCopPerUnit: {
    USD?: bigint; // integer COP per 1 USD (e.g. 4200n)
    EUR?: bigint; // integer COP per 1 EUR (e.g. 4600n)
  };
  contingencyBps: number; // e.g. 1000 for 10% buffer
  dedicatedSinkingFundMinor: bigint;
  monthsUntilDeparture: number; // >= 1
  monthlyFreeSurplusMinor: bigint;
}

export interface TravelSimulationResult {
  subtotalCopMinor: bigint;
  contingencyCopMinor: bigint;
  totalCopMinor: bigint;
  byCategoryCopMinor: Record<TravelItemCategory, bigint>;
  sinkingFundOffsetCopMinor: bigint;
  remainingToSaveCopMinor: bigint;
  requiredMonthlySavingCopMinor: bigint;
  monthlySurplusAfterSavingCopMinor: bigint;
  surplusUtilizationBps: number; // integer basis points of monthly surplus required (0..10000+)
  feasibility: TravelFeasibilityStatus;
}

export function convertToCopMinorBigInt(
  amountMinor: bigint,
  currency: TreasuryCurrency,
  fxRatesToCopPerUnit: { USD?: bigint; EUR?: bigint },
): bigint {
  assertNonNegativeBigInt(amountMinor, "amountMinor");
  if (currency === "COP") return amountMinor;
  const rate = fxRatesToCopPerUnit[currency];
  if (typeof rate !== "bigint" || rate <= 0n) {
    throw new Error(`Missing positive integer FX rate to COP for ${currency}.`);
  }
  // Both COP and USD/EUR have 100 minor units per major unit, so minor * integerCopPerUnit = COP minor!
  return amountMinor * rate;
}

export function simulateTravel(input: TravelSimulationInput): TravelSimulationResult {
  if (!Number.isInteger(input.contingencyBps) || input.contingencyBps < 0 || input.contingencyBps > 5000) {
    throw new Error("contingencyBps must be an integer between 0 and 5000.");
  }
  if (!Number.isInteger(input.monthsUntilDeparture) || input.monthsUntilDeparture < 1 || input.monthsUntilDeparture > 120) {
    throw new Error("monthsUntilDeparture must be an integer between 1 and 120.");
  }
  assertNonNegativeBigInt(input.dedicatedSinkingFundMinor, "dedicatedSinkingFundMinor");

  const byCategoryCopMinor: Record<TravelItemCategory, bigint> = {
    flights: 0n,
    lodging: 0n,
    food: 0n,
    activities: 0n,
    other: 0n,
  };

  let subtotalCopMinor = 0n;
  for (const item of input.items) {
    const copMinor = convertToCopMinorBigInt(item.amountMinor, item.currency, input.fxRatesToCopPerUnit);
    byCategoryCopMinor[item.category] += copMinor;
    subtotalCopMinor += copMinor;
  }

  const contingencyCopMinor = roundHalfUpDiv(subtotalCopMinor * BigInt(input.contingencyBps), 10000n);
  const totalCopMinor = subtotalCopMinor + contingencyCopMinor;

  const sinkingFundOffsetCopMinor =
    input.dedicatedSinkingFundMinor >= totalCopMinor ? totalCopMinor : input.dedicatedSinkingFundMinor;
  const remainingToSaveCopMinor = totalCopMinor - sinkingFundOffsetCopMinor;
  const requiredMonthlySavingCopMinor = ceilDiv(remainingToSaveCopMinor, BigInt(input.monthsUntilDeparture));
  const monthlySurplusAfterSavingCopMinor = input.monthlyFreeSurplusMinor - requiredMonthlySavingCopMinor;

  let surplusUtilizationBps: number;
  let feasibility: TravelFeasibilityStatus;

  if (remainingToSaveCopMinor === 0n) {
    surplusUtilizationBps = 0;
    feasibility = "viable";
  } else if (input.monthlyFreeSurplusMinor <= 0n || requiredMonthlySavingCopMinor > input.monthlyFreeSurplusMinor) {
    surplusUtilizationBps =
      input.monthlyFreeSurplusMinor > 0n
        ? Number(ceilDiv(requiredMonthlySavingCopMinor * 10000n, input.monthlyFreeSurplusMinor))
        : 10001;
    feasibility = "over_budget";
  } else {
    surplusUtilizationBps = Number(ceilDiv(requiredMonthlySavingCopMinor * 10000n, input.monthlyFreeSurplusMinor));
    // Viable when required monthly saving uses <= 70% (7000 bps) of free monthly surplus; tight when 70.01%..100%.
    feasibility = surplusUtilizationBps <= 7000 ? "viable" : "tight";
  }

  return {
    subtotalCopMinor,
    contingencyCopMinor,
    totalCopMinor,
    byCategoryCopMinor,
    sinkingFundOffsetCopMinor,
    remainingToSaveCopMinor,
    requiredMonthlySavingCopMinor,
    monthlySurplusAfterSavingCopMinor,
    surplusUtilizationBps,
    feasibility,
  };
}
