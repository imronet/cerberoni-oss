import assert from "node:assert/strict";
import test from "node:test";
import {
  assertBalancedPostings,
  buildCardPaymentEntry,
  buildExpenseEntry,
  buildFxConversionEntry,
  buildIncomeEntry,
  buildOpeningBalanceEntry,
  buildReversalPostings,
  buildTransferEntry,
  computeGmfMinor,
  computeNetExpensesMinor,
  creditCardUtilization,
  formatMinorCurrency,
  formatMinorCurrencyParts,
  formatUtilizationDisplay,
  groupVaultAccounts,
  maskMonetaryValue,
  selectTelemetryCurrency,
  summarizeBandByCurrency,
  summarizeVaultByCurrency,
  toMinorUnits,
  utilizationTier,
} from "../lib/treasury/ledger.ts";

test("toMinorUnits parses COP/USD/EUR inputs into exact integer cents without float drift", () => {
  assert.equal(toMinorUnits("150000"), 15000000);
  assert.equal(toMinorUnits("150.000"), 15000000);
  assert.equal(toMinorUnits("10.123"), 1012300);
  assert.equal(toMinorUnits("150,000"), 15000000);
  assert.equal(toMinorUnits("150.000,50"), 15000050);
  assert.equal(toMinorUnits("150,000.50"), 15000050);
  assert.equal(toMinorUnits("$19.99"), 1999);
  assert.equal(toMinorUnits("12.5"), 1250);
  assert.equal(toMinorUnits(0.1 + 0.2), 30);
  assert.throws(() => toMinorUnits(""));
  assert.throws(() => toMinorUnits("abc"));
  assert.throws(() => toMinorUnits("10.1234"));
  assert.throws(() => toMinorUnits("10,000.123"));
});

test("formatMinorCurrency formats COP, USD, and EUR deterministically", () => {
  assert.equal(formatMinorCurrency(15000000, "COP"), "$150.000 COP");
  assert.equal(formatMinorCurrency(-5000000, "COP"), "-$50.000 COP");
  assert.equal(formatMinorCurrency(5000000, "COP", { signed: true }), "+$50.000 COP");
  assert.equal(formatMinorCurrency(123456, "USD"), "$1,234.56 USD");
  assert.equal(formatMinorCurrency(25050, "EUR"), "EUR 250.50");
  assert.equal(formatMinorCurrency(80050, "COP"), "$800,50 COP");
});

test("assertBalancedPostings accepts balanced entries and rejects unbalanced or single-leg entries", () => {
  assert.doesNotThrow(() =>
    assertBalancedPostings([
      { currency: "COP", amount_minor: -5000000 },
      { currency: "COP", amount_minor: 5000000 },
    ]),
  );

  assert.throws(
    () =>
      assertBalancedPostings([
        { currency: "COP", amount_minor: -5000000 },
        { currency: "COP", amount_minor: 4999900 },
      ]),
    /UNBALANCED_JOURNAL_ENTRY:COP/,
  );

  assert.throws(
    () => assertBalancedPostings([{ currency: "COP", amount_minor: 100 }]),
    /JOURNAL_ENTRY_MIN_POSTINGS/,
  );

  // Multi-currency FX conversion balances independently per currency.
  const fx = buildFxConversionEntry({
    bookingDate: "2026-11-28",
    description: "Compra USD Global66",
    fromAccountId: "acc-cop",
    fromCurrency: "COP",
    fromAmountMinor: 42000000,
    toAccountId: "acc-usd",
    toCurrency: "USD",
    toAmountMinor: 10000,
  });
  assert.equal(fx.postings.length, 4);
  assert.doesNotThrow(() => assertBalancedPostings(fx.postings));
});

