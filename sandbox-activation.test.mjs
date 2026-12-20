import { test } from "node:test";
import assert from "node:assert/strict";
import { createSandboxActivation, isPaidSandboxCheckout, sandboxConfig } from "./dist/sandbox-activation.js";
import { createPostgresRuntime } from "./dist/postgres-runtime.js";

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

test("both staging domains use the public site for email verification and checkout", async (t) => {
  const preview = "https://scribelog-git-staging-sunday012s-projects.vercel.app";
  const publicStaging = "https://scribelog-staging.vercel.app";
  const production = "https://scribelog-one.vercel.app";
  for (const [configured, canonical] of [[preview, publicStaging], [publicStaging, publicStaging], [production, production]]) {
    const runtime = createPostgresRuntime({ ...env, BETTER_AUTH_URL: configured,
      DATABASE_URL: "postgresql://localhost/scribelog_fixture", BETTER_AUTH_SECRET: "fixture-secret-for-auth-origin-test" });
    t.after(() => runtime.pool.end());
    assert.equal(runtime.origin, canonical);
    assert.equal(runtime.auth.options.baseURL, canonical);
    assert.deepEqual(runtime.trustedOrigins, configured === production ? [production] : [preview, publicStaging]);
  }
});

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

function fixture(onboarding = false) {
  const table = onboarding ? "app_sandbox_onboarding" : "app_sandbox_activation";
  const calls = [];
  let order = null;
  let workspaces = 0;
  let verification = { ...checkout };
  let actualPayment = { ...payment };
  let responseCheckoutUrl = "https://sandbox-checkout.bachs.io/c/fixture";
  const rows = (item) => ({ rows: item ? [{ ...item }] : [] });
  const pool = {
    async query(sql, values) {
      if (sql.startsWith("insert into " + table)) order ??= {
        id: "order-fixture", user_id: values[0], email: values[1], church_name: onboarding ? null : values[2], product: values[onboarding ? 2 : 3],
        amount: values[onboarding ? 3 : 4], checkout_id: null, checkout_url: null, workspace_id: null, code_expires_at: null,
      };
      else if (sql.startsWith("select *")) return rows(order?.user_id === values[0] && order);
      else if (onboarding && sql.includes("set code_expires_at=coalesce")) {
        if (order?.id === values[0] && order?.checkout_id === values[1]) {
          order.code_expires_at ??= new Date(Date.now() + 60_000);
          return rows(order);
        }
        return rows(null);
      } else if (sql.startsWith("update " + table)) {
        if (order && !order.checkout_id) Object.assign(order, { checkout_id: values[0], checkout_url: values[1] });
      } else if (sql.startsWith("delete from " + table)) order = null;
      else throw Error(sql);
      return rows(null);
    },
    async connect() {
      return { release() {}, async query(sql, values) {
        if (["begin", "commit", "rollback"].includes(sql)) return rows(null);
        if (sql.startsWith("select *")) return rows(!onboarding || (order?.user_id === values[0] && order?.email === values[1]) ? order : null);
        if (sql.startsWith("insert into app_workspace ")) {
          assert.deepEqual(values, ["Grace Chapel"]);
          workspaces++;
          return rows({ id: "workspace-fixture" });
        }
        if (sql.startsWith("insert into app_workspace_member")) assert.deepEqual(values, ["workspace-fixture", buyer.id]);
        else if (sql.startsWith("update " + table)) { order.workspace_id = values[0]; if (onboarding) order.responsibilities = values[1]; }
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
      assert.equal(body.success_url, origin + (onboarding ? "/login?sandbox_return=1" : "/workspace-invitations"));
      assert.equal(body.billing_currency, "NGN");
      return Response.json({ checkout_id: "chk_fixture", checkout_url: responseCheckoutUrl, reference: body.reference });
    }
    return Response.json(url.includes("/payments/") ? actualPayment : verification);
  };
  return { service: createSandboxActivation(pool, config, request, "fixture-staging-secret-that-never-ships"), calls, count: () => workspaces,
    checkout(patch) { verification = { ...checkout, ...patch }; }, payment(patch) { actualPayment = { ...payment, ...patch }; },
    url(value) { responseCheckoutUrl = value; }, expireCode() { order.code_expires_at = new Date(0); }, responsibilities: () => order?.responsibilities };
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


test("paid onboarding gives an account-bound code, not a workspace, until redeemed", async () => {
  const f = fixture(true);
  await assert.rejects(f.service.onboardingCode(buyer), says(/start/i));
  await assert.rejects(f.service.startOnboarding({...buyer,emailVerified:false}), says(/verify/i));
  assert.equal((await f.service.startOnboarding(buyer)).checkoutUrl, "https://sandbox-checkout.bachs.io/c/fixture");
  f.checkout({payment_status:"processing"});
  await assert.rejects(f.service.onboardingCode(buyer), says(/confirmed/i));
  f.checkout({}); f.payment({amount_paid:"99.00"});
  await assert.rejects(f.service.onboardingCode(buyer), says(/confirmed/i));
  f.payment({});
  const {code} = await f.service.onboardingCode(buyer);
  assert.match(code, /^[a-f0-9]{32}$/);
  assert.equal((await f.service.onboardingCode(buyer)).code, code);
  assert.equal(f.count(), 0);
  await assert.rejects(f.service.verifyOnboardingCode({...buyer,id:"another-account"},code), says(/invalid/i));
  await assert.rejects(f.service.redeemOnboardingCode({...buyer,id:"another-account"},code,"Grace Chapel"), says(/invalid/i));
  await assert.rejects(f.service.verifyOnboardingCode(buyer,"0".repeat(32)), says(/invalid/i));
  assert.deepEqual(await f.service.verifyOnboardingCode(buyer,code.toUpperCase()), {valid:true});
  await assert.rejects(f.service.redeemOnboardingCode(buyer,code,"Grace Chapel",["not a role"]), says(/responsibilities/i));
  assert.deepEqual(await f.service.redeemOnboardingCode(buyer,code,"Grace Chapel",["Administration","Finance"]), {workspaceId:"workspace-fixture"});
  assert.deepEqual(await f.service.redeemOnboardingCode(buyer,code,"Do not create twice"), {workspaceId:"workspace-fixture"});
  assert.deepEqual(f.responsibilities(), ["Administration","Finance"]);
  assert.deepEqual(await f.service.onboardingCode(buyer), {workspaceId:"workspace-fixture"});
  assert.equal(f.count(), 1);
});

test("expired onboarding code cannot be verified or redeemed", async () => {
  const f = fixture(true);
  await f.service.startOnboarding(buyer);
  const {code} = await f.service.onboardingCode(buyer);
  f.expireCode();
  await assert.rejects(f.service.verifyOnboardingCode(buyer,code), says(/expired/i));
  await assert.rejects(f.service.redeemOnboardingCode(buyer,code,"Grace Chapel"), says(/expired/i));
  assert.equal(f.count(), 0);
});

test("comma-separated test emails are normalized and each needs verification", async () => {
  const settings = sandboxConfig({ ...env, BACHS_SANDBOX_TEST_EMAILS: " Tester@EXAMPLE.org , second@example.org, tester@example.org " }, origin);
  assert.deepEqual([...settings.testEmails], ["tester@example.org", "second@example.org"]);
  const noPool = { query: async () => { throw Error("Allowed tester reached the database."); } };
  const forbiddenRequest = async () => { throw Error("Should not call Bachs."); };
  const service = createSandboxActivation(noPool, settings, forbiddenRequest, "fixture-secret-for-tests-only");
  const second = { id: "second-tester", email: "Second@Example.org", emailVerified: true };
  assert.equal(service.config(buyer).enabled, true);
  assert.deepEqual(service.config(second), { enabled: true, codeOnboarding: true, amount: "100.00", currency: "NGN" });
  assert.equal(service.config({ ...second, emailVerified: false }).enabled, false);
  assert.equal(service.config({ ...second, email: "other@example.org" }).enabled, false);
  await assert.rejects(service.startOnboarding(second), /Allowed tester reached the database/);
  await assert.rejects(service.startOnboarding({ ...second, emailVerified: false }), says(/verify/i));
  await assert.rejects(service.startOnboarding({ ...second, email: "other@example.org" }), says(/restricted/i));
  for (const list of ["", ",  ,", "tester@example.org,invalid", "*@example.org", "test@phone.scribelog.invalid"]) {
    assert.throws(() => sandboxConfig({ ...env, BACHS_SANDBOX_TEST_EMAIL: "", BACHS_SANDBOX_TEST_EMAILS: list }, origin));
  }
});

test("open sandbox checkout is limited to verified email accounts on the staging origin", async () => {
  const previewOrigin = "https://scribelog-git-staging-sunday012s-projects.vercel.app";
  const openEnv = { ...env, BACHS_SANDBOX_TEST_EMAIL: "", BACHS_SANDBOX_ALLOW_ANY_VERIFIED_EMAIL: "true" };
  const settings = sandboxConfig(openEnv, previewOrigin);
  assert.equal(sandboxConfig({ ...openEnv, SCRIBELOG_ENABLE_SANDBOX_ACTIVATION: "false" }, previewOrigin), null);
  assert.equal(sandboxConfig(openEnv, "https://scribelog-staging.vercel.app").allowVerifiedTesters, true);
  assert.throws(() => sandboxConfig(openEnv, "https://scribelog-staging.vercel.app.example.org"));
  assert.throws(() => sandboxConfig(openEnv, "https://scribelog-one.vercel.app"));
  assert.throws(() => sandboxConfig(openEnv, "https://scribelog-git-staging-sunday012s-projects.vercel.app.example.org"));
  assert.throws(() => sandboxConfig({ ...openEnv, BACHS_SANDBOX_API_KEY: "sk_live_fake" }, previewOrigin));
  const prodAllowlist = sandboxConfig({ ...env, BACHS_SANDBOX_ALLOW_ANY_VERIFIED_EMAIL: "true" }, "https://scribelog-one.vercel.app");
  assert.equal(prodAllowlist.allowVerifiedTesters, false);

  const noPool = { query: async () => { throw Error("Verified tester reached checkout."); } };
  const service = createSandboxActivation(noPool, settings, fetch, "fixture-secret");
  const anonymousPhone = { ...buyer, email: "tester@phone.scribelog.invalid" };
  const newTester = { ...buyer, id: "new-test-account", email: "new-tester@example.org" };
  assert.equal(service.config(newTester).enabled, true);
  assert.equal(service.config({ ...newTester, emailVerified: false }).enabled, false);
  assert.equal(service.config(anonymousPhone).enabled, false);
  await assert.rejects(service.startOnboarding(newTester), /Verified tester reached checkout/);
  await assert.rejects(service.startOnboarding({ ...newTester, emailVerified: false }), says(/verify/i));
  await assert.rejects(service.startOnboarding(anonymousPhone), says(/verify/i));
});
