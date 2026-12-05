"use client";

import { useMemo, useState } from "react";
import { fmt } from "@/lib/i18n";
import {
  formatMinorCurrency,
  maskMonetaryValue,
  toMinorUnits,
  type TreasuryCurrency,
} from "@/lib/treasury/ledger";
import type { MemorySinkingFund, MemorySummaryCurrency } from "@/lib/treasury/memory";
import {
  simulatePurchase,
  simulateTravel,
  type TravelItemCategory,
  type TravelLineItem,
} from "@/lib/treasury/simulators";
import { useI18n } from "../i18n-provider";

type SimulatorTab = "purchase" | "travel";

function parseNonNegBigIntMinor(raw: string): bigint | null {
  const cleaned = raw.trim();
  if (!cleaned) return 0n;
  try {
    const val = toMinorUnits(cleaned);
    if (val < 0) return null;
    return BigInt(val);
  } catch {
    return null;
  }
}

function parsePositiveIntRate(raw: string): bigint | null {
  const digits = raw.replace(/[^0-9]/g, "");
  if (!digits) return null;
  const val = BigInt(digits);
  return val > 0n ? val : null;
}

function parsePercentToBps(raw: string, maxBps: number): number | null {
  const normalized = raw.trim().replace(",", ".");
  if (!normalized) return 0;
  if (!/^\d+(?:\.\d{1,2})?$/.test(normalized)) return null;
  const [wholePart, fracPart = ""] = normalized.split(".");
  const bps = Number(wholePart) * 100 + Number(fracPart.padEnd(2, "0"));
  if (!Number.isSafeInteger(bps) || bps < 0 || bps > maxBps) return null;
  return bps;
}

function formatBigIntCop(minor: bigint, privacyMode: boolean, options?: { signed?: boolean }): string {
  const clamped = Number(minor);
  if (!Number.isSafeInteger(clamped)) {
    return privacyMode ? "$•••••• COP" : `${minor < 0n ? "-" : ""}$${(minor < 0n ? -minor : minor) / 100n} COP`;
  }
  return maskMonetaryValue(formatMinorCurrency(clamped, "COP", options), privacyMode);
}

