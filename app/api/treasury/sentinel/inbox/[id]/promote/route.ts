import { ownerAal2ErrorResponse, requireOwnerAal2 } from "@/lib/server-auth";
import { isUuid, parseJsonObject, readBoundedBody, reviewRpcResponse, sentinelFailure } from "@/lib/treasury/sentinel/http";
import { readPromotion } from "@/lib/treasury/sentinel/promotion";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const { id } = await params;
  const payload = readPromotion(parseJsonObject(await readBoundedBody(request, 4096)));
  if (!isUuid(id) || !payload) return sentinelFailure("invalid_review", 400);
  const { data, error } = await auth.db.rpc("treasury_sentinel_promote_with_alias", { p_inbox_id: id, p_payload: payload });
  return reviewRpcResponse(data, error);
}
