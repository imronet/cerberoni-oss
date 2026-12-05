import test from "node:test";
import assert from "node:assert/strict";
import {
  isStepUpRequiredError,
  isValidTotpCode,
  normalizeTotpCode,
  resolveMfaPhase,
  safeTotpQr,
} from "../lib/mfa.ts";

test("normalizeTotpCode and isValidTotpCode accept 6-digit codes with optional separators", () => {
  assert.equal(normalizeTotpCode(" 123 456 "), "123456");
  assert.equal(normalizeTotpCode("123-456"), "123456");
  assert.equal(isValidTotpCode("123456"), true);
  assert.equal(isValidTotpCode("123 456"), true);
  assert.equal(isValidTotpCode("12345"), false);
  assert.equal(isValidTotpCode("1234567"), false);
  assert.equal(isValidTotpCode("12a456"), false);
});

test("resolveMfaPhase enforces verified factor presence alongside AAL2", () => {
  assert.equal(resolveMfaPhase("aal1", 0), "enroll");
  assert.equal(resolveMfaPhase("aal2", 0), "enroll");
  assert.equal(resolveMfaPhase("aal1", 1), "challenge");
  assert.equal(resolveMfaPhase(null, 1), "challenge");
  assert.equal(resolveMfaPhase("aal2", 1), "verified");
});

test("safeTotpQr permits only SVG data URIs", () => {
  const valid = "data:image/svg+xml;utf-8,<svg></svg>";
  assert.equal(safeTotpQr(valid), valid);
  assert.equal(safeTotpQr("https://example.com/qr.svg"), null);
  assert.equal(safeTotpQr("javascript:alert(1)"), null);
  assert.equal(safeTotpQr(null), null);
});

test("isStepUpRequiredError matches PT428 SQL precondition error", () => {
  assert.equal(isStepUpRequiredError({ code: "PT428", message: "Verificación en dos pasos requerida" }), true);
  assert.equal(isStepUpRequiredError({ code: "42501" }), false);
  assert.equal(isStepUpRequiredError(null), false);
});
