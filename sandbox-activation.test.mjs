import { test } from "node:test";
import assert from "node:assert/strict";
import { createSandboxActivation, isPaidSandboxCheckout, sandboxConfig } from "./dist/sandbox-activation.js";

const origin = "https://test.scribelog.example";
const env = { SCRIBELOG_ENABLE_SANDBOX_ACTIVATION: "true", BACHS_SANDBOX_API_KEY: "sk_sandbox_fixture",
  BACHS_SANDBOX_PRODUCT_ID: "prod_fixture", BACHS_SANDBOX_TEST_AMOUNT: "100.00", BACHS_SANDBOX_TEST_EMAIL: "tester@example.org" };
const buyer = { id: "test-user", email: "tester@example.org", emailVerified: true };
const config = sandboxConfig(env, origin);
const says = (pattern) => (error) => pattern.test(error.getResponse?.()?.error ?? error.message);
const checkout = { checkout_id: "chk_fixture", reference: "order-fixture", amount: "100.00", currency: "NGN",
  status: "completed", payment_status: "succeeded", recurring: null, charge: { payment_id: "ch_fixture" } };
const payment = { payment_id: "ch_fixture", checkout_id: "chk_fixture", status: "succeeded", currency: "NGN",
  amount_paid: "100.00", amount_remaining: "0.00" };

test("flag defaults off and rejects live keys or missing tester", () => {
  assert.equal(sandboxConfig({}, origin), null);
  assert.throws(() => sandboxConfig({ ...env, BACHS_SANDBOX_API_KEY: "sk_live_fake" }, origin));
  assert.throws(() => sandboxConfig({ ...env, BACHS_SANDBOX_TEST_EMAIL: "" }, origin));
  assert.throws(() => sandboxConfig({ ...env, BACHS_SANDBOX_TEST_AMOUNT: "0" }, origin));
});

test("checkout must match stored ID, reference, amount, currency and paid state", () => {
  const order = { checkout_id: "chk_fixture", id: "order-fixture", amount: "100" };
  assert(isPaidSandboxCheckout(checkout, order));
  for (const patch of [{ checkout_id: "chk_wrong" }, { reference: "wrong" }, { amount: "99.99" },
    { currency: "USD" }, { status: "open" }, { payment_status: "processing" }, { recurring: {} }]) {
    assert.equal(isPaidSandboxCheckout({ ...checkout, ...patch }, order), false);
  }
});

function fixture() {
  const calls = [];
  let order = null;
  let workspaces = 0;
  let verification = { ...checkout };
  let actualPayment = { ...payment };
  let responseCheckoutUrl = "https://sandbox-checkout.bachs.io/c/fixture";
  const rows = (item) => ({ rows: item ? [{ ...item }] : [] });
  const pool = {
    async query(sql, values) {
      if (sql.startsWith("insert into app_sandbox_activation")) order ??= {
        id: "order-fixture", user_id: values[0], email: values[1], church_name: values[2], product: values[3],
        amount: values[4], checkout_id: null, checkout_url: null, workspace_id: null,
      };
      else if (sql.startsWith("select *")) return rows(order?.user_id === values[0] && order);
      else if (sql.startsWith("update app_sandbox_activation")) {
        if (order && !order.checkout_id) Object.assign(order, { checkout_id: values[0], checkout_url: values[1] });
      } else if (sql.startsWith("delete from app_sandbox_activation")) order = null;
      else throw Error(sql);
      return rows(null);
    },
    async connect() {
      return { release() {}, async query(sql, values) {
        if (["begin", "commit", "rollback"].includes(sql)) return rows(null);
        if (sql.startsWith("select *")) return rows(order);
        if (sql.startsWith("insert into app_workspace ")) {
          assert.deepEqual(values, ["Grace Chapel"]);
          workspaces++;
          return rows({ id: "workspace-fixture" });
        }
        if (sql.startsWith("insert into app_workspace_member")) assert.deepEqual(values, ["workspace-fixture", buyer.id]);
        else if (sql.startsWith("update app_sandbox_activation")) order.workspace_id = values[0];
        else throw Error(sql);
        return rows(null);
      } };
    },
  };
  const request = async (url, options) => {
    assert.equal(new URL(url).origin, "https://sandbox-api.bachs.io");
    assert.equal(options.headers.Authorization, "Bearer sk_sandbox_fixture");
    calls.push(options.method);
    if (options.method === "POST") {
      assert.equal(options.headers["Idempotency-Key"], "order-fixture");
      const body = JSON.parse(options.body);
      assert.equal(body.reference, "order-fixture");
      assert.equal(body.customer.email, buyer.email);
      assert.deepEqual(body.product_cart, [{ product_id: "prod_fixture" }]);
      assert.equal(body.success_url, origin + "/workspace-invitations");
      assert.equal(body.billing_currency, "NGN");
      return Response.json({ checkout_id: "chk_fixture", checkout_url: responseCheckoutUrl, reference: body.reference });
    }
    return Response.json(url.includes("/payments/") ? actualPayment : verification);
  };
  return { service: createSandboxActivation(pool, config, request), calls, count: () => workspaces,
    checkout(patch) { verification = { ...checkout, ...patch }; }, payment(patch) { actualPayment = { ...payment, ...patch }; },
    url(value) { responseCheckoutUrl = value; } };
}

