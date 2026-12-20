import assert from "node:assert/strict";
import test from "node:test";
import { generateInvitationCode, normalizeInvitationCode } from "./dist/invitation-code.js";

test("new invitation codes are random, grouped, and omit easily confused characters", () => {
  const codes = Array.from({ length: 100 }, generateInvitationCode);
  assert.equal(new Set(codes).size, codes.length);
  for (const code of codes) {
    assert.match(code, /^SL(?:-[2-9A-HJ-NP-Z]{6}){4}$/);
    const compact = code.replaceAll("-", "");
    assert.equal(normalizeInvitationCode(code), compact);
    assert.equal(normalizeInvitationCode(` ${code.toLowerCase().replaceAll("-", " ")} `), compact);
    assert.equal(normalizeInvitationCode(compact.toLowerCase()), compact);
  }
});

test("old codes still normalize to their original digest inputs; malformed codes are rejected", () => {
  const legacy = "a1".repeat(32);
  assert.equal(normalizeInvitationCode(legacy), legacy);
  assert.equal(normalizeInvitationCode(legacy.toUpperCase()), legacy);
  for (const malformed of [null, 1, "", legacy.slice(1), "FAC-FCT-HQ-01", "SL-23456O-ABCDEF-GHJKLM-NPQRST", "SL-234567-ABCDEF-GHJKLM-NPQRS", "SL-234567-ABCDEF-GHJKLM-NPQRST!"]) {
    assert.equal(normalizeInvitationCode(malformed), null);
  }
});