test("zero double counting: transfers and card payments contribute 0 to net expenses; GMF routes strictly to Expense:Taxes:GMF", () => {
  const bankId = "acc-bank";
  const walletId = "acc-nequi";
  const cardId = "acc-rappicard";

  const foodOnCard = buildExpenseEntry({
    bookingDate: "2026-11-10",
    description: "Supermercado",
    accountId: cardId,
    currency: "COP",
    amountMinor: 12000000,
    expenseSystemAccount: "Expense:Food",
    categorySlug: "food",
  });

  const transferNoGmf = buildTransferEntry({
    bookingDate: "2026-11-11",
    description: "Paso a Nequi",
    fromAccountId: bankId,
    toAccountId: walletId,
    currency: "COP",
    amountMinor: 50000000,
    applyGmf: false,
  });

  const transferWithGmf = buildTransferEntry({
    bookingDate: "2026-11-12",
    description: "Transferencia cuenta gravada",
    fromAccountId: bankId,
    toAccountId: walletId,
    currency: "COP",
    amountMinor: 100000000,
    applyGmf: true,
  });
  assert.equal(computeGmfMinor(100000000), 400000);
  const gmfLeg = transferWithGmf.postings.find((p) => p.system_account_name === "Expense:Taxes:GMF");
  assert.equal(gmfLeg?.amount_minor, 400000);

  const cardPayment = buildCardPaymentEntry({
    bookingDate: "2026-11-15",
    description: "Pago RappiCard",
    fromAssetAccountId: bankId,
    toLiabilityAccountId: cardId,
    currency: "COP",
    amountMinor: 12000000,
  });

  const income = buildIncomeEntry({
    bookingDate: "2026-11-01",
    description: "Nomina",
    accountId: bankId,
    currency: "COP",
    amountMinor: 500000000,
    incomeSystemAccount: "Income:Salary",
    categorySlug: "salary",
  });

  const resolveAccountType = (leg) => {
    if (leg.system_account_name?.startsWith("Expense:")) return "expense";
    if (leg.system_account_name?.startsWith("Income:")) return "income";
    if (leg.account_id === cardId) return "liability_credit_card";
    return "asset_bank";
  };

  const ledgerWithTypes = [foodOnCard, transferNoGmf, transferWithGmf, cardPayment, income].map((entry) => ({
    status: entry.status,
    postings: entry.postings.map((leg) => ({
      account_type: resolveAccountType(leg),
      currency: leg.currency,
      amount_minor: leg.amount_minor,
    })),
  }));

  // Net expenses = $120.000 (food) + $4.000 (GMF 4x1000) = $124.000 COP.
  // Transfers ($500k + $1M) and Card Payment ($120k) add strictly $0 to expenses.
  assert.equal(computeNetExpensesMinor(ledgerWithTypes, "COP"), 12400000);
});

test("credit card sign convention: opening debt, spending, payment, utilization, and net worth", () => {
  const bankId = "acc-bank";
  const cardId = "acc-card";

  // 1. Opening cash $1.000.000 COP -> Debit Asset (+100000000), Credit Equity (-100000000).
  const openBank = buildOpeningBalanceEntry({
    bookingDate: "2026-11-01",
    accountId: bankId,
    accountName: "Bancolombia",
    accountType: "asset_bank",
    currency: "COP",
    startingAmountMinor: 100000000,
  });
  assert.equal(openBank.postings[0].amount_minor, 100000000);
  assert.equal(openBank.postings[1].amount_minor, -100000000);

  // 2. Opening credit card debt $200.000 COP -> Credit Liability (-20000000), Debit Equity (+20000000).
  const openCard = buildOpeningBalanceEntry({
    bookingDate: "2026-11-01",
    accountId: cardId,
    accountName: "RappiCard",
    accountType: "liability_credit_card",
    currency: "COP",
    startingAmountMinor: 20000000,
  });
  assert.equal(openCard.postings[0].amount_minor, -20000000);
  assert.equal(openCard.postings[1].amount_minor, 20000000);

  // 3. Spend $100.000 on card -> Credit Card (-10000000), Debit Expense (+10000000).
  const spend = buildExpenseEntry({
    bookingDate: "2026-11-05",
    description: "Cena",
    accountId: cardId,
    currency: "COP",
    amountMinor: 10000000,
    expenseSystemAccount: "Expense:Food",
    categorySlug: "food",
  });

  // 4. Pay $150.000 from bank to card -> Credit Bank (-15000000), Debit Card (+15000000).
  const pay = buildCardPaymentEntry({
    bookingDate: "2026-11-10",
    description: "Abono tarjeta",
    fromAssetAccountId: bankId,
    toLiabilityAccountId: cardId,
    currency: "COP",
    amountMinor: 15000000,
  });

  const allPostings = [...openBank.postings, ...openCard.postings, ...spend.postings, ...pay.postings];
  const bankBalance = allPostings.filter((p) => p.account_id === bankId).reduce((s, p) => s + p.amount_minor, 0);
  const cardBalance = allPostings.filter((p) => p.account_id === cardId).reduce((s, p) => s + p.amount_minor, 0);

  // Bank: +1.000.000 - 150.000 = +850.000 COP.
  assert.equal(bankBalance, 85000000);
  // Card: -200.000 - 100.000 + 150.000 = -150.000 COP (i.e. $150.000 debt owed).
  assert.equal(cardBalance, -15000000);

  // Utilization against $1.500.000 limit = 150.000 / 1.500.000 = 10%.
  const util = creditCardUtilization(cardBalance, 150000000);
  assert.deepEqual(util, { debtMinor: 15000000, limitMinor: 150000000, ratio: 0.1 });

  // Net worth = sum(assets) + sum(liabilities) = 850.000 + (-150.000) = 700.000 COP.
  const summary = summarizeVaultByCurrency([
    { account_type: "asset_bank", currency: "COP", balance_minor: bankBalance },
    { account_type: "liability_credit_card", currency: "COP", balance_minor: cardBalance },
  ]);
  assert.deepEqual(summary, [
    {
      currency: "COP",
      liquidCashMinor: 85000000,
      creditDebtMinor: 15000000,
      netWorthMinor: 70000000,
    },
  ]);
});

