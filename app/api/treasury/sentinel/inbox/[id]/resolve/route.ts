import { ownerAal2ErrorResponse, requireOwnerAal2 } from "@/lib/server-auth";
import { isUuid, parseJsonObject, readBoundedBody, reviewRpcResponse, sentinelFailure } from "@/lib/treasury/sentinel/http";
import { isDuplicateResolution } from "@/lib/treasury/sentinel/types";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const { id } = await params;
  const action = parseJsonObject(await readBoundedBody(request, 1024))?.action;
  if (!isUuid(id) || !isDuplicateResolution(action)) return sentinelFailure("invalid_review", 400);
  const { data, error } = await auth.db.rpc("treasury_sentinel_resolve_duplicate", {
    p_inbox_id: id,
    p_action: action,
  });
  return reviewRpcResponse(data, error);
}