test("verified allowlisted user only; no requests for anybody else", async () => {
  const f = fixture();
  assert.equal(f.service.config({ ...buyer, email: "other@example.org" }).enabled, false);
  await assert.rejects(f.service.start({ ...buyer, emailVerified: false }, "Grace Chapel"), says(/verify/i));
  await assert.rejects(f.service.start({ ...buyer, email: "other@example.org" }, "Grace Chapel"), says(/restricted/i));
  await assert.rejects(f.service.start(buyer, "a"), says(/church name/i));
  assert.deepEqual(f.calls, []);
});

test("retries reuse checkout; confirmed payment makes exactly one workspace", async () => {
  const f = fixture();
  assert.equal((await f.service.start(buyer, "Grace Chapel")).checkoutUrl, "https://sandbox-checkout.bachs.io/c/fixture");
  assert.equal((await f.service.start(buyer, "Another name")).checkoutUrl, "https://sandbox-checkout.bachs.io/c/fixture");
  assert.deepEqual(f.calls, ["POST"]);
  await assert.rejects(f.service.finish({ ...buyer, id: "other-user" }), says(/no sandbox checkout/i));
  f.checkout({ payment_status: "processing" });
  await assert.rejects(f.service.finish(buyer), says(/confirmed/i));
  f.checkout({});
  f.payment({ amount_paid: "99.00" });
  await assert.rejects(f.service.finish(buyer), says(/confirmed/i));
  assert.equal(f.count(), 0);
  f.payment({});
  assert.equal((await f.service.finish(buyer)).workspaceId, "workspace-fixture");
  assert.equal((await f.service.finish(buyer)).workspaceId, "workspace-fixture");
  assert.equal((await f.service.start(buyer, "Grace Chapel")).workspaceId, "workspace-fixture");
  assert.equal(f.count(), 1);
});

test("reject foreign checkout redirects; an expired checkout can be restarted", async () => {
  const f = fixture();
  f.url("https://checkout.bachs.io/c/fixture");
  await assert.rejects(f.service.start(buyer, "Grace Chapel"), says(/unexpected checkout/i));
  f.url("https://evil.test/c/fixture");
  await assert.rejects(f.service.start(buyer, "Grace Chapel"), says(/unexpected checkout/i));
  f.url("https://sandbox-checkout.bachs.io/c/fixture");
  assert((await f.service.start(buyer, "Grace Chapel")).checkoutUrl);
  f.checkout({ status: "expired" });
  await assert.rejects(f.service.finish(buyer), says(/expired or was cancelled/i));
  assert((await f.service.start(buyer, "Grace Chapel")).checkoutUrl);
  assert.equal(f.count(), 0);
});
