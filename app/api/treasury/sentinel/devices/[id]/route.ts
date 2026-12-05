import { ownerAal2ErrorResponse, requireOwnerAal2 } from "@/lib/server-auth";
import { isUuid, sentinelFailure, sentinelResponse } from "@/lib/treasury/sentinel/http";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const { id } = await params;
  if (!isUuid(id)) return sentinelFailure("invalid_device", 400);
  const { data, error } = await auth.db.rpc("treasury_sentinel_revoke_device", { p_device_id: id });
  return error ? sentinelFailure("unavailable", 503) : sentinelResponse({ revoked: data === true });
}