test("buildReversalPostings generates exact negated counter-legs summing to zero", () => {
  const original = buildTransferEntry({
    bookingDate: "2026-11-20",
    description: "Transferencia erronea",
    fromAccountId: "a1",
    toAccountId: "a2",
    currency: "COP",
    amountMinor: 50000000,
    applyGmf: true,
  });

  const reversed = buildReversalPostings(original.postings);
  assert.equal(reversed.length, original.postings.length);
  for (let i = 0; i < original.postings.length; i++) {
    assert.equal(reversed[i].amount_minor, -original.postings[i].amount_minor);
    assert.equal(reversed[i].currency, original.postings[i].currency);
  }

  // Combined original + reversal cancels out every account to exact zero.
  const combined = [...original.postings, ...reversed];
  const byTarget = new Map();
  for (const leg of combined) {
    const key = leg.account_id ?? leg.system_account_name;
    byTarget.set(key, (byTarget.get(key) ?? 0) + leg.amount_minor);
  }
  for (const net of byTarget.values()) {
    assert.equal(net, 0);
  }
});

test("groupVaultAccounts separates primary assets, primary liabilities, secondary accounts, and auto-expands on search", () => {
  const sample = [
    { id: "a1", account_type: "asset_bank", currency: "COP", balance_minor: 100000000, is_secondary: false, is_archived: false },
    { id: "a2", account_type: "asset_wallet", currency: "COP", balance_minor: 500000, is_secondary: true, is_archived: false },
    { id: "c1", account_type: "liability_credit_card", currency: "COP", balance_minor: -20000000, is_secondary: false, is_archived: false },
    { id: "l1", account_type: "liability_loan", currency: "COP", balance_minor: -80000000, is_secondary: true, is_archived: false },
  ];

  const grouped = groupVaultAccounts(sample, { tab: "active", query: "" });
  assert.deepEqual(grouped.primaryAssets.map((a) => a.id), ["a1"]);
  assert.deepEqual(grouped.primaryLiabilities.map((a) => a.id), ["c1"]);
  assert.deepEqual(grouped.secondaryAccounts.map((a) => a.id), ["a2", "l1"]);
  assert.equal(grouped.autoExpandSecondary, false);

  const searched = groupVaultAccounts([sample[1]], { tab: "active", query: "nequi" });
  assert.equal(searched.secondaryAccounts.length, 1);
  assert.equal(searched.autoExpandSecondary, true);

  // Assets-filtered secondary accounts remain accessible in the collapsible drawer.
  const assetsOnly = groupVaultAccounts([sample[0], sample[1]], { tab: "assets", query: "" });
  assert.deepEqual(assetsOnly.primaryAssets.map((a) => a.id), ["a1"]);
  assert.deepEqual(assetsOnly.primaryLiabilities, []);
  assert.deepEqual(assetsOnly.secondaryAccounts.map((a) => a.id), ["a2"]);

  // Band subtotals compute asset balances and positive debt totals cleanly.
  assert.deepEqual(summarizeBandByCurrency(grouped.primaryAssets, "asset"), [{ currency: "COP", amountMinor: 100000000 }]);
  assert.deepEqual(summarizeBandByCurrency(grouped.primaryLiabilities, "liability"), [{ currency: "COP", amountMinor: 20000000 }]);
});

test("utilizationTier maps <80% normal, 80-99% warning, and >=100% critical", () => {
  assert.equal(utilizationTier(0), "normal");
  assert.equal(utilizationTier(0.79), "normal");
  assert.equal(utilizationTier(0.8), "warning");
  assert.equal(utilizationTier(0.99), "warning");
  assert.equal(utilizationTier(1), "critical");
  assert.equal(utilizationTier(1.25), "critical");
});

