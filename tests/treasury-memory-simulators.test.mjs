import assert from "node:assert/strict";
import test from "node:test";
import {
  isWithinToleranceBps,
  matchAlertToPendingOccurrence,
  MEMORY_MATCH_DATE_WINDOW_DAYS,
} from "../lib/treasury/memory-matching.ts";
import {
  computeInstallmentScheduleBigInt,
  simulatePurchase,
  simulateTravel,
} from "../lib/treasury/simulators.ts";

const baseCandidates = [
  {
    commitment_id: "c-netflix",
    commitment_name: "Netflix Familiar",
    kind: "fixed",
    occurrence_id: "o-netflix",
    due_date: "2026-12-15",
    expected_amount_minor: 4_500_000,
    currency: "COP",
    status: "pending",
    fx_tolerance_bps: 500,
    match_keywords: "DLO*NETFLIX, NETFLIX.COM",
  },
  {
    commitment_id: "c-spotify-usd",
    commitment_name: "Spotify Family",
    kind: "fixed",
    occurrence_id: "o-spotify",
    due_date: "2026-12-10",
    expected_amount_minor: 1699, // $16.99 USD
    currency: "USD",
    status: "pending",
    fx_tolerance_bps: 500, // 5%
    match_keywords: "SPOTIFY",
  },
  {
    commitment_id: "c-paid",
    commitment_name: "Arriendo",
    kind: "fixed",
    occurrence_id: "o-paid",
    due_date: "2026-12-05",
    expected_amount_minor: 300_000_000,
    currency: "COP",
    status: "paid",
    fx_tolerance_bps: 200,
    match_keywords: "ARRIENDO",
  },
];

test("Smart Matching enforces exact +/-10 day date window boundary and ignores paid or credit alerts", () => {
  assert.equal(MEMORY_MATCH_DATE_WINDOW_DAYS, 10);

  // Exact +10 days inclusive -> MATCH
  const matchPlus10 = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "COMPRA POS DLO*NETFLIX BOGOTA",
      amount_minor: 4_500_000,
      currency: "COP",
      booking_date: "2026-12-25",
      direction: "debit",
    },
    baseCandidates,
  );
  assert.ok(matchPlus10);
  assert.equal(matchPlus10.occurrence_id, "o-netflix");
  assert.equal(matchPlus10.date_delta_days, 10);

  // Exact -10 days inclusive -> MATCH
  const matchMinus10 = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "NETFLIX.COM",
      amount_minor: 4_500_000,
      currency: "COP",
      booking_date: "2026-12-05",
      direction: "debit",
    },
    baseCandidates,
  );
  assert.ok(matchMinus10);
  assert.equal(matchMinus10.date_delta_days, 10);

  // +11 days -> NO MATCH
  const missPlus11 = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "DLO*NETFLIX",
      amount_minor: 4_500_000,
      currency: "COP",
      booking_date: "2026-12-26",
      direction: "debit",
    },
    baseCandidates,
  );
  assert.equal(missPlus11, null);

  // Credit direction -> NO MATCH
  const missCredit = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "DLO*NETFLIX REEMBOLSO",
      amount_minor: 4_500_000,
      currency: "COP",
      booking_date: "2026-12-15",
      direction: "credit",
    },
    baseCandidates,
  );
  assert.equal(missCredit, null);

  // Already paid occurrence -> NO MATCH
  const missPaid = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "ARRIENDO",
      amount_minor: 300_000_000,
      currency: "COP",
      booking_date: "2026-12-05",
      direction: "debit",
    },
    baseCandidates,
  );
  assert.equal(missPaid, null);
});

test("Smart Matching enforces exact BigInt fx_tolerance_bps boundaries and fuzzy/prefix merchant matching", () => {
  // 500 bps of 10000 = exact +/-500
  assert.equal(isWithinToleranceBps(10500, 10000, 500), true);
  assert.equal(isWithinToleranceBps(9500, 10000, 500), true);
  assert.equal(isWithinToleranceBps(10501, 10000, 500), false);
  assert.equal(isWithinToleranceBps(9499, 10000, 500), false);

  // USD Spotify expected 1699 with 500 bps (5% = 84.95 -> max 1783)
  const insideFx = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "SPOTIF*USA",
      amount_minor: 1783,
      currency: "USD",
      booking_date: "2026-12-11",
      direction: "debit",
    },
    baseCandidates,
  );
  assert.ok(insideFx);
  assert.equal(insideFx.occurrence_id, "o-spotify");
  assert.equal(insideFx.amount_matched, true);

  const outsideFx = matchAlertToPendingOccurrence(
    {
      merchant_or_desc: "SPOTIFY USA",
      amount_minor: 1784,
      currency: "USD",
      booking_date: "2026-12-11",
      direction: "debit",
    },
    baseCandidates,
  );
  assert.equal(outsideFx, null);
});

