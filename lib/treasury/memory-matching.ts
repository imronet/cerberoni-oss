// Pure deterministic Sentinel Smart Matching engine for The Treasury -> The Memory.
// Compares an incoming Sentinel alert (or ledger candidate) against unpaid commitment_occurrences
// using normalized merchant/keyword similarity, integer amount proximity (with fx_tolerance_bps),
// and an inclusive +/-10-day window around due_date. Zero LLMs, zero floats in amount bounds.

import type { TreasuryCurrency } from "./ledger.ts";
import type { CommitmentKind, OccurrenceStatus } from "./memory.ts";

export const MEMORY_MATCH_DATE_WINDOW_DAYS = 10;
export const DEFAULT_ESTIMATED_TOLERANCE_BPS = 2500; // 25% for variable/estimated utilities
export const DEFAULT_FIXED_COP_TOLERANCE_BPS = 200; // 2% minor rounding tolerance for fixed COP

export interface MemoryMatchCandidate {
  commitment_id: string;
  commitment_name: string;
  kind: CommitmentKind;
  occurrence_id: string;
  due_date: string;
  expected_amount_minor: number;
  currency: TreasuryCurrency;
  status: OccurrenceStatus;
  fx_tolerance_bps: number;
  match_keywords: string | null;
  category_slug?: string | null;
  default_account_id?: string | null;
}

export interface SmartMatchInput {
  merchant_or_desc: string | null;
  amount_minor: number | null;
  currency: TreasuryCurrency | null;
  booking_date: string | null;
  direction?: "debit" | "credit" | "unknown";
}

export interface SmartMatchResult {
  commitment_id: string;
  commitment_name: string;
  occurrence_id: string;
  due_date: string;
  score: number;
  date_delta_days: number;
  merchant_score: number;
  amount_matched: boolean;
  reasons: ("keyword" | "name" | "amount" | "date")[];
}

const STOP_WORDS = new Set([
  "pago",
  "compra",
  "cobro",
  "factura",
  "suscripcion",
  "mensual",
  "debito",
  "automatico",
  "recurrente",
  "servicio",
  "pos",
  "dlo",
  "com",
  "sas",
  "ltda",
  "col",
  "bogota",
  "medellin",
  "the",
  "and",
  "for",
  "inc",
  "llc",
]);

