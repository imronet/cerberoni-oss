import { ownerAal2ErrorResponse, requireOwnerAal2 } from "@/lib/server-auth";
import { sentinelFailure, sentinelResponse } from "@/lib/treasury/sentinel/http";

export async function GET(request: Request) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const offset = new URL(request.url).searchParams.get("offset") ?? "0";
  if (!/^\d{1,9}$/.test(offset)) return sentinelFailure("invalid_offset", 400);
  const { data, error } = await auth.db.rpc("treasury_sentinel_inbox", { p_offset: Number(offset) });
  return error ? sentinelFailure("unavailable", 503) : sentinelResponse(data);
}
