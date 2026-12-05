import { createHash, randomBytes } from "node:crypto";
import { ownerAal2ErrorResponse, requireOwnerAal2 } from "@/lib/server-auth";
import { parseJsonObject, readBoundedBody, sentinelFailure, sentinelResponse } from "@/lib/treasury/sentinel/http";

export async function GET(request: Request) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const { data, error } = await auth.db.rpc("treasury_sentinel_devices");
  return error ? sentinelFailure("unavailable", 503) : sentinelResponse({ devices: data });
}

export async function POST(request: Request) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const input = parseJsonObject(await readBoundedBody(request, 1024));
  const label = typeof input?.label === "string" ? input.label.trim() : "";
  if (!label || Array.from(label).length > 80 || /[\p{Cc}]/u.test(label)) return sentinelFailure("invalid_device", 400);
  const token = "cerb_sent_" + randomBytes(16).toString("hex");
  const { data, error } = await auth.db.rpc("treasury_sentinel_create_device", {
    p_label: label,
    p_token_hash: createHash("sha256").update(token).digest("hex"),
    p_token_prefix: token.slice(0, 12),
  });
  return error ? sentinelFailure("unavailable", 503) : sentinelResponse({ device: data, token }, 201);
}
