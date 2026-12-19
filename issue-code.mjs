import { createSupabaseClient } from "./supabase.mjs";

const [, , email, daysRaw = "14"] = process.argv;
const days = Number(daysRaw);
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !Number.isInteger(days) || days < 1 || days > 90 || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  throw new Error("Set the Supabase environment variables and run npm run issue-code -- purchaser@example.org 14.");
}
const client = createSupabaseClient({ url: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_ROLE_KEY });
const result = await client.rpc("issue_activation_code", {
  p_email: email, p_expires_at: new Date(Date.now() + days * 86400000).toISOString(),
});
if (!result.ok || typeof result.data !== "string") throw new Error("Could not issue an activation code.");
console.log(result.data);