export default function MemorySimulators({
  summary,
  sinkingFunds,
  privacyMode,
}: {
  summary: MemorySummaryCurrency;
  sinkingFunds: readonly MemorySinkingFund[];
  privacyMode: boolean;
}) {
  const { t } = useI18n();
  const ms = t.treasury.memory.simulators;
  const [tab, setTab] = useState<SimulatorTab>("purchase");

  const activeCopFunds = useMemo(
    () => sinkingFunds.filter((f) => !f.archived && f.currency === "COP"),
    [sinkingFunds],
  );

  // Purchase simulator state
  const [priceText, setPriceText] = useState("1.200.000");
  const [selectedFundId, setSelectedFundId] = useState("");
  const [monthlySurplusText, setMonthlySurplusText] = useState(() => {
    const suggested = Math.max(500000, Math.floor(Math.max(0, summary.unallocated_liquid_cash_minor) / 100));
    return String(Math.min(suggested, 5000000));
  });
  const [installmentMonths, setInstallmentMonths] = useState("6");
  const [monthlyRatePct, setMonthlyRatePct] = useState("0");
  const [monthlySavingText, setMonthlySavingText] = useState("300000");

  // Travel simulator state
  const [travelFundId, setTravelFundId] = useState("");
  const [flightsText, setFlightsText] = useState("1800000");
  const [flightsCur, setFlightsCur] = useState<TreasuryCurrency>("COP");
  const [lodgingText, setLodgingText] = useState("600");
  const [lodgingCur, setLodgingCur] = useState<TreasuryCurrency>("USD");
  const [foodText, setFoodText] = useState("400");
  const [foodCur, setFoodCur] = useState<TreasuryCurrency>("USD");
  const [activitiesText, setActivitiesText] = useState("250");
  const [activitiesCur, setActivitiesCur] = useState<TreasuryCurrency>("USD");
  const [otherText, setOtherText] = useState("300000");
  const [otherCur, setOtherCur] = useState<TreasuryCurrency>("COP");
  const [usdRateText, setUsdRateText] = useState("4200");
  const [eurRateText, setEurRateText] = useState("4600");
  const [contingencyPct, setContingencyPct] = useState("10");
  const [monthsUntilTrip, setMonthsUntilTrip] = useState("6");

  const selectedFund = activeCopFunds.find((f) => f.id === selectedFundId);
  const selectedTravelFund = activeCopFunds.find((f) => f.id === travelFundId);

  const purchaseResult = useMemo(() => {
    const priceMinor = parseNonNegBigIntMinor(priceText);
    const surplusMinor = parseNonNegBigIntMinor(monthlySurplusText);
    const savingMinor = parseNonNegBigIntMinor(monthlySavingText);
    const months = Number.parseInt(installmentMonths, 10);
    const rateBps = parsePercentToBps(monthlyRatePct, 10000);
    if (
      !priceMinor ||
      priceMinor <= 0n ||
      surplusMinor === null ||
      savingMinor === null ||
      !Number.isInteger(months) ||
      months < 1 ||
      months > 72 ||
      rateBps === null
    ) {
      return null;
    }
    try {
      return simulatePurchase({
        priceMinor,
        unallocatedLiquidCashMinor: BigInt(summary.unallocated_liquid_cash_minor),
        sinkingFundAvailableMinor: BigInt(selectedFund?.allocated_minor ?? 0),
        monthlyFreeSurplusMinor: surplusMinor,
        installmentMonths: months,
        monthlyRateBps: rateBps,
        monthlySavingContributionMinor: savingMinor,
      });
    } catch {
      return null;
    }
  }, [
    installmentMonths,
    monthlyRatePct,
    monthlySavingText,
    monthlySurplusText,
    priceText,
    selectedFund?.allocated_minor,
    summary.unallocated_liquid_cash_minor,
  ]);

  const travelResult = useMemo(() => {
    const surplusMinor = parseNonNegBigIntMinor(monthlySurplusText);
    const usdRate = parsePositiveIntRate(usdRateText);
    const eurRate = parsePositiveIntRate(eurRateText);
    const contingencyBps = parsePercentToBps(contingencyPct, 5000);
    const months = Number.parseInt(monthsUntilTrip, 10);

    const rows: [TravelItemCategory, string, TreasuryCurrency][] = [
      ["flights", flightsText, flightsCur],
      ["lodging", lodgingText, lodgingCur],
      ["food", foodText, foodCur],
      ["activities", activitiesText, activitiesCur],
      ["other", otherText, otherCur],
    ];

    if (
      surplusMinor === null ||
      contingencyBps === null ||
      !Number.isInteger(months) ||
      months < 1 ||
      months > 120
    ) {
      return null;
    }

    const items: TravelLineItem[] = [];
    for (const [category, raw, currency] of rows) {
      const minor = parseNonNegBigIntMinor(raw);
      if (minor === null) return null;
      if (currency === "USD" && !usdRate) return null;
      if (currency === "EUR" && !eurRate) return null;
      items.push({ category, amountMinor: minor, currency });
    }

    try {
      return simulateTravel({
        items,
        fxRatesToCopPerUnit: {
          ...(usdRate ? { USD: usdRate } : {}),
          ...(eurRate ? { EUR: eurRate } : {}),
        },
        contingencyBps,
        dedicatedSinkingFundMinor: BigInt(selectedTravelFund?.allocated_minor ?? 0),
        monthsUntilDeparture: months,
        monthlyFreeSurplusMinor: surplusMinor,
      });
    } catch {
      return null;
    }
  }, [
    activitiesCur,
    activitiesText,
    contingencyPct,
    eurRateText,
    flightsCur,
    flightsText,
    foodCur,
    foodText,
    lodgingCur,
    lodgingText,
    monthlySurplusText,
    monthsUntilTrip,
    otherCur,
    otherText,
    selectedTravelFund?.allocated_minor,
    usdRateText,
  ]);

  return (
    <section className="memory-simulators" aria-label={ms.title}>
      <div className="memory-section-head">
        <div>
          <h3>{ms.title}</h3>
          <p className="muted">{ms.subtitle}</p>
        </div>
        <div className="segments" role="group" aria-label={ms.title}>
          <button type="button" aria-pressed={tab === "purchase"} onClick={() => setTab("purchase")}>
            {ms.purchaseTab}
          </button>
          <button type="button" aria-pressed={tab === "travel"} onClick={() => setTab("travel")}>
            {ms.travelTab}
          </button>
        </div>
      </div>

      {tab === "purchase" ? (
        <div className="memory-sim-layout">
          <div className="memory-sim-form card">
            <div className="treasury-form-grid">
              <label className="treasury-field">
                <span>{ms.priceLabel}</span>
                <input
                  inputMode="decimal"
                  value={priceText}
                  onChange={(e) => setPriceText(e.target.value)}
                  maxLength={24}
                />
              </label>

              <label className="treasury-field">
                <span>{ms.envelopeLabel}</span>
                <select value={selectedFundId} onChange={(e) => setSelectedFundId(e.target.value)}>
                  <option value="">{ms.noEnvelopeOption}</option>
                  {activeCopFunds.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({formatBigIntCop(BigInt(f.allocated_minor), privacyMode)})
                    </option>
                  ))}
                </select>
              </label>

              <label className="treasury-field">
                <span>{ms.monthlySurplusLabel}</span>
                <input
                  inputMode="decimal"
                  value={monthlySurplusText}
                  onChange={(e) => setMonthlySurplusText(e.target.value)}
                  maxLength={24}
                />
              </label>

              <label className="treasury-field">
                <span>{ms.installmentMonthsLabel}</span>
                <input
                  type="number"
                  min={1}
                  max={72}
                  value={installmentMonths}
                  onChange={(e) => setInstallmentMonths(e.target.value)}
                />
              </label>

              <label className="treasury-field">
                <span>{ms.monthlyRateLabel}</span>
                <input
                  inputMode="decimal"
                  value={monthlyRatePct}
                  onChange={(e) => setMonthlyRatePct(e.target.value)}
                  maxLength={8}
                />
              </label>

              <label className="treasury-field">
                <span>{ms.monthlySavingLabel}</span>
                <input
                  inputMode="decimal"
                  value={monthlySavingText}
                  onChange={(e) => setMonthlySavingText(e.target.value)}
                  maxLength={24}
                />
              </label>
            </div>
          </div>

          {purchaseResult && (
            <div className="memory-sim-results">
              <article className="card memory-sim-card">
                <header className="memory-sim-card-head">
                  <h4>{ms.cashOptionTitle}</h4>
                  <span className={purchaseResult.cashNow.affordableNow ? "treasury-pill is-accent" : "treasury-pill is-danger"}>
                    {purchaseResult.cashNow.affordableNow ? ms.affordableBadge : ms.unaffordableBadge}
                  </span>
                </header>
                <dl className="memory-kv-list">
                  <div>
                    <dt>{ms.envelopeUsedLabel}</dt>
                    <dd className="treasury-amount">{formatBigIntCop(purchaseResult.cashNow.sinkingFundUsedMinor, privacyMode)}</dd>
                  </div>
                  <div>
                    <dt>{ms.freeCashUsedLabel}</dt>
                    <dd className="treasury-amount">{formatBigIntCop(purchaseResult.cashNow.freeCashUsedMinor, privacyMode)}</dd>
                  </div>
                  <div>
                    <dt>{ms.remainingLiquidityLabel}</dt>
                    <dd className={purchaseResult.cashNow.remainingFreeLiquidityMinor < 0n ? "treasury-amount is-debt" : "treasury-amount is-positive"}>
                      {formatBigIntCop(purchaseResult.cashNow.remainingFreeLiquidityMinor, privacyMode)}
                    </dd>
                  </div>
                </dl>
              </article>

              <article className="card memory-sim-card">
                <header className="memory-sim-card-head">
                  <h4>{ms.installmentsOptionTitle}</h4>
                  <span className={purchaseResult.installments.sustainableMonthly ? "treasury-pill is-accent" : "treasury-pill is-warning"}>
                    {purchaseResult.installments.sustainableMonthly ? ms.sustainableBadge : ms.unsustainableBadge}
                  </span>
                </header>
                <dl className="memory-kv-list">
                  <div>
                    <dt>{ms.monthlyPaymentLabel}</dt>
                    <dd className="treasury-amount">{formatBigIntCop(purchaseResult.installments.monthlyPaymentMinor, privacyMode)}</dd>
                  </div>
                  <div>
                    <dt>{ms.totalInterestLabel}</dt>
                    <dd className="treasury-amount">{formatBigIntCop(purchaseResult.installments.totalInterestMinor, privacyMode)}</dd>
                  </div>
                  <div>
                    <dt>{ms.totalPaidLabel}</dt>
                    <dd className="treasury-amount">{formatBigIntCop(purchaseResult.installments.totalPaidMinor, privacyMode)}</dd>
                  </div>
                  <div>
                    <dt>{ms.projectedCashFlowLabel}</dt>
                    <dd className={purchaseResult.installments.projectedMonthlyCashFlowMinor < 0n ? "treasury-amount is-debt" : "treasury-amount"}>
                      {formatBigIntCop(purchaseResult.installments.projectedMonthlyCashFlowMinor, privacyMode)}
                    </dd>
                  </div>
                </dl>
              </article>

              <article className="card memory-sim-card">
                <header className="memory-sim-card-head">
                  <h4>{ms.savingOptionTitle}</h4>
                  <span className="treasury-pill">
                    {purchaseResult.sinkingPlan.monthsToTarget === 0
                      ? ms.alreadyFunded
                      : purchaseResult.sinkingPlan.monthsToTarget === null
                        ? ms.cannotReachTarget
                        : fmt(ms.monthsUnit, { count: purchaseResult.sinkingPlan.monthsToTarget })}
                  </span>
                </header>
                <dl className="memory-kv-list">
                  <div>
                    <dt>{ms.travelRemainingLabel}</dt>
                    <dd className="treasury-amount">{formatBigIntCop(purchaseResult.sinkingPlan.targetRemainingMinor, privacyMode)}</dd>
                  </div>
                  <div>
                    <dt>{ms.monthsToTargetLabel}</dt>
                    <dd className="treasury-amount">
                      {purchaseResult.sinkingPlan.monthsToTarget === 0
                        ? ms.alreadyFunded
                        : purchaseResult.sinkingPlan.monthsToTarget === null
                          ? "—"
                          : fmt(ms.monthsUnit, { count: purchaseResult.sinkingPlan.monthsToTarget })}
                    </dd>
                  </div>
                </dl>
              </article>
            </div>
          )}
        </div>
      ) : (
        <div className="memory-sim-layout">
          <div className="memory-sim-form card">
            <div className="treasury-form-grid">
              {([
                [ms.travelFlightsLabel, flightsText, setFlightsText, flightsCur, setFlightsCur],
                [ms.travelLodgingLabel, lodgingText, setLodgingText, lodgingCur, setLodgingCur],
                [ms.travelFoodLabel, foodText, setFoodText, foodCur, setFoodCur],
                [ms.travelActivitiesLabel, activitiesText, setActivitiesText, activitiesCur, setActivitiesCur],
                [ms.travelOtherLabel, otherText, setOtherText, otherCur, setOtherCur],
              ] as const).map(([label, val, setVal, cur, setCur]) => (
                <div key={label} className="memory-travel-item-row">
                  <label className="treasury-field">
                    <span>{label}</span>
                    <input inputMode="decimal" value={val} onChange={(e) => setVal(e.target.value)} maxLength={24} />
                  </label>
                  <label className="treasury-field memory-currency-select">
                    <span>{ms.travelCurrencyLabel}</span>
                    <select value={cur} onChange={(e) => setCur(e.target.value as TreasuryCurrency)}>
                      <option value="COP">COP</option>
                      <option value="USD">USD</option>
                      <option value="EUR">EUR</option>
                    </select>
                  </label>
                </div>
              ))}

              <label className="treasury-field">
                <span>{ms.travelUsdRateLabel}</span>
                <input inputMode="numeric" value={usdRateText} onChange={(e) => setUsdRateText(e.target.value)} maxLength={12} />
              </label>

              <label className="treasury-field">
                <span>{ms.travelEurRateLabel}</span>
                <input inputMode="numeric" value={eurRateText} onChange={(e) => setEurRateText(e.target.value)} maxLength={12} />
              </label>

              <label className="treasury-field">
                <span>{ms.travelContingencyLabel}</span>
                <input inputMode="decimal" value={contingencyPct} onChange={(e) => setContingencyPct(e.target.value)} maxLength={6} />
              </label>

              <label className="treasury-field">
                <span>{ms.travelMonthsLabel}</span>
                <input type="number" min={1} max={120} value={monthsUntilTrip} onChange={(e) => setMonthsUntilTrip(e.target.value)} />
              </label>

              <label className="treasury-field">
                <span>{ms.envelopeLabel}</span>
                <select value={travelFundId} onChange={(e) => setTravelFundId(e.target.value)}>
                  <option value="">{ms.noEnvelopeOption}</option>
                  {activeCopFunds.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name} ({formatBigIntCop(BigInt(f.allocated_minor), privacyMode)})
                    </option>
                  ))}
                </select>
              </label>

              <label className="treasury-field">
                <span>{ms.monthlySurplusLabel}</span>
                <input
                  inputMode="decimal"
                  value={monthlySurplusText}
                  onChange={(e) => setMonthlySurplusText(e.target.value)}
                  maxLength={24}
                />
              </label>
            </div>
          </div>

          {travelResult && (
            <article className="card memory-sim-card">
              <header className="memory-sim-card-head">
                <h4>{ms.travelSummaryTitle}</h4>
                <span
                  className={
                    travelResult.feasibility === "viable"
                      ? "treasury-pill is-accent"
                      : travelResult.feasibility === "tight"
                        ? "treasury-pill is-warning"
                        : "treasury-pill is-danger"
                  }
                >
                  {ms.feasibility[travelResult.feasibility]}
                </span>
              </header>
              <dl className="memory-kv-list">
                <div>
                  <dt>{ms.travelSubtotalLabel}</dt>
                  <dd className="treasury-amount">{formatBigIntCop(travelResult.subtotalCopMinor, privacyMode)}</dd>
                </div>
                <div>
                  <dt>{fmt(ms.travelContingencyValueLabel, { pct: contingencyPct || "0" })}</dt>
                  <dd className="treasury-amount">{formatBigIntCop(travelResult.contingencyCopMinor, privacyMode)}</dd>
                </div>
                <div>
                  <dt>{ms.travelTotalLabel}</dt>
                  <dd className="treasury-amount"><strong>{formatBigIntCop(travelResult.totalCopMinor, privacyMode)}</strong></dd>
                </div>
                <div>
                  <dt>{ms.travelOffsetLabel}</dt>
                  <dd className="treasury-amount">{formatBigIntCop(travelResult.sinkingFundOffsetCopMinor, privacyMode)}</dd>
                </div>
                <div>
                  <dt>{ms.travelRemainingLabel}</dt>
                  <dd className="treasury-amount">{formatBigIntCop(travelResult.remainingToSaveCopMinor, privacyMode)}</dd>
                </div>
                <div>
                  <dt>{ms.travelRequiredMonthlyLabel}</dt>
                  <dd className="treasury-amount"><strong>{formatBigIntCop(travelResult.requiredMonthlySavingCopMinor, privacyMode)}</strong></dd>
                </div>
                <div>
                  <dt>{ms.travelSurplusAfterLabel}</dt>
                  <dd className={travelResult.monthlySurplusAfterSavingCopMinor < 0n ? "treasury-amount is-debt" : "treasury-amount is-positive"}>
                    {formatBigIntCop(travelResult.monthlySurplusAfterSavingCopMinor, privacyMode)}
                  </dd>
                </div>
              </dl>
            </article>
          )}
        </div>
      )}
    </section>
  );
}
