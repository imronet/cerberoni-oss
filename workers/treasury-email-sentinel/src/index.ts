import PostalMime from "postal-mime";
import { limitAlertText, plainAlertText } from "./alert-text.ts";
import { matchDroppedAlert, matchOtpRule } from "./anti-otp.ts";

interface Env {
  CERBERONI_WEBHOOK_URL: string;
  SENTINEL_HMAC_SECRET: string;
}

const encoder = new TextEncoder();
// Allow full HTML bank emails with embedded base64 logos or attachments (up to 10 MB)
// so attachments/HTML are stripped safely before bounding forwarded plain text to 4,000 chars.
export const maxRawMessageBytes = 10 * 1024 * 1024;
const maxDiagnosticBytes = 2048;
const webhookErrorCodes = new Set(["invalid_request", "unauthorized", "unavailable"]);
const webhookStatuses = new Set(["ingested", "duplicate", "filtered_otp", "dropped_declined", "dropped_non_transactional"]);

async function readWebhookDiagnostic(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (!reader) return {};
  try {
    if (!/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? "")) return {};
    const decoder = new TextDecoder();
    let bytes = 0;
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxDiagnosticBytes) return {};
      text += decoder.decode(value, { stream: true });
    }
    const json: unknown = JSON.parse(text + decoder.decode());
    return json && typeof json === "object" && !Array.isArray(json) ? json as Record<string, unknown> : {};
  } catch {
    return {};
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function deliveryStatus(json: Record<string, unknown>): string {
  if (typeof json.status === "string" && webhookStatuses.has(json.status)) return json.status;
  if (json.accepted === false && typeof json.reason === "string" && webhookStatuses.has(json.reason)) return json.reason;
  if (json.accepted === true && typeof json.inserted === "boolean") return json.inserted ? "ingested" : "duplicate";
  return "unknown";
}

async function signPayload(secret: string, timestamp: string, raw: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(timestamp + "." + raw));
  return "sha256=" + Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export default {
  async email(message, env): Promise<void> {
    if (!env.SENTINEL_HMAC_SECRET?.trim()) {
      console.error({ outcome: "missing_secret" });
      throw new Error("Sentinel email routing failed: missing_secret.");
    }
    if (!env.CERBERONI_WEBHOOK_URL?.trim()) {
      console.error({ outcome: "missing_webhook_url" });
      throw new Error("Sentinel email routing failed: missing_webhook_url.");
    }
    const url = URL.parse(env.CERBERONI_WEBHOOK_URL);
    if (!url || url.protocol !== "https:" || url.username || url.password) {
      console.error({ outcome: "invalid_webhook_url" });
      throw new Error("Sentinel email routing failed: invalid_webhook_url.");
    }
    if (message.rawSize > maxRawMessageBytes) {
      console.log({ outcome: "dropped_oversized" });
      return;
    }

    // Parse MIME and immediately drop attachments and HTML/base64 bloat before filtering.
    let sender: string;
    let subject: string;
    let body: string;
    let messageId: string | undefined;
    let date: string | undefined;
    try {
      const parsed = await PostalMime.parse(message.raw, {
        maxNestingDepth: 12,
        maxPartCount: 40,
        maxHeadersSize: 64 * 1024,
        forceRfc822Attachments: true,
      });
      parsed.attachments.length = 0;
      sender = (parsed.from?.address ?? message.from).slice(0, 320);
      subject = plainAlertText(parsed.subject ?? "");
      const textPart = parsed.text?.trim() ? plainAlertText(parsed.text) : "";
      const htmlPart = parsed.html ? plainAlertText(parsed.html) : "";
      body = textPart || htmlPart;
      messageId = parsed.messageId?.trim().slice(0, 998);
      date = parsed.date?.slice(0, 128);
    } catch {
      console.error({ outcome: "dropped_invalid_mime" });
      return;
    }
    if (!subject && !body) {
      console.log({ outcome: "dropped_empty" });
      return;
    }

    const combined = subject + "\n" + body;
    const rule = matchOtpRule(combined);
    if (rule) {
      console.log({ outcome: "dropped_otp", rule });
      return;
    }
    const dropped = matchDroppedAlert(combined);
    if (dropped) {
      console.log({ outcome: dropped });
      return;
    }

    const raw = JSON.stringify({
      sender, subject: limitAlertText(subject, 500), body: limitAlertText(body, 4000), messageId, date,
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    let signature: string;
    try {
      signature = await signPayload(env.SENTINEL_HMAC_SECRET, timestamp, raw);
    } catch {
      console.error({ outcome: "webhook_signing_error" });
      throw new Error("Sentinel webhook delivery failed during signing.");
    }

    let response: Response;
    const signal = AbortSignal.timeout(8_000);
    try {
      response = await fetch(url, {
        method: "POST",
        // Keep the redirect status without sending the signed payload to a new destination.
        redirect: "manual",
        headers: {
          "Content-Type": "application/json",
          "X-Sentinel-Timestamp": timestamp,
          "X-Sentinel-Signature": signature,
        },
        body: raw,
        signal,
      });
    } catch (error) {
      // Runtime messages can include the destination or other request details.
      const name = signal.aborted ? "TimeoutError" : error instanceof TypeError ? "TypeError" : "Error";
      const message = signal.aborted ? "Webhook request timed out." : "Webhook fetch failed.";
      console.error({ outcome: "webhook_network_error", name, message });
      throw new Error("Sentinel webhook delivery failed during fetch: " + message);
    }

    const json = await readWebhookDiagnostic(response);
    if (!response.ok) {
      const { error, code } = json;
      console.error({
        outcome: "webhook_http_error",
        httpStatus: response.status,
        ...(typeof error === "string" && webhookErrorCodes.has(error) ? { error } : {}),
        ...(typeof code === "string" && webhookErrorCodes.has(code) ? { code } : {}),
      });
      throw new Error(`Sentinel webhook delivery failed with HTTP ${response.status}.`);
    }
    console.log({ outcome: "delivered", httpStatus: response.status, status: deliveryStatus(json) });
  },
} satisfies ExportedHandler<Env>;
