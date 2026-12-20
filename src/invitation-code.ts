import { randomBytes } from "node:crypto";

const alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
const readable = /^SL(?:[- ]?[2-9A-HJ-NP-Z]{6}){4}$/i;
const legacy = /^[0-9a-f]{64}$/i;

export function generateInvitationCode() {
  // The 32-character alphabet makes each masked byte an unbiased 5-bit draw.
  const groups = randomBytes(24);
  let code = "SL";
  for (let index = 0; index < groups.length; index++) {
    if (index % 6 === 0) code += "-";
    code += alphabet[groups[index] & 31];
  }
  return code;
}

export function normalizeInvitationCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const code = raw.trim();
  if (legacy.test(code)) return code.toLowerCase();
  if (!readable.test(code)) return null;
  return code.toUpperCase().replace(/[- ]/g, "");
}