test("simulatePurchase computes exact BigInt schedules for 0% vs interest-bearing installments and cash/envelope tradeoffs", () => {
  // 0% cuota sin interes: 1,200,000 COP (120,000,000 minor) in 6 months -> 200,000 COP/mo, 0 interest.
  const zeroInterest = simulatePurchase({
    priceMinor: 120_000_000n,
    unallocatedLiquidCashMinor: 100_000_000n,
    sinkingFundAvailableMinor: 30_000_000n,
    monthlyFreeSurplusMinor: 50_000_000n,
    installmentMonths: 6,
    monthlyRateBps: 0,
    monthlySavingContributionMinor: 30_000_000n,
  });

  // Cash option draws 30M from envelope + 90M from free cash -> 10M remaining (affordable!)
  assert.equal(zeroInterest.cashNow.sinkingFundUsedMinor, 30_000_000n);
  assert.equal(zeroInterest.cashNow.freeCashUsedMinor, 90_000_000n);
  assert.equal(zeroInterest.cashNow.remainingFreeLiquidityMinor, 10_000_000n);
  assert.equal(zeroInterest.cashNow.affordableNow, true);

  // 0% installments
  assert.equal(zeroInterest.installments.monthlyPaymentMinor, 20_000_000n);
  assert.equal(zeroInterest.installments.totalInterestMinor, 0n);
  assert.equal(zeroInterest.installments.totalPaidMinor, 120_000_000n);
  assert.equal(zeroInterest.installments.projectedMonthlyCashFlowMinor, 30_000_000n);
  assert.equal(zeroInterest.installments.sustainableMonthly, true);

  // Sinking plan: 90M remaining / 30M per month = 3 months
  assert.equal(zeroInterest.sinkingPlan.targetRemainingMinor, 90_000_000n);
  assert.equal(zeroInterest.sinkingPlan.monthsToTarget, 3);

  // Interest-bearing installments: 2.00% M.V. (200 bps) for 12 months
  const withInterest = computeInstallmentScheduleBigInt(120_000_000n, 12, 200);
  // Standard annuity P*r/(1-(1+r)^-n) for 1,200,000 @ 2%/mo for 12m = ~113,471.52 COP -> 11,347,152 minor
  assert.ok(withInterest.monthlyPaymentMinor >= 11_347_100n && withInterest.monthlyPaymentMinor <= 11_347_200n);
  assert.ok(withInterest.totalInterestMinor > 16_000_000n);
  assert.equal(withInterest.totalPaidMinor, withInterest.monthlyPaymentMinor * 12n);

  // Unaffordable cash now + zero monthly saving edge case
  const unaffordable = simulatePurchase({
    priceMinor: 500_000_000n,
    unallocatedLiquidCashMinor: 100_000_000n,
    sinkingFundAvailableMinor: 0n,
    monthlyFreeSurplusMinor: 20_000_000n,
    installmentMonths: 12,
    monthlyRateBps: 250,
    monthlySavingContributionMinor: 0n,
  });
  assert.equal(unaffordable.cashNow.affordableNow, false);
  assert.equal(unaffordable.cashNow.remainingFreeLiquidityMinor, -400_000_000n);
  assert.equal(unaffordable.installments.sustainableMonthly, false);
  assert.equal(unaffordable.sinkingPlan.monthsToTarget, null);
});

test("simulateTravel classifies viable, tight, and over_budget across multi-currency BigInt items and contingency buffers", () => {
  // Flights 1,000,000 COP + Lodging $500 USD @ 4000 COP/USD (2,000,000 COP) = 3,000,000 COP subtotal
  // + 10% (1000 bps) contingency = 3,300,000 COP total
  // - 300,000 COP envelope = 3,000,000 COP remaining over 6 months -> 500,000 COP/mo
  const baseInput = {
    items: [
      { category: "flights", amountMinor: 100_000_000n, currency: "COP" },
      { category: "lodging", amountMinor: 50_000n, currency: "USD" },
    ],
    fxRatesToCopPerUnit: { USD: 4000n },
    contingencyBps: 1000,
    dedicatedSinkingFundMinor: 30_000_000n,
    monthsUntilDeparture: 6,
  };

  // Monthly surplus 1,000,000 COP -> 50% (5000 bps <= 7000 bps) -> viable
  const viable = simulateTravel({ ...baseInput, monthlyFreeSurplusMinor: 100_000_000n });
  assert.equal(viable.subtotalCopMinor, 300_000_000n);
  assert.equal(viable.contingencyCopMinor, 30_000_000n);
  assert.equal(viable.totalCopMinor, 330_000_000n);
  assert.equal(viable.remainingToSaveCopMinor, 300_000_000n);
  assert.equal(viable.requiredMonthlySavingCopMinor, 50_000_000n);
  assert.equal(viable.surplusUtilizationBps, 5000);
  assert.equal(viable.feasibility, "viable");

  // Monthly surplus 600,000 COP -> 83.34% (8334 bps in 7001..10000) -> tight
  const tight = simulateTravel({ ...baseInput, monthlyFreeSurplusMinor: 60_000_000n });
  assert.equal(tight.feasibility, "tight");
  assert.equal(tight.monthlySurplusAfterSavingCopMinor, 10_000_000n);

  // Monthly surplus 499,999.99 COP -> > 100% -> over_budget
  const overBudget = simulateTravel({ ...baseInput, monthlyFreeSurplusMinor: 49_999_999n });
  assert.equal(overBudget.feasibility, "over_budget");
  assert.equal(overBudget.monthlySurplusAfterSavingCopMinor, -1n);
});
