import { createClient } from "@supabase/supabase-js";
import { isOtpAlert, matchDroppedAlert } from "@/lib/treasury/sentinel/anti-otp";
import { parseSentinelEmail, type SentinelEmail } from "@/lib/treasury/sentinel/email-parsers";
import { parseJsonObject, readBoundedBody, sentinelFailure, sentinelResponse } from "@/lib/treasury/sentinel/http";
import { emailEventHash, verifySentinelSignature } from "@/lib/treasury/sentinel/webhook-auth";
import { plainAlertText } from "@/workers/treasury-email-sentinel/src/alert-text";

export const runtime = "nodejs";

function readEmail(input: Record<string, unknown> | null): SentinelEmail | null {
  if (!input) return null;
  const { sender, subject, body, messageId, date } = input;
  if (typeof sender !== "string" || !sender.trim() || sender.length > 320 ||
      typeof subject !== "string" || Array.from(subject).length > 500 ||
      typeof body !== "string" || Array.from(body).length > 4000 ||
      (messageId !== undefined && (typeof messageId !== "string" || messageId.length > 998)) ||
      (date !== undefined && (typeof date !== "string" || date.length > 128))) return null;
  if (!subject.trim() && !body.trim()) return null;
  return { sender, subject, body, messageId, date };
}

export async function POST(request: Request) {
  const secret = process.env.TREASURY_SENTINEL_EMAIL_HMAC_SECRET;
  if (!secret?.trim()) return sentinelFailure("unavailable", 503);
  const raw = await readBoundedBody(request, 32_768);
  if (raw === null) return sentinelFailure("invalid_request", 400);
  const signature = verifySentinelSignature(secret, request.headers.get("X-Sentinel-Timestamp"),
    request.headers.get("X-Sentinel-Signature"), raw);
  if (signature !== "ok") return sentinelFailure("unauthorized", 401);

  const email = readEmail(parseJsonObject(raw));
  if (!email) return sentinelFailure("invalid_request", 400);
  const plainCombined = plainAlertText(email.subject) + "\n" + plainAlertText(email.body);
  if (isOtpAlert(plainCombined)) {
    return sentinelResponse({ accepted: false, reason: "filtered_otp" });
  }
  const dropped = matchDroppedAlert(plainCombined);
  if (dropped) {
    return sentinelResponse({ accepted: false, reason: dropped });
  }
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return sentinelFailure("unavailable", 503);

  try {
    const alert = parseSentinelEmail(email);
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc("treasury_ingest_quarantine", {
      p_payload: { ...alert, source_channel: "email_worker", source_event_hash: emailEventHash(email, alert) },
    });
    if (error || typeof data?.inserted !== "boolean") return sentinelFailure("unavailable", 503);
    return sentinelResponse({ accepted: true, inserted: data.inserted });
  } catch {
    return sentinelFailure("unavailable", 503);
  }
}
