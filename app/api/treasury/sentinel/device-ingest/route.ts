import { createClient } from "@supabase/supabase-js";
import { ingestSentinelDevice } from "@/lib/treasury/sentinel/device-ingest";

export const runtime = "nodejs";

export async function POST(request: Request) {
  return ingestSentinelDevice(request, async (tokenHash, alert) => {
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
    const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
    if (!url || !key) return null;
    const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
    const { data, error } = await db.rpc("treasury_sentinel_device_ingest_with_card", {
      p_token_hash: tokenHash,
      p_payload: alert,
    });
    return error || typeof data !== "string" ? null : data;
  });
}
