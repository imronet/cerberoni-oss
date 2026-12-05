import { ownerAal2ErrorResponse, requireOwnerAal2 } from "@/lib/server-auth";
import { isUuid, reviewRpcResponse, sentinelFailure } from "@/lib/treasury/sentinel/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const auth = await requireOwnerAal2(request);
  if (!auth.ok) return ownerAal2ErrorResponse(auth);
  const { id } = await params;
  if (!isUuid(id)) return sentinelFailure("invalid_review", 400);
  const { data, error } = await auth.db.rpc("treasury_sentinel_dismiss", { p_inbox_id: id });
  return reviewRpcResponse(data, error);
}
