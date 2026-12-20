import { createHmac, timingSafeEqual } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { InvitationError } from "./invitations.js";

const sandbox = "https://sandbox-api.bachs.io";
export const publicStagingOrigin = "https://scribelog-staging.vercel.app";
export const stagingOrigins: readonly string[] = [
  "https://scribelog-git-staging-sunday012s-projects.vercel.app",
  publicStagingOrigin,
];
type User = { id: string; email: string; emailVerified: boolean };
type Config = { key: string; product: string; amount: string; origin: string; testEmails: ReadonlySet<string>; allowVerifiedTesters: boolean };
type Order = { id: string; user_id: string; email: string; church_name: string; product: string;
  amount: string; checkout_id: string | null; checkout_url: string | null; workspace_id: string | null };

type OnboardingOrder = Omit<Order, "church_name"> & { code_expires_at: Date | null };
const responsibilityOptions = new Set(["Church leadership", "Administration", "Finance", "Membership", "Ministry", "Property & assets"]);

function minor(value: unknown) {
  if (typeof value !== "string" || !/^\d{1,9}(\.\d{1,2})?$/.test(value)) return null;
  const [units, decimal = ""] = value.split(".");
  return Number(units) * 100 + Number(decimal.padEnd(2, "0"));
}

export function sandboxConfig(env: NodeJS.ProcessEnv, origin: string): Config | null {
  if (env.SCRIBELOG_ENABLE_SANDBOX_ACTIVATION !== "true") return null;
  const key = env.BACHS_SANDBOX_API_KEY;
  const product = env.BACHS_SANDBOX_PRODUCT_ID;
  const amount = env.BACHS_SANDBOX_TEST_AMOUNT;
  const allowVerifiedTesters = env.BACHS_SANDBOX_ALLOW_ANY_VERIFIED_EMAIL === "true" && stagingOrigins.includes(origin);
  const emails = [env.BACHS_SANDBOX_TEST_EMAIL ?? "", ...(env.BACHS_SANDBOX_TEST_EMAILS ?? "").split(",")].map((email) => email.trim().toLowerCase()).filter(Boolean);
  const testEmails = new Set(emails);
  if ((!allowVerifiedTesters && !testEmails.size) || testEmails.size > 50 || [...testEmails].some((email) => email.length > 254 || !/^[^\s@*,]+@[^\s@*,]+\.[^\s@*,]+$/.test(email) || email.endsWith("@phone.scribelog.invalid")) || !key?.startsWith("sk_sandbox_") || !product || !/^prod_[A-Za-z0-9_-]+$/.test(product)
    || !amount || !(Number(minor(amount)) > 0)) throw new Error("Set the Bachs sandbox key, one-time NGN test product, matching test amount, and either an approved tester email or open testing on the staging origin.");
  return { key, product, amount, origin, testEmails, allowVerifiedTesters };
}

export function isPaidSandboxCheckout(details: Record<string, unknown>, order: Pick<Order, "id" | "checkout_id" | "amount">) {
  return details.checkout_id === order.checkout_id && details.reference === order.id
    && details.status === "completed" && details.payment_status === "succeeded"
    && details.currency === "NGN" && minor(details.amount) === minor(order.amount)
    && details.recurring == null;
}

