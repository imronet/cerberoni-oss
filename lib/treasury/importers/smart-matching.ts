// Pure, deterministic smart import classification and Vault counterpart matching engine.
// Operates exclusively on live client Vault metadata and authenticated owner profile tokens
// (ZERO hardcoded personal names, account numbers, emails, phone numbers, or PII).

import type { CardAlias } from "../card-aliases.ts";
import type { RealAccountType, TreasuryCurrency } from "../ledger.ts";
import type { ImportEntryKind, ParsedStatementRow } from "./types.ts";

export type SmartMatchReason =
  | "own_last4"
  | "own_institution"
  | "own_self_transfer"
  | "cash_advance"
  | "advance_fee"
  | "third_party_p2p"
  | "blind_transfer"
  | "restructuring_pair"
  | "ledger_match";

export interface SmartMatchingVaultAccount {
  id: string;
  name: string;
  institution?: string | null;
  institution_name?: string | null;
  account_type: RealAccountType;
  currency: TreasuryCurrency;
  last4?: string | null;
  bre_b_key?: string | null;
  is_archived?: boolean;
  aliases?: readonly CardAlias[];
}

export interface SmartMatchingContext {
  sourceAccountId: string;
  sourceAccountType: RealAccountType;
  sourceCurrency: TreasuryCurrency;
  sourceInstitution?: string | null;
  sourceName?: string | null;
  vaultAccounts: readonly SmartMatchingVaultAccount[];
  ownerDisplayNames?: readonly (string | null | undefined)[];
  ownerNameTokens?: readonly string[];
}

export interface SmartRowClassification {
  entryKind: ImportEntryKind;
  categorySlug: string;
  counterpartyAccountId: string | null;
  counterpartySuggested: boolean;
  candidateAccountIds: string[];
  smartReason: SmartMatchReason | null;
  include: boolean;
  restructuringPairIndex: number | null;
}

export interface SmartBatchRowInput {
  bookingDate: string;
  description: string;
  amountMinor: number;
  suggestedKind?: ImportEntryKind;
  suggestedCategorySlug?: string;
}

