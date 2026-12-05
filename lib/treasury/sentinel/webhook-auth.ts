import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { ParsedAlert, SentinelEmail } from "./email-parsers.ts";

export function verifySentinelSignature(
  secret: string | undefined,
  timestamp: string | null,
  signature: string | null,
  rawBody: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): "ok" | "unauthorized" | "unconfigured" {
  if (!secret?.trim()) return "unconfigured";
  const hex = signature?.match(/^sha256=([\da-f]{64})$/i)?.[1];
  if (!timestamp || !/^\d{1,12}$/.test(timestamp) || !hex || Math.abs(Number(timestamp) - nowSeconds) > 300) {
    return "unauthorized";
  }
  const expected = createHmac("sha256", secret).update(timestamp + "." + rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(hex, "hex")) ? "ok" : "unauthorized";
}

export function emailEventHash(email: SentinelEmail, alert: ParsedAlert): string {
  const messageId = email.messageId?.trim().replace(/^<|>$/g, "");
  const fields = messageId ? ["message-id", messageId] : [
    "fallback", email.sender.trim().toLowerCase(), alert.occurred_at ?? alert.booking_date ?? email.date?.trim() ?? null,
    alert.amount_minor, alert.currency, alert.merchant_or_desc?.trim().toLowerCase() ?? null,
    alert.parse_status === "needs_review" ? alert.raw_summary_sanitized : null,
  ];
  return createHash("sha256").update(JSON.stringify(["email_worker", ...fields])).digest("hex");
}
