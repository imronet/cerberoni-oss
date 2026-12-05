import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { readAccess, type Access } from "./access";

export function readBearerToken(request: Request): string | null {
  return request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1] ?? null;
}

export function createUserSupabaseClient(token: string): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY;
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
}

export async function loadUserAccess(db: SupabaseClient): Promise<Access | null> {
  const { data, error } = await db.rpc("my_access");
  if (error) return null;
  try {
    return readAccess(data);
  } catch {
    return null;
  }
}

export type AuthenticatedUserResult =
  | { ok: true; db: SupabaseClient; userId: string; token: string }
  | { ok: false; status: 401 | 503 };

// Verify bearer JWT via Supabase Auth before checking permissions so expired tokens return 401, not 403.
export async function authenticateUser(request: Request): Promise<AuthenticatedUserResult> {
  const token = readBearerToken(request);
  if (!token) return { ok: false, status: 401 };
  const db = createUserSupabaseClient(token);
  if (!db) return { ok: false, status: 503 };
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) return { ok: false, status: 401 };
  return { ok: true, db, userId: data.user.id, token };
}

export type OwnerAal2FailureCode =
  | "unauthenticated"
  | "forbidden"
  | "aal2_required"
  | "misconfigured"
  | "verification_unavailable";

export type OwnerAal2Result =
  | { ok: true; db: SupabaseClient; userId: string; access: Access }
  | { ok: false; status: 401 | 403 | 500 | 503; code: OwnerAal2FailureCode; error: string };

// Strict backend guard for The Inner Sanctum / The Treasury Route Handlers.
// Verifies JWT signature via Supabase Auth, owner role via my_access(), and AAL2 via SQL RPC.
export async function requireOwnerAal2(request: Request): Promise<OwnerAal2Result> {
  const token = readBearerToken(request);
  if (!token) {
    return { ok: false, status: 401, code: "unauthenticated", error: "Authentication required." };
  }

  const db = createUserSupabaseClient(token);
  if (!db) {
    return { ok: false, status: 500, code: "misconfigured", error: "Supabase configuration is missing." };
  }

  const { data: userData, error: userError } = await db.auth.getUser(token);
  if (userError || !userData.user) {
    return { ok: false, status: 401, code: "unauthenticated", error: "Invalid or expired session." };
  }

  const access = await loadUserAccess(db);
  if (!access || !access.allowed || !access.is_admin) {
    return { ok: false, status: 403, code: "forbidden", error: "Owner access required." };
  }

  const { error: aalError } = await db.rpc("treasury_check_aal2");
  if (aalError) {
    if (aalError.code === "PT428" || aalError.message?.includes("TREASURY_AAL2_REQUIRED")) {
      return { ok: false, status: 403, code: "aal2_required", error: "Two-factor verification (AAL2) is required." };
    }
    if (aalError.code === "42501" || aalError.message?.includes("TREASURY_FORBIDDEN")) {
      return { ok: false, status: 403, code: "forbidden", error: "Owner access required." };
    }
    // Fail closed if migration is pending or RPC errored unexpectedly.
    return { ok: false, status: 503, code: "verification_unavailable", error: "Unable to verify AAL2 session." };
  }

  return { ok: true, db, userId: userData.user.id, access };
}

export function ownerAal2ErrorResponse(result: Extract<OwnerAal2Result, { ok: false }>): NextResponse {
  return NextResponse.json(
    { error: result.error, code: result.code },
    { status: result.status, headers: { "Cache-Control": "no-store" } },
  );
}