export function normalizeSmartText(raw: string): string {
  return raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function normalizeDescriptionForBatchApply(description: string): string {
  return normalizeSmartText(description);
}

const OWNER_STOPWORDS = new Set([
  "para",
  "desde",
  "hacia",
  "cuenta",
  "ahorros",
  "corriente",
  "banco",
  "tarjeta",
  "credito",
  "debito",
  "pago",
  "pagos",
  "envio",
  "transf",
  "transferencia",
  "colombia",
  "user",
  "admin",
  "owner",
  "gmail",
  "hotmail",
  "outlook",
  "correo",
  "principal",
  "personal",
]);

const GENERIC_ACCOUNT_TOKENS = new Set([
  "cuenta",
  "ahorros",
  "corriente",
  "tarjeta",
  "credito",
  "debito",
  "banco",
  "colombia",
  "principal",
  "personal",
  "billetera",
  "wallet",
  "efectivo",
  "cash",
  "prestamo",
  "libre",
  "destino",
  "cartera",
  "visa",
  "mastercard",
  "amex",
  "clasica",
  "gold",
  "platinum",
  "black",
  "signature",
  "virtual",
  "fisica",
  "digital",
  "ahorro",
  "deuda",
  "cop",
  "usd",
  "eur",
]);

export function extractOwnerNameTokens(
  names: readonly (string | null | undefined)[],
): string[] {
  const seen = new Set<string>();
  for (const name of names) {
    if (!name) continue;
    const norm = normalizeSmartText(name);
    for (const token of norm.split(/[^a-z0-9]+/)) {
      if (token.length < 4) continue;
      if (/^\d+$/.test(token)) continue;
      if (OWNER_STOPWORDS.has(token)) continue;
      seen.add(token);
    }
  }
  return [...seen];
}

function countMatchedOwnerTokens(
  normDesc: string,
  ownerTokens: readonly string[],
): number {
  if (!ownerTokens.length) return 0;
  const descWords = normDesc.split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
  if (!descWords.length) return 0;

  let matched = 0;
  for (const ownerToken of ownerTokens) {
    const exactOrPrefix = descWords.some(
      (word) =>
        word === ownerToken ||
        (word.length >= 5 && ownerToken.startsWith(word)),
    );
    if (exactOrPrefix) matched++;
  }
  return matched;
}

// ---------------------------------------------------------------------------
// Pattern families (deterministic, zero personal PII)
// ---------------------------------------------------------------------------

const ADVANCE_FEE_RE =
  /\b(?:comision\s+(?:por\s+)?avance|comision\s+avance|costo\s+transaccional|tarifa\s+(?:de\s+|por\s+)?avance)\b/;

const BANK_FEE_OR_INTEREST_RE =
  /\b(?:4\s*x\s*1[.,]?000|gmf|gravamen\s+movimiento|cuota\s+de\s+manejo|intereses?\s+corrientes?|intereses?\s+de\s+mora|abono\s+intereses?|rendimientos?\b|comision\s+bancaria|retefuente|ajuste\s+redondeo)\b/;

const CARD_SIDE_ADVANCE_RE =
  /\b(?:avance\s+transferencia|avance\s+digital|avance\s+(?:de\s+|en\s+)?efectivo|avance\s+(?:tc|t\.?\s*c\.?|tarjeta)|desembolso\s+avance)\b/;

const BANK_SIDE_ADVANCE_RE =
  /\b(?:abono\s+avance\s+(?:tarjeta|t\.?\s*c\.?|credito)|disposicion\s+de\s+rappicard|avance\s+tarjeta\s+(?:de\s+)?credito)\b/;

const PAYMENT_OR_TRANSFER_INTENT_RE =
  /\b(?:pago\s+pse|pago\s+llave|pago\s+de\s+|pago\s+tarjeta|pago\s+t\.?\s*c\.?|pago\s+cuota|pago\s+cartera|pago\s+credito|pago\s+prestamo|pagos?\s+rappipay|pagos?\s+por\s+pse|abono\s+tarjeta|abono\s+t\.?\s*c\.?|debito\s+automatico|enviaste\s+a|recibiste\s+de|transferencia\s+(?:desde|a|hacia|de)|transferencias\s+(?:desde|a|hacia|de)|transf\.?\s+(?:a|de|desde|hacia)|recarga\s+(?:desde|a|nequi|rappicuenta|dale|lulo|nu)|envio\s+(?:con\s+)?bre[\s-]*b|recibi\s+(?:por\s+)?bre[\s-]*b|traspaso|giro\s+entre\s+cuentas)\b/;

const LAST4_CONTEXT_RE =
  /\b(?:pago|abono|cuota|cartera|tarjeta|t\.?\s*c\.?|credito|prestamo|obligacion|transferencia|transf|envio|enviaste|recibiste|recarga|avance|disposicion|debito\s+automatico|pse|cuenta|cta)\b/;

const P2P_WORDING_RE =
  /\b(?:enviaste\s+a|recibiste\s+de|transf(?:erencia)?\.?\s+(?:a|de|desde|hacia|para)|envio\s+(?:con\s+)?bre[\s-]*b\s+a\s*:?|recibi\s+(?:por\s+)?bre[\s-]*b\s+de\s*:?|pagaste\s+a|recibido\s+de)\b|^(?:para|de)\s+[a-z]{3,}/;

const BLIND_TRANSFER_RE =
  /\b(?:transferencia\s+cta\s+suc\s+virtual|transferencia\s+suc\s+virtual|envio\s+a\s+otra\s+llave|envio\s+a\s+llave\b|pagos?\s+por\s+pse\b|pago\s+pse\s*$|transferencia\s+entre\s+cuentas\s*$|transferencia\s+(?:enviada|recibida)\s*$|abono\s+(?:a\s+)?tarjeta\s*$|pago\s+tarjeta\s*$|debito\s+automatico\s*$)\b/;

const RETAIL_MERCHANT_RE =
  /\b(?:compra\s+en|compra\s+intl|compra\s+nacional|compra\s+pos|pago\s+qr|oxxo|rappi(?!card|cuenta|pay)|uber|didi|dominos|domino'?s|frisby|novaventa|steamgames|steam\s*games|dunkin|exito|alkosto|farmatodo|apple\.com|spotify|amazon|netflix|carulla|jumbo|olimpica|mercadolibre|mercado\s*pago|starbucks|mcdonald|burger\s*king|kfc|crepes|homecenter|falabella|decathlon|cinemark|cine\s*colombia|airbnb|cabify|indrive)\b/;

// Restructuring / debt novation tokens (paired on the same statement for Net $0)
const NOVATION_PAYMENT_RE =
  /\b(?:pago\s+total\s+obligacion[\s_]*novacion|pago\s+novacion|cancelacion\s+novacion)\b/;
const NOVATION_NEW_DEBT_RE =
  /\b(?:refinanciar\s+deuda|refinanciacion|refinanciamiento|reestructuracion\s+deuda|desembolso\s+novacion)\b/;
const REDIFERIDO_PAYMENT_RE =
  /\b(?:ajuste\s+pago\s+rediferido|abono\s+rediferido|pago\s+rediferido)\b/;
const REDIFERIDO_CHARGE_RE =
  /\b(?:ajuste\s+compra\s+rediferido|cargo\s+rediferido|compra\s+rediferido)\b/;

interface InstitutionBrandSpec {
  id: string;
  accountPatterns: readonly RegExp[];
  descriptionPatterns: readonly RegExp[];
  preferredTypes?: readonly RealAccountType[];
}

const INSTITUTION_BRANDS: readonly InstitutionBrandSpec[] = [
  {
    id: "rappicard",
    accountPatterns: [/\brappi\s*card\b/],
    descriptionPatterns: [/\brappi\s*card\b/, /\bpagos?\s+rappipay\b/, /\bdisposicion\s+de\s+rappicard\b/],
    preferredTypes: ["liability_credit_card"],
  },
  {
    id: "rappicuenta",
    accountPatterns: [/\brappi\s*cuenta\b/, /\brappipay\b/],
    descriptionPatterns: [/\brappi\s*cuenta\b/, /\brappipay\b/],
    preferredTypes: ["asset_bank", "asset_wallet"],
  },
  {
    id: "davivienda",
    accountPatterns: [/\bdavivienda\b/, /\brappi\s*card\b/],
    descriptionPatterns: [/\bdavivienda\b/],
  },
  {
    id: "guama",
    accountPatterns: [/\bguama(?:\s*card)?\b/],
    descriptionPatterns: [/\bguama(?:\s*card)?\b/],
    preferredTypes: ["liability_credit_card"],
  },
  {
    id: "banco_de_bogota",
    // Never match bare "bogota" in descriptions so city names ("OXXO BOGOTA") cannot collide.
    accountPatterns: [/\bbanco\s+de\s+bogota\b/, /\bbancodebogota\b/, /\bbdb\b/],
    descriptionPatterns: [/\bbanco\s+de\s+bogota\b/, /\bbancodebogota\b/, /\bbco\.?\s+(?:de\s+)?bogota\b/, /\bbdb\b/],
  },
  {
    id: "bancolombia",
    accountPatterns: [/\bbancolombia\b/, /\bbcolombia\b/],
    descriptionPatterns: [/\bbancolombia\b/, /\bbcolombia\b/],
  },
  {
    id: "nequi",
    accountPatterns: [/\bnequi\b/],
    descriptionPatterns: [/\bnequi\b/],
    preferredTypes: ["asset_wallet", "asset_bank"],
  },
  {
    id: "nu",
    accountPatterns: [/\bnu\s+colombia\b/, /\bcuenta\s+nu\b/, /\btarjeta\s+nu\b/, /\bnubank\b/, /^nu$/],
    descriptionPatterns: [
      /\bnu\s+colombia\b/,
      /\bcuenta\s+nu\b/,
      /\btarjeta\s+nu\b/,
      /\bnubank\b/,
      /\bnu\s+bank\b/,
      /(?:-\s*|\b(?:a|de|desde|hacia|pago|recarga)\s+)nu\b/,
    ],
  },
  {
    id: "global66",
    accountPatterns: [/\bglobal\s*66\b/, /\bglobal\s+colombia\b/],
    descriptionPatterns: [/\bglobal\s*66\b/, /\bglobal\s+colombia\b/],
  },
  {
    id: "lulo",
    accountPatterns: [/\blulo(?:\s*bank)?\b/],
    descriptionPatterns: [/\blulo(?:\s*bank)?\b/],
  },
  {
    id: "dale",
    accountPatterns: [/\bdale!?\b/],
    descriptionPatterns: [/\bdale!\b/, /(?:-\s*|\b(?:a|de|desde|hacia|recarga)\s+)dale\b/],
  },
];

function isLiabilityType(type: RealAccountType): boolean {
  return type === "liability_credit_card" || type === "liability_loan";
}

function isAssetType(type: RealAccountType): boolean {
  return type === "asset_bank" || type === "asset_wallet" || type === "asset_cash";
}

function accountSearchText(account: SmartMatchingVaultAccount): string {
  const aliasValues = (account.aliases ?? []).map((a) => a.value).join(" ");
  return normalizeSmartText(
    [account.name, account.institution_name ?? account.institution ?? "", aliasValues].join(" "),
  );
}

function accountLast4Set(account: SmartMatchingVaultAccount): Set<string> {
  const out = new Set<string>();
  const add = (raw?: string | null) => {
    if (!raw) return;
    const digits = raw.replace(/\D/g, "");
    if (digits.length === 4) out.add(digits);
  };
  add(account.last4);
  for (const alias of account.aliases ?? []) {
    if (alias.kind === "last4") add(alias.value);
  }
  return out;
}

function accountOwnerKeys(account: SmartMatchingVaultAccount): string[] {
  const out: string[] = [];
  const push = (raw?: string | null) => {
    if (!raw) return;
    const norm = normalizeSmartText(raw);
    if (norm.length >= 4) out.push(norm);
  };
  push(account.bre_b_key);
  for (const alias of account.aliases ?? []) {
    if (alias.kind === "wallet_name" || alias.kind === "product_hint") {
      push(alias.value);
    }
  }
  return out;
}

function accountBrandIds(account: SmartMatchingVaultAccount): Set<string> {
  const text = accountSearchText(account);
  const ids = new Set<string>();
  for (const spec of INSTITUTION_BRANDS) {
    if (spec.accountPatterns.some((re) => re.test(text))) {
      ids.add(spec.id);
    }
  }
  return ids;
}

function accountGenericInstitutionTokens(account: SmartMatchingVaultAccount): string[] {
  const inst = normalizeSmartText(account.institution_name ?? account.institution ?? "");
  if (!inst) return [];
  return inst
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length >= 4 && !GENERIC_ACCOUNT_TOKENS.has(t));
}

function extractCandidateLast4s(normDesc: string): string[] {
  const found = new Set<string>();
  // Masked digits like ****3003, ...5005, xx3003, *3003
  for (const m of normDesc.matchAll(/(?:[*x.]{2,}|\.\.\.)\s*(\d{4})\b/g)) {
    found.add(m[1]);
  }
  // Standalone 4-digit tokens (ignore calendar years 2020..2035 unless preceded by card/account cue)
  for (const m of normDesc.matchAll(/(?:^|[^0-9])(\d{4})(?=$|[^0-9])/g)) {
    const val = m[1];
    const num = Number(val);
    const isLikelyYear = num >= 2020 && num <= 2035;
    if (!isLikelyYear) found.add(val);
  }
  // Long account/obligation numbers (8-16 digits) ending in 4 digits
  for (const m of normDesc.matchAll(/\b(\d{8,16})\b/g)) {
    found.add(m[1].slice(-4));
  }
  return [...found];
}

function matchAccountsByBrandAndKeywords(
  normDesc: string,
  candidates: readonly SmartMatchingVaultAccount[],
  preferTypes?: readonly RealAccountType[],
): SmartMatchingVaultAccount[] {
  const matchedBrands: InstitutionBrandSpec[] = [];
  for (const spec of INSTITUTION_BRANDS) {
    if (spec.descriptionPatterns.some((re) => re.test(normDesc))) {
      matchedBrands.push(spec);
    }
  }

  let matched: SmartMatchingVaultAccount[] = [];
  if (matchedBrands.length > 0) {
    // Prefer specific product brands (e.g. rappicard before rappicuenta/davivienda when explicitly named)
    const explicitCard = /\b(?:rappicard|rappi\s*card|tarjeta|t\.?\s*c\.?|guama|credito)\b/.test(normDesc);
    const explicitWalletOrCuenta = /\b(?:rappicuenta|rappi\s*cuenta|cuenta\s+nu|nequi|recarga)\b/.test(normDesc);

    const primaryIds = new Set(matchedBrands.map((b) => b.id));
    if (primaryIds.has("rappicard") && !explicitWalletOrCuenta) {
      primaryIds.delete("rappicuenta");
    }

    matched = candidates.filter((acc) => {
      const ids = accountBrandIds(acc);
      return [...primaryIds].some((id) => ids.has(id));
    });

    if (matched.length > 1) {
      if (preferTypes?.length) {
        const byPref = matched.filter((a) => preferTypes.includes(a.account_type));
        if (byPref.length > 0) matched = byPref;
      } else if (explicitCard && !explicitWalletOrCuenta) {
        const cards = matched.filter((a) => a.account_type === "liability_credit_card");
        if (cards.length > 0) matched = cards;
      } else if (explicitWalletOrCuenta && !explicitCard) {
        const assets = matched.filter((a) => isAssetType(a.account_type));
        if (assets.length > 0) matched = assets;
      }
    }
  }

  // Dynamic fallback for non-hardcoded institutions/accounts in The Vault (e.g. Scotiabank, BBVA, Itau)
  if (matched.length === 0) {
    const descWords = new Set(normDesc.split(/[^a-z0-9]+/).filter((w) => w.length >= 4));
    matched = candidates.filter((acc) => {
      const instTokens = accountGenericInstitutionTokens(acc);
      if (instTokens.length > 0 && instTokens.every((t) => descWords.has(t))) return true;
      const keys = accountOwnerKeys(acc);
      return keys.some((k) => normDesc.includes(k));
    });
    if (matched.length > 1 && preferTypes?.length) {
      const byPref = matched.filter((a) => preferTypes.includes(a.account_type));
      if (byPref.length > 0) matched = byPref;
    }
  }

  return matched;
}

function matchAccountsByOwnerKeyOrAlias(
  normDesc: string,
  candidates: readonly SmartMatchingVaultAccount[],
): SmartMatchingVaultAccount[] {
  return candidates.filter((acc) => {
    const keys = accountOwnerKeys(acc);
    return keys.some((key) => {
      if (key.length < 4) return false;
      return normDesc.includes(key);
    });
  });
}

function isoDayNumber(iso: string): number {
  return Math.floor(Date.parse(iso + "T00:00:00Z") / 86_400_000);
}

// ---------------------------------------------------------------------------
// Public Pure Guards (also consumed by reconcile.ts)
// ---------------------------------------------------------------------------

export function isRetailMerchantDescription(description: string): boolean {
  const norm = normalizeSmartText(description);
  if (!norm) return false;
  return RETAIL_MERCHANT_RE.test(norm);
}

export function isCashAdvanceDescription(description: string): boolean {
  const norm = normalizeSmartText(description);
  if (!norm || ADVANCE_FEE_RE.test(norm)) return false;
  return CARD_SIDE_ADVANCE_RE.test(norm) || BANK_SIDE_ADVANCE_RE.test(norm);
}

export function isAdvanceFeeDescription(description: string): boolean {
  const norm = normalizeSmartText(description);
  if (!norm) return false;
  return ADVANCE_FEE_RE.test(norm);
}

export function isP2pTransferWording(description: string): boolean {
  const norm = normalizeSmartText(description);
  if (!norm) return false;
  return P2P_WORDING_RE.test(norm);
}

export function hasTransferPaymentOrAdvanceSignal(
  description: string | undefined,
  entryKind?: string | null,
): boolean {
  if (entryKind === "transfer" || entryKind === "card_payment") return true;
  if (!description) return false;
  const norm = normalizeSmartText(description);
  if (!norm) return false;
  if (isRetailMerchantDescription(norm) && !/\b(?:rappicard|pagos?\s+rappipay|disposicion\s+de\s+rappicard)\b/.test(norm)) {
    return false;
  }
  if (isAdvanceFeeDescription(norm) || BANK_FEE_OR_INTEREST_RE.test(norm)) return false;
  return (
    isCashAdvanceDescription(norm) ||
    PAYMENT_OR_TRANSFER_INTENT_RE.test(norm) ||
    BLIND_TRANSFER_RE.test(norm)
  );
}

// ---------------------------------------------------------------------------
// Same-Statement Debt Restructuring / Novation Pair Detection (Net $0)
// ---------------------------------------------------------------------------

function isRestructuringPairDescriptions(descA: string, descB: string): boolean {
  const a = normalizeSmartText(descA);
  const b = normalizeSmartText(descB);
  const isNovationPair =
    (NOVATION_PAYMENT_RE.test(a) && NOVATION_NEW_DEBT_RE.test(b)) ||
    (NOVATION_PAYMENT_RE.test(b) && NOVATION_NEW_DEBT_RE.test(a));
  if (isNovationPair) return true;

  const isRediferidoPair =
    (REDIFERIDO_PAYMENT_RE.test(a) && REDIFERIDO_CHARGE_RE.test(b)) ||
    (REDIFERIDO_PAYMENT_RE.test(b) && REDIFERIDO_CHARGE_RE.test(a));
  return isRediferidoPair;
}

export function detectRestructuringPairs(
  rows: readonly Pick<ParsedStatementRow, "bookingDate" | "description" | "amountMinor">[],
): Map<number, number> {
  const pairs = new Map<number, number>();
  for (let i = 0; i < rows.length; i++) {
    if (pairs.has(i) || rows[i].amountMinor === 0) continue;
    const dayI = isoDayNumber(rows[i].bookingDate);
    for (let j = i + 1; j < rows.length; j++) {
      if (pairs.has(j)) continue;
      if (rows[j].amountMinor !== -rows[i].amountMinor) continue;
      const dayJ = isoDayNumber(rows[j].bookingDate);
      if (Math.abs(dayI - dayJ) > 1) continue;
      if (!isRestructuringPairDescriptions(rows[i].description, rows[j].description)) continue;
      pairs.set(i, j);
      pairs.set(j, i);
      break;
    }
  }
  return pairs;
}

// ---------------------------------------------------------------------------
// Per-Row Smart Classification Engine
// ---------------------------------------------------------------------------

export function classifySmartImportRow(
  row: SmartBatchRowInput,
  ctx: SmartMatchingContext,
  options?: {
    restructuringPairIndex?: number | null;
    ledgerMatchCounterpartyId?: string | null;
    ledgerMatchRecordedTogether?: boolean;
  },
): SmartRowClassification {
  const baseKind: ImportEntryKind =
    row.suggestedKind ?? (row.amountMinor > 0 ? "income" : "expense");
  const baseSlug =
    row.suggestedCategorySlug ?? (baseKind === "income" ? "other_income" : "other");

  // 0. Same-statement debt restructuring / novation pair -> Net $0, excluded by default.
  if (options?.restructuringPairIndex !== undefined && options.restructuringPairIndex !== null) {
    return {
      entryKind: row.amountMinor > 0 ? "income" : "expense",
      categorySlug: row.amountMinor > 0 ? "other_income" : "other",
      counterpartyAccountId: null,
      counterpartySuggested: false,
      candidateAccountIds: [],
      smartReason: "restructuring_pair",
      include: false,
      restructuringPairIndex: options.restructuringPairIndex,
    };
  }

  const norm = normalizeSmartText(row.description);
  const candidates = ctx.vaultAccounts.filter(
    (acc) =>
      !acc.is_archived &&
      acc.id !== ctx.sourceAccountId &&
      acc.currency === ctx.sourceCurrency,
  );
  const assetCandidates = candidates.filter((acc) => isAssetType(acc.account_type));
  const liabilityCandidates = candidates.filter((acc) => isLiabilityType(acc.account_type));
  const cardCandidates = candidates.filter((acc) => acc.account_type === "liability_credit_card");
  const loanCandidates = candidates.filter((acc) => acc.account_type === "liability_loan");
  const sourceIsLiability = isLiabilityType(ctx.sourceAccountType);
  const sourceIsCard = ctx.sourceAccountType === "liability_credit_card";
  const ownerTokens =
    ctx.ownerNameTokens && ctx.ownerNameTokens.length > 0
      ? [...new Set(ctx.ownerNameTokens.map((t) => normalizeSmartText(t)).filter((t) => t.length >= 4))]
      : extractOwnerNameTokens(ctx.ownerDisplayNames ?? []);

  // 1. Advance fees -> strictly expense (finance_charges), NEVER transfer.
  if (ADVANCE_FEE_RE.test(norm)) {
    return {
      entryKind: "expense",
      categorySlug: "finance_charges",
      counterpartyAccountId: null,
      counterpartySuggested: false,
      candidateAccountIds: [],
      smartReason: "advance_fee",
      include: true,
      restructuringPairIndex: null,
    };
  }

  // Keep explicit GMF / interest / bank fee rows untouched.
  if (baseKind === "fee_or_tax" || BANK_FEE_OR_INTEREST_RE.test(norm)) {
    return {
      entryKind: baseKind,
      categorySlug: baseSlug,
      counterpartyAccountId: null,
      counterpartySuggested: false,
      candidateAccountIds: [],
      smartReason: null,
      include: true,
      restructuringPairIndex: null,
    };
  }

  // 2. Rule B: Cash Advances (Pasivo <-> Activo) -> ALWAYS transfer (never expense/income or card_payment).
  if (isCashAdvanceDescription(norm)) {
    const pool = sourceIsLiability ? assetCandidates : cardCandidates;
    let matched: SmartMatchingVaultAccount[] = [];

    // 2a. Explicit last4 in advance description
    const last4s = extractCandidateLast4s(norm);
    if (last4s.length > 0) {
      matched = pool.filter((acc) => {
        const s = accountLast4Set(acc);
        return last4s.some((d) => s.has(d));
      });
    }

    // 2b. Product / brand match (e.g. "disposicion de rappicard" -> RappiCard)
    if (matched.length === 0) {
      matched = matchAccountsByBrandAndKeywords(
        norm,
        pool,
        sourceIsLiability ? ["asset_bank", "asset_wallet"] : ["liability_credit_card"],
      );
    }

    // 2c. Natural RappiCard <-> RappiCuenta pairing for "avance digital"
    if (matched.length === 0 && sourceIsCard && /\bavance\s+digital\b/.test(norm)) {
      const sourceText = normalizeSmartText(`${ctx.sourceName ?? ""} ${ctx.sourceInstitution ?? ""}`);
      if (/\brappi\s*card\b/.test(sourceText)) {
        matched = assetCandidates.filter((acc) => accountBrandIds(acc).has("rappicuenta"));
      }
    }

    // 2d. Same-institution card pairing for bank-side "abono avance tarjeta credito"
    if (matched.length === 0 && !sourceIsLiability && ctx.sourceInstitution) {
      const srcInstNorm = normalizeSmartText(ctx.sourceInstitution);
      const srcBrands = INSTITUTION_BRANDS.filter((spec) =>
        spec.accountPatterns.some((re) => re.test(srcInstNorm)),
      ).map((spec) => spec.id);
      if (srcBrands.length > 0) {
        matched = cardCandidates.filter((acc) => {
          const ids = accountBrandIds(acc);
          return srcBrands.some((id) => ids.has(id));
        });
      }
    }

    const uniqueId = matched.length === 1 ? matched[0].id : null;
    return {
      entryKind: "transfer",
      categorySlug: "transfer",
      counterpartyAccountId: uniqueId,
      counterpartySuggested: uniqueId !== null,
      candidateAccountIds: matched.map((a) => a.id),
      smartReason: "cash_advance",
      include: true,
      restructuringPairIndex: null,
    };
  }

  // Helper to choose card_payment vs transfer for own-account matches
  const resolveOwnTransferKind = (
    matchedAccounts: readonly SmartMatchingVaultAccount[],
  ): "transfer" | "card_payment" => {
    if (sourceIsCard && row.amountMinor > 0) return "card_payment";
    if (
      !sourceIsLiability &&
      row.amountMinor < 0 &&
      matchedAccounts.length > 0 &&
      matchedAccounts.every((a) => a.account_type === "liability_credit_card")
    ) {
      return "card_payment";
    }
    return "transfer";
  };

  // 3. Rule A1: Explicit Card / Loan last4 match (with payment/transfer/product context)
  if (LAST4_CONTEXT_RE.test(norm) && !isRetailMerchantDescription(norm)) {
    const last4s = extractCandidateLast4s(norm);
    if (last4s.length > 0) {
      const mentionsLoan = /\b(?:cartera|prestamo|libre\s+destino|cuota\s+(?:de\s+)?credito|obligacion)\b/.test(norm);
      const mentionsCard = /\b(?:tarjeta|t\.?\s*c\.?|rappicard|guama)\b/.test(norm);
      const pool = sourceIsLiability
        ? assetCandidates
        : mentionsLoan && loanCandidates.length > 0
          ? loanCandidates
          : mentionsCard && cardCandidates.length > 0
            ? cardCandidates
            : liabilityCandidates.length > 0 && /\b(?:pago|cuota|abono)\b/.test(norm)
              ? [...liabilityCandidates, ...assetCandidates]
              : candidates;

      const byLast4 = pool.filter((acc) => {
        const s = accountLast4Set(acc);
        return last4s.some((d) => s.has(d));
      });
      // Prefer liability account if payment wording matched both a liability and an asset
      const narrowed =
        byLast4.length > 1 && !sourceIsLiability && /\b(?:pago|cuota|cartera|tarjeta)\b/.test(norm)
          ? byLast4.filter((a) => isLiabilityType(a.account_type))
          : byLast4;
      const finalMatches = narrowed.length > 0 ? narrowed : byLast4;

      if (finalMatches.length === 1) {
        const kind = resolveOwnTransferKind(finalMatches);
        return {
          entryKind: kind,
          categorySlug: kind,
          counterpartyAccountId: finalMatches[0].id,
          counterpartySuggested: true,
          candidateAccountIds: [finalMatches[0].id],
          smartReason: "own_last4",
          include: true,
          restructuringPairIndex: null,
        };
      }
      if (finalMatches.length > 1) {
        const kind = resolveOwnTransferKind(finalMatches);
        return {
          entryKind: kind,
          categorySlug: kind,
          counterpartyAccountId: null,
          counterpartySuggested: false,
          candidateAccountIds: finalMatches.map((a) => a.id),
          smartReason: "own_last4",
          include: true,
          restructuringPairIndex: null,
        };
      }
    }
  }

  // 4. Rule A3: Owner self-transfer match (P2P / Bre-B wording + >= 1 strong owner identity signal)
  if (P2P_WORDING_RE.test(norm) && !BLIND_TRANSFER_RE.test(norm)) {
    const ownerTokenMatches = countMatchedOwnerTokens(norm, ownerTokens);
    const keyMatchedAccounts = matchAccountsByOwnerKeyOrAlias(norm, sourceIsLiability ? assetCandidates : candidates);
    const brandMatchedAccounts = matchAccountsByBrandAndKeywords(
      norm,
      sourceIsLiability ? assetCandidates : candidates,
    );
    const hasOwnBankSuffix = /(?:-\s*|\b(?:a|de|desde|hacia)\s+)(?:bancolombia|nu\s+colombia|cuenta\s+nu|nequi|rappicuenta|rappicard|global\s*66|lulo|banco\s+de\s+bogota|davivienda|guama|dale)\b/.test(norm);

    const hasStrongOwnerSignal =
      ownerTokenMatches >= 2 ||
      keyMatchedAccounts.length > 0 ||
      (hasOwnBankSuffix && brandMatchedAccounts.length > 0);

    if (hasStrongOwnerSignal) {
      const matched =
        keyMatchedAccounts.length === 1
          ? keyMatchedAccounts
          : brandMatchedAccounts.length > 0
            ? brandMatchedAccounts
            : keyMatchedAccounts;
      const uniqueId = matched.length === 1 ? matched[0].id : null;
      const kind = resolveOwnTransferKind(matched);
      return {
        entryKind: kind,
        categorySlug: kind,
        counterpartyAccountId: uniqueId,
        counterpartySuggested: uniqueId !== null,
        candidateAccountIds: matched.map((a) => a.id),
        smartReason: "own_self_transfer",
        include: true,
        restructuringPairIndex: null,
      };
    }
  }

  // 5. Rule A2: Explicit Institution / Product keyword match (with payment/transfer intent)
  if (PAYMENT_OR_TRANSFER_INTENT_RE.test(norm) && !BLIND_TRANSFER_RE.test(norm)) {
    const prefersLiability =
      !sourceIsLiability &&
      row.amountMinor < 0 &&
      /\b(?:pago\s+tarjeta|pago\s+t\.?\s*c\.?|pago\s+de\s+rappicard|pagos?\s+rappipay|pago\s+cuota|pago\s+cartera|guama|rappicard|abono\s+tarjeta)\b/.test(norm);
    const prefersLoan =
      !sourceIsLiability &&
      /\b(?:cuota\s+cartera|pago\s+cartera|libre\s+destino|prestamo)\b/.test(norm);
    const pool = sourceIsLiability
      ? assetCandidates
      : prefersLoan
        ? loanCandidates.length > 0
          ? loanCandidates
          : liabilityCandidates
        : prefersLiability
          ? cardCandidates.length > 0
            ? cardCandidates
            : liabilityCandidates
          : candidates;

    const brandMatches = matchAccountsByBrandAndKeywords(
      norm,
      pool,
      prefersLoan
        ? ["liability_loan"]
        : prefersLiability
          ? ["liability_credit_card"]
          : sourceIsLiability
            ? ["asset_bank", "asset_wallet"]
            : undefined,
    );

    if (brandMatches.length > 0) {
      const uniqueId = brandMatches.length === 1 ? brandMatches[0].id : null;
      const kind = resolveOwnTransferKind(brandMatches);
      return {
        entryKind: kind,
        categorySlug: kind,
        counterpartyAccountId: uniqueId,
        counterpartySuggested: uniqueId !== null,
        candidateAccountIds: brandMatches.map((a) => a.id),
        smartReason: "own_institution",
        include: true,
        restructuringPairIndex: null,
      };
    }

    // Ambiguous own-institution card payment without bank name on a bank statement (e.g. "pago tarjeta de credito")
    if (
      !sourceIsLiability &&
      row.amountMinor < 0 &&
      /\b(?:pago\s+tarjeta(?:\s+de\s+credito)?|pago\s+t\.?\s*c\.?)\b/.test(norm) &&
      cardCandidates.length > 0
    ) {
      const srcInstNorm = normalizeSmartText(ctx.sourceInstitution ?? "");
      const sameBankCards = srcInstNorm
        ? cardCandidates.filter((c) => {
            const cInst = normalizeSmartText(c.institution_name ?? c.institution ?? "");
            return cInst === srcInstNorm || [...accountBrandIds(c)].some((id) =>
              INSTITUTION_BRANDS.find((s) => s.id === id)?.accountPatterns.some((re) => re.test(srcInstNorm)),
            );
          })
        : [];
      const ranked = sameBankCards.length > 0 ? sameBankCards : cardCandidates;
      const uniqueId = ranked.length === 1 ? ranked[0].id : null;
      return {
        entryKind: "card_payment",
        categorySlug: "card_payment",
        counterpartyAccountId: uniqueId,
        counterpartySuggested: uniqueId !== null,
        candidateAccountIds: ranked.map((a) => a.id),
        smartReason: "own_institution",
        include: true,
        restructuringPairIndex: null,
      };
    }
  }

  // 6. Validated cross-account ledger match (+/- 4 days) -> suggest that counterpart
  if (options?.ledgerMatchCounterpartyId && !options.ledgerMatchRecordedTogether) {
    const matchedAccount = candidates.find((a) => a.id === options.ledgerMatchCounterpartyId);
    if (matchedAccount) {
      const kind = resolveOwnTransferKind([matchedAccount]);
      return {
        entryKind: kind,
        categorySlug: kind,
        counterpartyAccountId: matchedAccount.id,
        counterpartySuggested: true,
        candidateAccountIds: [matchedAccount.id],
        smartReason: "ledger_match",
        include: true,
        restructuringPairIndex: null,
      };
    }
  }

  // 7. Blind bank transfer (no counterparty name, e.g. "transferencia cta suc virtual", "envio a otra llave", "pagos por pse" on card)
  if (BLIND_TRANSFER_RE.test(norm) || (sourceIsCard && baseKind === "card_payment")) {
    const kind: "transfer" | "card_payment" =
      sourceIsCard && row.amountMinor > 0 ? "card_payment" : "transfer";
    return {
      entryKind: kind,
      categorySlug: kind,
      counterpartyAccountId: null,
      counterpartySuggested: false,
      candidateAccountIds: [],
      smartReason: "blind_transfer",
      include: true,
      restructuringPairIndex: null,
    };
  }

  // 8. Rule C: Third-party P2P transfer -> route to expense/income (NEVER blocking transfer!),
  // so existing Recategorizer rules can automatically name & categorize family/friend movements.
  if (P2P_WORDING_RE.test(norm)) {
    const nextKind: ImportEntryKind = row.amountMinor > 0 ? "income" : "expense";
    return {
      entryKind: nextKind,
      categorySlug: nextKind === "income" ? "other_income" : "other",
      counterpartyAccountId: null,
      counterpartySuggested: false,
      candidateAccountIds: [],
      smartReason: "third_party_p2p",
      include: true,
      restructuringPairIndex: null,
    };
  }

  // Default: preserve adapter's classification
  return {
    entryKind: baseKind,
    categorySlug: baseSlug,
    counterpartyAccountId: null,
    counterpartySuggested: false,
    candidateAccountIds: [],
    smartReason: null,
    include: true,
    restructuringPairIndex: null,
  };
}

// ---------------------------------------------------------------------------
// Counterpart Dropdown Ranking & 1-Click Batch-Apply Helpers
// ---------------------------------------------------------------------------

export function rankCounterpartAccounts<T extends { id: string }>(
  accounts: readonly T[],
  candidateAccountIds?: readonly string[],
): T[] {
  if (!candidateAccountIds?.length) return [...accounts];
  const order = new Map(candidateAccountIds.map((id, idx) => [id, idx]));
  return [...accounts].sort((a, b) => {
    const rankA = order.get(a.id);
    const rankB = order.get(b.id);
    if (rankA !== undefined && rankB !== undefined) return rankA - rankB;
    if (rankA !== undefined) return -1;
    if (rankB !== undefined) return 1;
    return 0;
  });
}

export interface BatchApplyRowLike {
  index: number;
  description: string;
  rawDescription?: string;
  amountMinor: number;
  entryKind: ImportEntryKind;
  categorySlug: string;
  counterpartyAccountId: string | null;
  counterpartySuggested?: boolean;
  provisionalMatch?: unknown;
}

export function countMatchingCounterpartRows(
  rows: readonly BatchApplyRowLike[],
  sourceIndex: number,
  targetCounterpartyId: string,
): number {
  const source = rows.find((r) => r.index === sourceIndex);
  if (!source || !targetCounterpartyId) return 0;
  const key = normalizeDescriptionForBatchApply(source.rawDescription ?? source.description);
  if (!key) return 0;
  const sourcePositive = source.amountMinor > 0;
  return rows.filter(
    (r) =>
      r.index !== sourceIndex &&
      !r.provisionalMatch &&
      (r.amountMinor > 0) === sourcePositive &&
      normalizeDescriptionForBatchApply(r.rawDescription ?? r.description) === key &&
      r.counterpartyAccountId !== targetCounterpartyId,
  ).length;
}

export function applyCounterpartToMatchingRows<T extends BatchApplyRowLike>(
  rows: readonly T[],
  sourceIndex: number,
  counterpartyAccountId: string,
  nextKind: "transfer" | "card_payment",
): T[] {
  const source = rows.find((r) => r.index === sourceIndex);
  if (!source || !counterpartyAccountId) return [...rows];
  const key = normalizeDescriptionForBatchApply(source.rawDescription ?? source.description);
  if (!key) return [...rows];
  const sourcePositive = source.amountMinor > 0;
  return rows.map((r) => {
    if (r.index === sourceIndex) return r;
    if (r.provisionalMatch) return r;
    if ((r.amountMinor > 0) !== sourcePositive) return r;
    if (normalizeDescriptionForBatchApply(r.rawDescription ?? r.description) !== key) return r;
    return {
      ...r,
      entryKind: nextKind,
      categorySlug: nextKind,
      counterpartyAccountId,
      counterpartySuggested: false,
    };
  });
}
