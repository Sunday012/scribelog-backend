export function createSupabaseClient({ url, serviceKey, fetcher = fetch }) {
  const base = url.replace(/\/$/, "");
  async function request(path, options) {
    const response = await fetcher(base + path, {
      ...options,
      headers: { apikey: serviceKey, ...options.headers },
      signal: AbortSignal.timeout(10000),
    });
    return { ok: response.ok, status: response.status, data: await response.json().catch(() => null) };
  }
  return {
    getUser: (token) => request("/auth/v1/user", { headers: { Authorization: `Bearer ${token}` } }),
    rpc: (name, payload) => request(`/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${serviceKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    }),
  };
}
