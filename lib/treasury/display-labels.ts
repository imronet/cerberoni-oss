import type { Messages } from "@/lib/i18n";
import { TREASURY_EXPENSE_CATEGORIES, TREASURY_INCOME_CATEGORIES } from "./ledger";

type TreasuryMessages = Messages["treasury"];
const nominalAccounts = [...TREASURY_EXPENSE_CATEGORIES, ...TREASURY_INCOME_CATEGORIES];

export function systemAccountLabel(name: string, t: TreasuryMessages): string {
  if (name === "Equity:OpeningBalances") return t.entryKinds.opening_balance;
  if (name === "FX:Trading") return t.fxTradingAccountLabel;
  if (name === "Asset:InformalReceivables") return t.memory.bridgeReceivablesLabel;
  if (name === "Liability:InformalPayables") return t.memory.bridgePayablesLabel;
  const account = nominalAccounts.find(({ systemAccount }) => systemAccount === name);
  return account ? t.categories[account.slug] : t.systemAccountLabel;
}

export function ledgerCategoryLabel(slug: string, t: TreasuryMessages): string {
  if (slug === "transfer_gmf") return `${t.entryKinds.transfer} + ${t.categories.gmf}`;
  if (Object.hasOwn(t.categories, slug)) return t.categories[slug as keyof TreasuryMessages["categories"]];
  if (Object.hasOwn(t.entryKinds, slug)) return t.entryKinds[slug as keyof TreasuryMessages["entryKinds"]];
  return slug;
}

export function ledgerSearchLabels(t: TreasuryMessages) {
  return {
    categories: { ...t.entryKinds, ...t.categories, transfer_gmf: ledgerCategoryLabel("transfer_gmf", t) },
    kinds: t.entryKinds,
    accounts: Object.fromEntries(
      [
        "Equity:OpeningBalances",
        "FX:Trading",
        "Asset:InformalReceivables",
        "Liability:InformalPayables",
        ...nominalAccounts.map(({ systemAccount }) => systemAccount),
      ].map((name) => [name, systemAccountLabel(name, t)]),
    ),
    system: t.systemAccountLabel,
  };
}
