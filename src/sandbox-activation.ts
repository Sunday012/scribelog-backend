import type { Pool } from "pg";
import { InvitationError } from "./invitations.js";

const sandbox = "https://sandbox-api.bachs.io";
type User = { id: string; email: string; emailVerified: boolean };
type Config = { key: string; product: string; amount: string; origin: string; testEmail: string };
type Order = { id: string; user_id: string; email: string; church_name: string; product: string;
  amount: string; checkout_id: string | null; checkout_url: string | null; workspace_id: string | null };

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
  const testEmail = env.BACHS_SANDBOX_TEST_EMAIL?.trim().toLowerCase();
  if (!testEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(testEmail) || !key?.startsWith("sk_sandbox_") || !product || !/^prod_[A-Za-z0-9_-]+$/.test(product)
    || !amount || !(Number(minor(amount)) > 0)) throw new Error("Set the Bachs sandbox key, one-time NGN test product, matching test amount and tester email.");
  return { key, product, amount, origin, testEmail };
}

export function isPaidSandboxCheckout(details: Record<string, unknown>, order: Pick<Order, "id" | "checkout_id" | "amount">) {
  return details.checkout_id === order.checkout_id && details.reference === order.id
    && details.status === "completed" && details.payment_status === "succeeded"
    && details.currency === "NGN" && minor(details.amount) === minor(order.amount)
    && details.recurring == null;
}

export function createSandboxActivation(pool: Pool, config: Config | null, request = fetch) {
  const enabled = Boolean(config);
  function requireBuyer(user: User) {
    if (!config) throw new InvitationError(503, "Sandbox checkout is not configured.");
    if (!user.emailVerified || /@phone\.scribelog\.invalid$/i.test(user.email)) {
      throw new InvitationError(403, "Verify an email address before starting sandbox checkout.");
    }
    if (user.email.toLowerCase() !== config.testEmail) throw new InvitationError(403, "Sandbox checkout is restricted to the configured tester.");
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

  return {
    config(user: User) {
      return { enabled: enabled && user.emailVerified && user.email.toLowerCase() === config?.testEmail,
        ...(user.email.toLowerCase() === config?.testEmail ? { amount: config.amount, currency: "NGN" } : {}) };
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
