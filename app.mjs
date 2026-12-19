const allowedPaths = new Set(["/activation/verify", "/activation/redeem"]);

export function createApp({ supabase, frontendOrigin }) {
  const limits = new Map();
  return async function handle({ path, method, origin, ip, authorization, readBody }) {
    const headers = { "Content-Type": "application/json", "Cache-Control": "no-store", Vary: "Origin" };
    const reply = (status, body) => ({ status, headers, body });
    if (origin === frontendOrigin) headers["Access-Control-Allow-Origin"] = frontendOrigin;
    if (method === "GET" && path === "/health") return reply(200, { ok: true });
    if (!allowedPaths.has(path)) return reply(404, { error: "Not found." });
    if (origin && origin !== frontendOrigin) return reply(403, { error: "Origin not allowed." });
    if (method === "OPTIONS") {
      headers["Access-Control-Allow-Methods"] = "POST, OPTIONS";
      headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type";
      return reply(204);
    }
    if (method !== "POST") return reply(405, { error: "Method not allowed." });
    const now = Date.now();
    const limit = limits.get(ip);
    if (limit?.until > now && limit.count >= 30) {
      headers["Retry-After"] = String(Math.ceil((limit.until - now) / 1000));
      return reply(429, { error: "Too many attempts. Please try again in a minute." });
    }
    if (!limit || limit.until <= now) {
      if (limits.size >= 5000) {
        for (const [key, value] of limits) if (value.until <= now) limits.delete(key);
        if (limits.size >= 5000) return reply(429, { error: "Please try again in a minute." });
      }
      limits.set(ip, { count: 1, until: now + 60000 });
    } else limit.count += 1;

    const input = await readBody().catch(() => null);
    const code = typeof input?.code === "string" ? input.code.trim().toUpperCase() : "";
    if (!/^SL-[0-9A-F]{32}$/.test(code)) return reply(400, { error: "Enter the activation code you received." });
    try {
      if (path.endsWith("/verify")) {
        const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
        if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return reply(400, { error: "Enter your purchase email." });
        const result = await supabase.rpc("verify_activation_code", { p_code: code, p_email: email });
        if (result.ok) return reply(200, { valid: result.data === true });
      } else {
        const token = authorization?.match(/^Bearer (\S+)$/i)?.[1];
        if (!token) return reply(401, { error: "Sign in and confirm your email first." });
        const name = typeof input.name === "string" ? input.name.trim() : "";
        if (name.length < 2 || name.length > 100) return reply(400, { error: "Enter a church name between 2 and 100 characters." });
        const user = await supabase.getUser(token);
        if (user.status >= 500) return reply(503, { error: "Activation is temporarily unavailable." });
        if (!user.ok || !user.data?.id || !user.data?.email_confirmed_at) {
          return reply(401, { error: "Sign in and confirm your email first." });
        }
        const result = await supabase.rpc("activate_church_workspace", { p_user: user.data.id, p_code: code, p_name: name });
        if (result.ok) return reply(200, { workspaceCode: result.data });
        if (result.data?.code === "P0001") return reply(409, { error: "This activation code is unavailable for your account." });
      }
    } catch {
      return reply(503, { error: "Activation is temporarily unavailable." });
    }
    return reply(503, { error: "Activation is temporarily unavailable." });
  };
}
