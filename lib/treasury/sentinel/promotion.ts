import { TREASURY_EXPENSE_CATEGORIES, TREASURY_INCOME_CATEGORIES } from "../ledger.ts";
import { parseStatementDate } from "../importers/parse-utils.ts";
import { isUuid } from "./http.ts";

export function readPromotion(input: Record<string, unknown> | null) {
  if (!input) return null;
  const {
    amount_minor,
    booking_date,
    account_id,
    entry_kind,
    direction,
    category_slug,
    counter_account_id,
    confirm_fx_estimate,
    remember_card,
    memory_occurrence_id,
  } = input;
  if (confirm_fx_estimate !== undefined && typeof confirm_fx_estimate !== "boolean") return null;
  if (remember_card !== undefined && typeof remember_card !== "boolean") return null;
  if (memory_occurrence_id !== undefined && memory_occurrence_id !== null && !isUuid(memory_occurrence_id)) return null;
  const description = typeof input.description === "string" ? input.description.trim() : "";
  if (typeof amount_minor !== "number" || !Number.isSafeInteger(amount_minor) || amount_minor <= 0 ||
      typeof booking_date !== "string" || parseStatementDate(booking_date) !== booking_date ||
      !isUuid(account_id) || !description || Array.from(description).length > 240 || /[\p{Cc}]/u.test(description)) return null;
  if (direction !== "debit" && direction !== "credit") return null;

  if (entry_kind === "transfer" || entry_kind === "card_payment") {
    if (!isUuid(counter_account_id) || counter_account_id.toLowerCase() === account_id.toLowerCase() || category_slug != null) return null;
  } else if (entry_kind === "expense" || entry_kind === "income") {
    const categories = entry_kind === "income" ? TREASURY_INCOME_CATEGORIES : TREASURY_EXPENSE_CATEGORIES;
    if (!categories.some(({ slug }) => slug === category_slug) || counter_account_id != null ||
        direction !== (entry_kind === "income" ? "credit" : "debit")) return null;
  } else {
    return null;
  }

  return {
    amount_minor,
    booking_date,
    account_id,
    entry_kind,
    direction,
    category_slug,
    counter_account_id,
    description,
    ...(confirm_fx_estimate !== undefined ? { confirm_fx_estimate } : {}),
    ...(remember_card !== undefined ? { remember_card } : {}),
    ...(typeof memory_occurrence_id === "string" ? { memory_occurrence_id } : {}),
  };
}
