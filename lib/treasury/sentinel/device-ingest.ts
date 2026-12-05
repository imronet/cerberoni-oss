import { createHash } from "node:crypto";
import { parseStatementDate } from "../importers/parse-utils.ts";
import { toMinorUnits } from "../ledger.ts";
import { plainAlertText } from "../../../workers/treasury-email-sentinel/src/alert-text.ts";
import { isOtpAlert, matchDroppedAlert, type DroppedAlertReason } from "./anti-otp.ts";
import { bogotaDate, type ParsedAlert } from "./email-parsers.ts";
import { parseJsonObject, readBoundedBody, sentinelFailure, sentinelResponse } from "./http.ts";
import { parseSentinelPush, sentinelInstitution } from "./push-parsers.ts";
import { cardIdentityText } from "../card-aliases.ts";

export type DeviceSource = "ios_wallet" | "ios_push" | "ios_sms";
type DeviceFilterReason = "filtered_otp" | DroppedAlertReason;
type DeviceAlert = ParsedAlert & {
  source_kind: DeviceSource;
  source_event_hash: string;
  wallet_card_name?: string | null;
  account_product_hint?: string | null;
};
type DeviceRpc = (tokenHash: string, alert: DeviceAlert | null) => Promise<string | null>;

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

function boundedText(value: unknown, limit: number, multiline = false): value is string {
  return typeof value === "string" && Array.from(value).length <= limit &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value) &&
    (multiline || !/[\r\n\t]/.test(value));
}

function readTimestamp(value: unknown): string | null {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
      parseStatementDate(value.slice(0, 10)) !== value.slice(0, 10)) return null;
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? new Date(instant).toISOString() : null;
}

function readWallet(input: Record<string, unknown>, occurred_at: string): ParsedAlert | null {
  const { amount, currency, card_name, account_hint } = input;
  if (!boundedText(input.merchant, 240) ||
      (card_name !== undefined && !boundedText(card_name, 120)) ||
      (account_hint !== undefined && !boundedText(account_hint, 120)) ||
      (currency !== "COP" && currency !== "USD" && currency !== "EUR")) return null;
  const hint = String(account_hint ?? "").trim() || String(card_name ?? "").trim();
  const merchant = plainAlertText(input.merchant).replace(/\s+/g, " ").trim();
  if (!merchant || !hint || (typeof amount !== "string" && typeof amount !== "number") ||
      !/^\d{1,14}(?:\.\d{1,2})?$/.test(String(amount))) return null;
  let amount_minor: number;
  try {
    amount_minor = toMinorUnits(String(amount));
  } catch {
    return null;
  }
  if (amount_minor <= 0) return null;
  return {
    institution_hint: sentinelInstitution(hint) ?? sentinelInstitution(String(card_name ?? "")),
    account_hint_last4: hint.match(/(?:^|[^\d])(\d{4})\s*$/)?.[1] ?? null,
    direction: "debit",
    amount_minor,
    currency,
    occurred_at,
    booking_date: bogotaDate.format(new Date(occurred_at)),
    merchant_or_desc: merchant,
    raw_summary_sanitized: "",
    parse_status: "parsed",
  };
}

function readDevicePayload(input: Record<string, unknown> | null, tokenHash: string):
  { alert: DeviceAlert | null; filterReason: DeviceFilterReason | null } {
  const invalid = { alert: null, filterReason: null };
  if (!input) return invalid;
  const { source, external_event_id } = input;
  const occurred_at = readTimestamp(input.occurred_at);
  if (!occurred_at || (source !== "ios_wallet" && source !== "ios_push" && source !== "ios_sms") ||
      (external_event_id !== undefined && (!boundedText(external_event_id, 256) || !external_event_id.trim()))) return invalid;

  let alert: ParsedAlert | null;
  if (source === "ios_wallet") {
    alert = readWallet(input, occurred_at);
  } else if (source === "ios_push") {
    const { app_name, title, body } = input;
    if (!boundedText(app_name, 120) || !app_name.trim() ||
        !boundedText(title, 500) || !boundedText(body, 4000, true) ||
        (!title.trim() && !body.trim())) return invalid;
    const combined = plainAlertText(title) + "\n" + plainAlertText(body);
    if (isOtpAlert(combined)) return { alert: null, filterReason: "filtered_otp" };
    const dropped = matchDroppedAlert(combined);
    if (dropped) return { alert: null, filterReason: dropped };
    alert = parseSentinelPush({ app_name, title, body, occurred_at });
  } else {
    // ios_sms: supports iOS Shortcuts SMS automations where sender/title/app_name are optional.
    const { sender, app_name, title, body } = input;
    if (!boundedText(body, 4000, true) || !body.trim() ||
        (sender !== undefined && !boundedText(sender, 120)) ||
        (app_name !== undefined && !boundedText(app_name, 120)) ||
        (title !== undefined && !boundedText(title, 500))) return invalid;
    const safeTitle = typeof title === "string" ? title : "";
    const safeSender = (typeof app_name === "string" && app_name.trim()) ||
      (typeof sender === "string" && sender.trim()) || "";
    const combined = plainAlertText(safeTitle) + "\n" + plainAlertText(body);
    if (isOtpAlert(combined)) return { alert: null, filterReason: "filtered_otp" };
    const dropped = matchDroppedAlert(combined);
    if (dropped) return { alert: null, filterReason: dropped };
    alert = parseSentinelPush({ app_name: safeSender, title: safeTitle, body, occurred_at });
  }
  if (!alert) return invalid;
  const event = external_event_id === undefined
    ? ["fallback", alert, input.app_name ?? input.sender ?? null, input.account_hint ?? input.card_name ?? null]
    : ["external", external_event_id.trim()];
  return {
    alert: {
      ...alert,
      source_kind: source,
      source_event_hash: sha256(JSON.stringify([tokenHash, source, ...event])),
      ...(source === "ios_wallet" ? {
        wallet_card_name: cardIdentityText(input.card_name),
        account_product_hint: cardIdentityText(input.account_hint),
      } : {}),
    },
    filterReason: null,
  };
}

export async function ingestSentinelDevice(request: Request, write: DeviceRpc): Promise<Response> {
  const token = request.headers.get("Authorization")?.match(/^Bearer (cerb_sent_[0-9a-f]{32})$/i)?.[1];
  if (!token) return sentinelFailure("unauthorized", 401);
  try {
    const tokenHash = sha256(token);
    const { alert, filterReason } = readDevicePayload(parseJsonObject(await readBoundedBody(request, 32_768)), tokenHash);
    const result = await write(tokenHash, alert);
    if (result === "unauthorized") return sentinelFailure("unauthorized", 401);
    if (result === "rate_limited") return sentinelFailure("rate_limited", 429);
    if (result === "no_payload") return filterReason
      ? sentinelResponse({ accepted: false, reason: filterReason })
      : sentinelFailure("invalid_request", 400);
    return result === "accepted"
      ? sentinelResponse({ accepted: true })
      : sentinelFailure("unavailable", 503);
  } catch {
    return sentinelFailure("unavailable", 503);
  }
}
