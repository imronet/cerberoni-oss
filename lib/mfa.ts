export type MfaPhase = "verified" | "challenge" | "enroll";

export type MfaFactorSummary = {
  id: string;
  friendlyName: string | null;
  status: "verified" | "unverified";
  createdAt: string;
};

export const TOTP_CODE_LENGTH = 6;

export function normalizeTotpCode(value: string): string {
  return value.replace(/[\s-]+/g, "").trim();
}

export function isValidTotpCode(value: string): boolean {
  return /^\d{6}$/.test(normalizeTotpCode(value));
}

// Require both an active verified factor and an AAL2 session before unlocking Inner Sanctum UI.
export function resolveMfaPhase(currentLevel: string | null | undefined, verifiedFactorsCount: number): MfaPhase {
  if (!Number.isInteger(verifiedFactorsCount) || verifiedFactorsCount <= 0) return "enroll";
  return currentLevel === "aal2" ? "verified" : "challenge";
}

export function safeTotpQr(value: unknown): string | null {
  return typeof value === "string" && value.startsWith("data:image/svg+xml") ? value : null;
}

export function isStepUpRequiredError(error: { code?: string | null; message?: string | null } | null | undefined): boolean {
  return error?.code === "PT428";
}
