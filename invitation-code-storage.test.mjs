import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { invitationCodeStorage } from "./dist/invitation-code-storage.js";

test("stored invitation codes can be opened only with their original key and workspace context", () => {
  const secret = randomBytes(32).toString("hex");
  const storage = invitationCodeStorage(secret);
  const workspace = "8c812ad7-a9d4-4e89-b43f-46dd254ed1af";
  const code = "SL-7KM4Q2-R8TX5N-BH6W3P-C9JY4Z";
  const hash = randomBytes(32);
  const sealed = storage.seal(code, workspace, hash);
  assert.equal(invitationCodeStorage(secret).open(sealed, workspace, hash), code);
  assert.equal(storage.open(sealed, workspace, randomBytes(32)), null);
  assert.equal(storage.open(sealed, "d40c80a3-ce5e-471c-aeed-6164860aca89", hash), null);
  assert.equal(invitationCodeStorage(randomBytes(32).toString("hex")).open(sealed, workspace, hash), null);
  assert.notDeepEqual(storage.seal(code, workspace, hash), sealed);
});
