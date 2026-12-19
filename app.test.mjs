import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "./app.mjs";

const origin = "https://scribelog.example";
const code = "SL-0123456789ABCDEF0123456789ABCDEF";

function fixture({ valid = true, confirmed = true } = {}) {
  const calls = [];
  const handle = createApp({
    frontendOrigin: origin,
    supabase: {
      async getUser() {
        return { ok: true, data: { id: "verified-user", email_confirmed_at: confirmed ? "2026-12-15" : null } };
      },
      async rpc(name, payload) {
        calls.push({ name, payload });
        return { ok: true, data: name === "verify_activation_code" ? valid : "church-001" };
      },
    },
  });
  return {
    calls,
    request: (path, body, extra = {}) => handle({
      path, method: "POST", origin, ip: "test", readBody: async () => body, ...extra,
    }),
  };
}

test("verifies the code against its purchase email", async () => {
  const { request, calls } = fixture({ valid: false });
  const result = await request("/activation/verify", { code: code.toLowerCase(), email: "Buyer@Church.org " });
  assert.deepEqual(result.body, { valid: false });
  assert.deepEqual(calls, [{ name: "verify_activation_code", payload: { p_code: code, p_email: "buyer@church.org" } }]);
});

test("redemption requires a confirmed account", async () => {
  const { request, calls } = fixture({ confirmed: false });
  const input = { code, name: "Grace Church" };
  assert.equal((await request("/activation/redeem", input)).status, 401);
  assert.equal((await request("/activation/redeem", input, { authorization: "Bearer access-token" })).status, 401);
  assert.deepEqual(calls, []);
});

test("redemption ignores caller-supplied user and role", async () => {
  const { request, calls } = fixture();
  const result = await request("/activation/redeem", { code, name: "Grace Church", userId: "other-user", role: "admin" }, { authorization: "Bearer access-token" });
  assert.deepEqual(result.body, { workspaceCode: "church-001" });
  assert.deepEqual(calls, [{ name: "activate_church_workspace", payload: { p_user: "verified-user", p_code: code, p_name: "Grace Church" } }]);
});

test("limits repeated requests and rejects unrelated browser origins", async () => {
  const { request } = fixture();
  assert.equal((await request("/activation/verify", {}, { origin: "https://other.example" })).status, 403);
  for (let index = 0; index < 30; index++) await request("/activation/verify", {});
  assert.equal((await request("/activation/verify", {})).status, 429);
});