export function normalizeMatchText(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function tokenize(raw: string | null | undefined): string[] {
  const norm = normalizeMatchText(raw);
  if (!norm) return [];
  return norm
    .split(/\s+/)
    .filter((tok) => tok.length >= 2 && !/^\d+$/.test(tok) && !STOP_WORDS.has(tok));
}

function parseIsoDateUtcDays(isoDate: string | null | undefined): number | null {
  if (!isoDate) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const ms = Date.UTC(year, month - 1, day);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return Math.floor(ms / 86_400_000);
}

/**
 * Pure BigInt integer tolerance check:
 * |actual - expected| * 10000 <= expected * toleranceBps
 */
export function isWithinToleranceBps(
  actualMinor: number,
  expectedMinor: number,
  toleranceBps: number,
): boolean {
  if (
    !Number.isSafeInteger(actualMinor) ||
    !Number.isSafeInteger(expectedMinor) ||
    !Number.isSafeInteger(toleranceBps) ||
    actualMinor <= 0 ||
    expectedMinor <= 0 ||
    toleranceBps < 0
  ) {
    return false;
  }
  const actual = BigInt(actualMinor);
  const expected = BigInt(expectedMinor);
  const diff = actual >= expected ? actual - expected : expected - actual;
  return diff * 10000n <= expected * BigInt(toleranceBps);
}

function computeMerchantScore(
  alertText: string,
  candidate: MemoryMatchCandidate,
): { score: number; matchedBy: "keyword" | "name" | null } {
  const alertNorm = normalizeMatchText(alertText);
  if (!alertNorm) return { score: 0, matchedBy: null };
  const alertTokens = new Set(tokenize(alertText));

  // 1. Explicit comma/pipe/semicolon-separated keywords get highest priority.
  if (candidate.match_keywords) {
    const keywordPhrases = candidate.match_keywords
      .split(/[,;|]+/)
      .map((phrase) => normalizeMatchText(phrase))
      .filter((phrase) => phrase.length >= 2);

    for (const phrase of keywordPhrases) {
      if (alertNorm.includes(phrase)) {
        return { score: 100, matchedBy: "keyword" };
      }
      const kwTokens = tokenize(phrase);
      if (kwTokens.length > 0 && kwTokens.every((t) => alertTokens.has(t))) {
        return { score: 90, matchedBy: "keyword" };
      }
    }
  }

  // 2. Normalized commitment name substring or token overlap.
  const nameNorm = normalizeMatchText(candidate.commitment_name);
  if (nameNorm.length >= 3 && alertNorm.includes(nameNorm)) {
    return { score: 85, matchedBy: "name" };
  }

  const nameTokens = tokenize(candidate.commitment_name);
  if (nameTokens.length === 0 || alertTokens.size === 0) {
    return { score: 0, matchedBy: null };
  }

  let matchedCount = 0;
  for (const tok of nameTokens) {
    if (alertTokens.has(tok)) {
      matchedCount += 1;
      continue;
    }
    // Prefix fuzzy match for bank-truncated merchant codes (e.g. "NETFL" vs "NETFLIX" or "SPOTIF" vs "SPOTIFY").
    if (tok.length >= 4) {
      for (const aTok of alertTokens) {
        if (aTok.length >= 4 && (aTok.startsWith(tok) || tok.startsWith(aTok))) {
          matchedCount += 1;
          break;
        }
      }
    }
  }

  if (matchedCount === 0) return { score: 0, matchedBy: null };

  // Integer percentage overlap (0..80)
  const ratio = Math.round((matchedCount * 80) / nameTokens.length);
  return { score: ratio, matchedBy: ratio >= 40 ? "name" : null };
}

export function matchAlertToPendingOccurrence(
  input: SmartMatchInput,
  candidates: readonly MemoryMatchCandidate[],
): SmartMatchResult | null {
  if (input.direction === "credit") return null;

  const alertDays = parseIsoDateUtcDays(input.booking_date);
  if (alertDays === null) return null;

  const alertText = input.merchant_or_desc ?? "";
  let best: SmartMatchResult | null = null;

  for (const candidate of candidates) {
    if (candidate.status !== "pending") continue;

    const dueDays = parseIsoDateUtcDays(candidate.due_date);
    if (dueDays === null) continue;

    const dateDelta = Math.abs(alertDays - dueDays);
    if (dateDelta > MEMORY_MATCH_DATE_WINDOW_DAYS) continue;

    const merchant = computeMerchantScore(alertText, candidate);
    if (merchant.score < 40 || !merchant.matchedBy) continue;

    // Currency & amount proximity evaluation
    const sameCurrency = !input.currency || input.currency === candidate.currency;
    const isCrossFxCopEstimate =
      input.currency === "COP" && (candidate.currency === "USD" || candidate.currency === "EUR");

    if (!sameCurrency && !isCrossFxCopEstimate) continue;

    let amountMatched = false;
    let amountScore = 0;

    if (input.amount_minor !== null && input.amount_minor > 0) {
      if (sameCurrency) {
        const effectiveBps =
          candidate.currency !== "COP"
            ? Math.max(candidate.fx_tolerance_bps, 0)
            : candidate.kind === "estimated"
              ? Math.max(candidate.fx_tolerance_bps, DEFAULT_ESTIMATED_TOLERANCE_BPS)
              : Math.max(candidate.fx_tolerance_bps, DEFAULT_FIXED_COP_TOLERANCE_BPS);

        if (!isWithinToleranceBps(input.amount_minor, candidate.expected_amount_minor, effectiveBps)) {
          continue;
        }
        amountMatched = true;
        amountScore = input.amount_minor === candidate.expected_amount_minor ? 40 : 28;
      } else if (isCrossFxCopEstimate) {
        // Cross-currency COP alert matching a USD/EUR subscription relies on strong keyword/name + date proximity.
        if (merchant.score < 70) continue;
        amountMatched = false;
        amountScore = 10;
      }
    } else if (merchant.score < 70) {
      continue;
    }

    const dateScore = (MEMORY_MATCH_DATE_WINDOW_DAYS - dateDelta) * 2; // 0..20
    const totalScore = merchant.score + amountScore + dateScore;

    const reasons: ("keyword" | "name" | "amount" | "date")[] = [merchant.matchedBy, "date"];
    if (amountMatched) reasons.push("amount");

    if (
      !best ||
      totalScore > best.score ||
      (totalScore === best.score && dateDelta < best.date_delta_days)
    ) {
      best = {
        commitment_id: candidate.commitment_id,
        commitment_name: candidate.commitment_name,
        occurrence_id: candidate.occurrence_id,
        due_date: candidate.due_date,
        score: totalScore,
        date_delta_days: dateDelta,
        merchant_score: merchant.score,
        amount_matched: amountMatched,
        reasons,
      };
    }
  }

  return best;
}