test("selectTelemetryCurrency picks COP by default and hides empty $0.00 foreign currencies", () => {
  const totals = [
    {
      currency: "COP",
      liquid_cash_minor: 50000000,
      credit_debt_minor: 10000000,
      net_worth_minor: 40000000,
      reconciled_net_worth_minor: 40000000,
      provisional_delta_minor: 0,
      monthly_net_expense_minor: 12000000,
    },
    {
      currency: "USD",
      liquid_cash_minor: 0,
      credit_debt_minor: 0,
      net_worth_minor: 0,
      reconciled_net_worth_minor: 0,
      provisional_delta_minor: 0,
      monthly_net_expense_minor: 0,
    },
    {
      currency: "EUR",
      liquid_cash_minor: 12000,
      credit_debt_minor: 0,
      net_worth_minor: 12000,
      reconciled_net_worth_minor: 12000,
      provisional_delta_minor: 0,
      monthly_net_expense_minor: 0,
    },
  ];

  const allView = selectTelemetryCurrency(totals, "all");
  assert.equal(allView.active?.currency, "COP");
  assert.deepEqual(allView.otherNonZero.map((r) => r.currency), ["EUR"]);

  const eurView = selectTelemetryCurrency(totals, "EUR");
  assert.equal(eurView.active?.currency, "EUR");
  assert.deepEqual(eurView.otherNonZero, []);
});

test("maskMonetaryValue masks amounts in privacy mode and preserves formatted output otherwise", () => {
  assert.equal(maskMonetaryValue("$1.250.000", false), "$1.250.000");
  assert.equal(maskMonetaryValue("$1.250.000", true), "$\u2022\u2022\u2022\u2022\u2022\u2022");
  assert.equal(maskMonetaryValue("\u20AC120.00", true), "\u20AC\u2022\u2022\u2022\u2022\u2022\u2022");
});

test("formatMinorCurrencyParts splits amount and currency code cleanly without duplication in normal and privacy modes", () => {
  const cop = formatMinorCurrencyParts(1389600, "COP");
  assert.deepEqual(cop, { amount: "$13.896", currency: "COP" });
  assert.equal(cop.amount.includes("COP"), false);

  const usd = formatMinorCurrencyParts(0, "USD");
  assert.deepEqual(usd, { amount: "$0.00", currency: "USD" });
  assert.equal(usd.amount.includes("USD"), false);

  const eur = formatMinorCurrencyParts(12050, "EUR");
  assert.deepEqual(eur, { amount: "\u20AC120.50", currency: "EUR" });
  assert.equal(eur.amount.includes("EUR"), false);

  assert.deepEqual(formatMinorCurrencyParts(1389600, "COP", { hidden: true }), {
    amount: "$\u2022\u2022\u2022\u2022\u2022\u2022",
    currency: "COP",
  });
  assert.deepEqual(formatMinorCurrencyParts(12050, "EUR", { hidden: true }), {
    amount: "\u20AC\u2022\u2022\u2022\u2022\u2022\u2022",
    currency: "EUR",
  });
});

test("formatUtilizationDisplay masks percentage, fill width, and severity tier in privacy mode", () => {
  const highUtil = { debtMinor: 92000000, limitMinor: 100000000, ratio: 0.92 };
  const visible = formatUtilizationDisplay(highUtil, "COP", false);
  assert.deepEqual(visible, {
    pct: 92,
    fillWidthPercent: 92,
    tier: "warning",
    label: "92% \u00B7 $1.000.000 COP",
  });

  const masked = formatUtilizationDisplay(highUtil, "COP", true);
  assert.deepEqual(masked, {
    pct: 0,
    fillWidthPercent: 0,
    tier: "masked",
    label: "\u2022\u2022% \u00B7 $\u2022\u2022\u2022\u2022\u2022\u2022",
  });
});

test("computeGmfMinor uses exact BigInt half-up integer math without float overflow", () => {
  assert.equal(computeGmfMinor(124), 0);
  assert.equal(computeGmfMinor(125), 1);
  assert.equal(computeGmfMinor(374), 1);
  assert.equal(computeGmfMinor(375), 2);
  assert.equal(computeGmfMinor(100000000), 400000);
  // Near Number.MAX_SAFE_INTEGER, amountMinor * 4 overflows IEEE-754 doubles; BigInt stays exact.
  assert.equal(computeGmfMinor(Number.MAX_SAFE_INTEGER), 36028797018964);
  assert.throws(() => computeGmfMinor(0));
  assert.throws(() => computeGmfMinor(-100));
});
