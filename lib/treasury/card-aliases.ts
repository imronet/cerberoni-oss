import { normalizeLibraryText } from "../workspace-library.ts";

export const cardAliasKinds = ["wallet_name", "last4", "product_hint"] as const;
export type CardAliasKind = (typeof cardAliasKinds)[number];
export type CardAlias = { kind: CardAliasKind; value: string };
export const CARD_ALIAS_LIMIT = 12;

export function cardIdentityText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/^ +| +$/g, "");
  const key = normalizeLibraryText(text);
  if (Array.from(text).length > 80 || /[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text)
      || key.replace(/[^0-9]/g, "").length >= 8 || !key) return null;
  return text;
}

export function validCardAlias(alias: CardAlias): boolean {
  const value = cardIdentityText(alias.value);
  return Boolean(value && cardAliasKinds.includes(alias.kind) && (alias.kind !== "last4" || /^[0-9]{4}$/.test(value)));
}

export function sentinelCardHints(alert: {
  account_hint_last4?: string | null;
  wallet_card_name?: string | null;
  account_product_hint?: string | null;
}): CardAlias[] {
  const hints: CardAlias[] = [
    { kind: "last4", value: alert.account_hint_last4 ?? "" },
    { kind: "wallet_name", value: alert.wallet_card_name ?? "" },
    { kind: "product_hint", value: alert.account_product_hint ?? "" },
  ];
  return hints.filter(validCardAlias);
}

export function suggestCardAccount(accounts: readonly { id: string; is_archived?: boolean; aliases?: readonly CardAlias[] }[],
  hints: readonly CardAlias[]): string | null {
  const matches = hints.map((hint) => accounts.filter((account) => !account.is_archived
    && account.aliases?.some((alias) => alias.kind === hint.kind
      && normalizeLibraryText(alias.value) === normalizeLibraryText(hint.value))).map(({ id }) => id))
    .filter((ids) => ids.length > 0);
  if (!matches.length) return null;
  const compatible = matches[0].filter((id) => matches.every((ids) => ids.includes(id)));
  return compatible.length === 1 ? compatible[0] : null;
}