export function createSandboxActivation(pool: Pool, config: Config | null, request = fetch, codeSecret?: string) {
  const enabled = Boolean(config);
  function isTestAccount(user: User, settings: Config) {
    const email = user.email.trim().toLowerCase();
    return user.emailVerified && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
      && !email.endsWith("@phone.scribelog.invalid")
      && (settings.allowVerifiedTesters || settings.testEmails.has(email));
  }

  function requireBuyer(user: User) {
    if (!config) throw new InvitationError(503, "Sandbox checkout is not configured.");
    if (!user.emailVerified || /@phone\.scribelog\.invalid$/i.test(user.email)) {
      throw new InvitationError(403, "Verify an email address before starting sandbox checkout.");
    }
    if (!isTestAccount(user, config)) throw new InvitationError(403, "Sandbox checkout is restricted to the configured test accounts.");
    return config;
  }

  async function bachs(path: string, settings: Config, body?: object, id?: string): Promise<Record<string, unknown>> {
    try {
      const response = await request(sandbox + path, {
        method: body ? "POST" : "GET", redirect: "error",
        headers: { Authorization: `Bearer ${settings.key}`, Accept: "application/json",
          ...(body ? { "Content-Type": "application/json", "Idempotency-Key": id! } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw new Error("Bachs request failed");
      return await response.json() as Record<string, unknown>;
    } catch {
      throw new InvitationError(502, "Bachs sandbox is unavailable. Try again shortly.");
    }
  }

  async function current(user: User): Promise<Order | undefined> {
    const { rows: [order] } = await pool.query<Order>("select * from app_sandbox_activation where user_id=$1", [user.id]);
    return order;
  }

  function onboardingBuyer(user: User) {
    const settings = requireBuyer(user);
    if (!codeSecret) throw new InvitationError(503, "Sandbox onboarding is not configured.");
    return settings;
  }

  async function onboardingOrder(user: User, db?: PoolClient) {
    const query = "select * from app_sandbox_onboarding where user_id=$1 and email=$2" + (db ? " for update" : "");
    const values = [user.id, user.email.toLowerCase()];
    const { rows: [order] } = db ? await db.query<OnboardingOrder>(query, values) : await pool.query<OnboardingOrder>(query, values);
    return order;
  }

  function activationCode(order: OnboardingOrder) {
    // Recoverable by the verified payer; no plaintext code is stored.
    return createHmac("sha256", codeSecret!).update(JSON.stringify(["scribelog-sandbox-onboarding-v1", order.id, order.user_id, order.email, order.checkout_id])).digest("hex").slice(0, 32);
  }

  const invalidCode = () => new InvitationError(400, "That activation code is invalid or expired.");

  function checkCode(order: OnboardingOrder | undefined, input: unknown, allowConsumed = false): asserts order is OnboardingOrder {
    const code = typeof input === "string" ? input.trim().toLowerCase() : "";
    if (!order?.checkout_id || !order.code_expires_at || !/^[a-f0-9]{32}$/.test(code)
      || !timingSafeEqual(Buffer.from(code, "hex"), Buffer.from(activationCode(order), "hex"))
      || (order.workspace_id ? !allowConsumed : order.code_expires_at.getTime() <= Date.now())) throw invalidCode();
  }

  return {
    async startOnboarding(user: User) {
      const settings = onboardingBuyer(user);
      await pool.query("insert into app_sandbox_onboarding(user_id,email,product,amount) values ($1,$2,$3,$4) on conflict (user_id) do nothing", [user.id,user.email.toLowerCase(),settings.product,settings.amount]);
      const order = await onboardingOrder(user);
      if (!order) throw new InvitationError(409, "Sign in with the email that started this checkout.");
      if (order.workspace_id) return { workspaceId: order.workspace_id };
      if (order.checkout_id && order.checkout_url) {
        if (order.code_expires_at) return { paymentReady: true };
        const details = await bachs("/v1/checkout-sessions/" + encodeURIComponent(order.checkout_id), settings);
        if (isPaidSandboxCheckout(details, order)) return { paymentReady: true };
        if (details.checkout_id === order.checkout_id && details.reference === order.id && ["expired", "cancelled"].includes(String(details.status))) {
          await pool.query("delete from app_sandbox_onboarding where id=$1 and code_expires_at is null and workspace_id is null", [order.id]);
          throw new InvitationError(409, "The checkout expired or was cancelled. Start a new checkout.");
        }
        return { checkoutUrl: order.checkout_url };
      }
      const session = await bachs("/v1/checkout-sessions", settings, {
        customer: { email: order.email }, product_cart: [{ product_id: order.product }], billing_currency: "NGN",
        payment_method_types: ["NGN_CARD"], success_url: new URL("/login?sandbox_return=1", settings.origin).href,
        cancel_url: new URL("/login?sandbox_cancelled=1", settings.origin).href, reference: order.id,
      }, order.id);
      let url: URL;
      try { url = new URL(String(session.checkout_url)); }
      catch { throw new InvitationError(502, "Bachs did not return a checkout link."); }
      if (url.origin !== "https://sandbox-checkout.bachs.io" || url.username || url.password
        || typeof session.checkout_id !== "string" || !/^chk_[A-Za-z0-9_-]+$/.test(session.checkout_id)
        || session.reference !== order.id) throw new InvitationError(502, "Bachs returned an unexpected checkout.");
      await pool.query("update app_sandbox_onboarding set checkout_id=$1,checkout_url=$2 where id=$3 and checkout_id is null", [session.checkout_id,url.href,order.id]);
      return { checkoutUrl: (await onboardingOrder(user))?.checkout_url ?? url.href };
    },
    async onboardingCode(user: User) {
      const settings = onboardingBuyer(user);
      const order = await onboardingOrder(user);
      if (!order?.checkout_id) throw new InvitationError(404, "Start a sandbox checkout first.");
      if (order.workspace_id) return { workspaceId: order.workspace_id };
      if (order.code_expires_at) {
        if (order.code_expires_at.getTime() <= Date.now()) throw invalidCode();
        return { code: activationCode(order) };
      }
      const details = await bachs("/v1/checkout-sessions/" + encodeURIComponent(order.checkout_id), settings);
      const unconfirmed = () => new InvitationError(409, "The sandbox payment hasn’t been confirmed for the expected amount.");
      if (!isPaidSandboxCheckout(details, order)) throw unconfirmed();
      const charge = details.charge as { payment_id?: unknown } | null;
      if (typeof charge?.payment_id !== "string" || !/^(ch|pay)_[A-Za-z0-9_-]+$/.test(charge.payment_id)) throw unconfirmed();
      const payment = await bachs("/v1/payments/" + encodeURIComponent(charge.payment_id), settings);
      if (payment.payment_id !== charge.payment_id || payment.checkout_id !== order.checkout_id
        || payment.status !== "succeeded" || payment.currency !== "NGN"
        || minor(payment.amount_paid) !== minor(order.amount) || minor(payment.amount_remaining) !== 0) throw unconfirmed();
      const { rows: [issued] } = await pool.query<OnboardingOrder>("update app_sandbox_onboarding set code_expires_at=coalesce(code_expires_at, now() + interval '7 days') where id=$1 and checkout_id=$2 returning *", [order.id,order.checkout_id]);
      if (!issued) throw new InvitationError(409, "Checkout changed. Start again.");
      if (issued.workspace_id) return { workspaceId: issued.workspace_id };
      return { code: activationCode(issued) };
    },
    async verifyOnboardingCode(user: User, code: unknown) {
      onboardingBuyer(user);
      checkCode(await onboardingOrder(user), code);
      return { valid: true };
    },
    async redeemOnboardingCode(user: User, code: unknown, churchName: unknown, rawResponsibilities?: unknown) {
      onboardingBuyer(user);
      const name = typeof churchName === "string" ? churchName.trim() : "";
      if (name.length < 2 || name.length > 100) throw new InvitationError(400, "Enter a church name between 2 and 100 characters.");
      if (rawResponsibilities !== undefined && (!Array.isArray(rawResponsibilities) || rawResponsibilities.length > responsibilityOptions.size
        || !rawResponsibilities.every((entry) => typeof entry === "string" && responsibilityOptions.has(entry)))) {
        throw new InvitationError(400, "Choose valid church responsibilities.");
      }
      const responsibilities = [...new Set<string>(Array.isArray(rawResponsibilities) ? rawResponsibilities : [])];
      const db = await pool.connect();
      try {
        await db.query("begin");
        const order = await onboardingOrder(user, db);
        checkCode(order, code, true);
        let workspaceId = order.workspace_id;
        if (!workspaceId) {
          const { rows: [workspace] } = await db.query<{id: string}>("insert into app_workspace (name,tier) values ($1,'Headquarters') returning id", [name]);
          workspaceId = workspace.id;
          await db.query("insert into app_workspace_member (workspace_id,user_id,role) values ($1,$2,'owner')", [workspaceId, user.id]);
          await db.query("update app_sandbox_onboarding set workspace_id=$1,responsibilities=$2 where id=$3", [workspaceId, responsibilities, order.id]);
        }
        await db.query("commit");
        return { workspaceId };
      } catch (error) {
        await db.query("rollback");
        throw error;
      } finally { db.release(); }
    },
    config(user: User) {
      const allowed = config !== null && isTestAccount(user, config);
      return { enabled: allowed, ...(allowed && codeSecret ? { codeOnboarding: true } : {}),
        ...(allowed && config ? { amount: config.amount, currency: "NGN" } : {}) };
    },
    async start(user: User, rawName: unknown) {
      const settings = requireBuyer(user);
      const name = typeof rawName === "string" ? rawName.trim() : "";
      if (name.length < 2 || name.length > 100) throw new InvitationError(400, "Enter a church name between 2 and 100 characters.");
      // One lasting attempt per account; concurrent requests reuse its reference and Bachs idempotency key.
      await pool.query(
        `insert into app_sandbox_activation (user_id,email,church_name,product,amount)
         values ($1,$2,$3,$4,$5) on conflict (user_id) do nothing`,
        [user.id, user.email.toLowerCase(), name, settings.product, settings.amount],
      );
      const order = (await current(user))!;
      if (order.email !== user.email.toLowerCase()) throw new InvitationError(409, "Sign in with the email that started this checkout.");
      if (order.workspace_id) return { workspaceId: order.workspace_id };
      if (order.checkout_url) return { checkoutUrl: order.checkout_url };
      const done = new URL("/workspace-invitations", settings.origin);
      const cancel = new URL("/workspace-invitations?sandbox_cancelled=1", settings.origin);
      const session = await bachs("/v1/checkout-sessions", settings, {
        customer: { email: order.email },
        product_cart: [{ product_id: order.product }],
        billing_currency: "NGN",
        payment_method_types: ["NGN_CARD"],
        success_url: done.href, cancel_url: cancel.href, reference: order.id,
      }, order.id);
      let url: URL;
      try { url = new URL(String(session.checkout_url)); }
      catch { throw new InvitationError(502, "Bachs did not return a checkout link."); }
      if (url.origin !== "https://sandbox-checkout.bachs.io" || url.username || url.password
        || typeof session.checkout_id !== "string" || !/^chk_[A-Za-z0-9_-]+$/.test(session.checkout_id)
        || session.reference !== order.id) throw new InvitationError(502, "Bachs returned an unexpected checkout.");
      await pool.query("update app_sandbox_activation set checkout_id=$1,checkout_url=$2 where id=$3 and checkout_id is null",
        [session.checkout_id, url.href, order.id]);
      return { checkoutUrl: (await current(user))?.checkout_url ?? url.href };
    },
    async finish(user: User) {
      const settings = requireBuyer(user);
      const order = await current(user);
      if (!order || !order.checkout_id || order.email !== user.email.toLowerCase()) {
        throw new InvitationError(404, "No sandbox checkout was found for this account.");
      }
      if (order.workspace_id) return { workspaceId: order.workspace_id };
      const details = await bachs("/v1/checkout-sessions/" + encodeURIComponent(order.checkout_id), settings);
      if (details.checkout_id === order.checkout_id && details.reference === order.id
        && ["expired", "cancelled"].includes(String(details.status))) {
        await pool.query("delete from app_sandbox_activation where id=$1 and workspace_id is null", [order.id]);
        throw new InvitationError(409, "The sandbox checkout expired or was cancelled. Start a new checkout.");
      }
      const unconfirmed = () => new InvitationError(409, "The sandbox payment hasn’t been confirmed for the expected amount.");
      if (!isPaidSandboxCheckout(details, order)) throw unconfirmed();
      const charge = details.charge as { payment_id?: unknown } | null;
      if (typeof charge?.payment_id !== "string" || !/^(ch|pay)_[A-Za-z0-9_-]+$/.test(charge.payment_id)) throw unconfirmed();
      const payment = await bachs("/v1/payments/" + encodeURIComponent(charge.payment_id), settings);
      if (payment.payment_id !== charge.payment_id || payment.checkout_id !== order.checkout_id
        || payment.status !== "succeeded" || payment.currency !== "NGN"
        || minor(payment.amount_paid) !== minor(order.amount) || minor(payment.amount_remaining) !== 0) throw unconfirmed();
      const db = await pool.connect();
      try {
        await db.query("begin");
        const { rows: [locked] } = await db.query<Order>(
          "select * from app_sandbox_activation where id=$1 and user_id=$2 for update", [order.id, user.id],
        );
        if (!locked || locked.checkout_id !== order.checkout_id) throw new InvitationError(409, "This checkout has changed. Try again.");
        let workspaceId = locked.workspace_id;
        if (!workspaceId) {
          const { rows: [workspace] } = await db.query<{id: string}>(
            "insert into app_workspace (name,tier) values ($1,'Headquarters') returning id", [locked.church_name],
          );
          workspaceId = workspace.id;
          await db.query("insert into app_workspace_member (workspace_id,user_id,role) values ($1,$2,'owner')", [workspaceId, user.id]);
          await db.query("update app_sandbox_activation set workspace_id=$1 where id=$2", [workspaceId, order.id]);
        }
        await db.query("commit");
        return { workspaceId };
      } catch (error) {
        await db.query("rollback");
        throw error;
      } finally { db.release(); }
    },
  };
}
