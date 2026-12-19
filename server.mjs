import { createServer } from "node:http";
import { createApp } from "./app.mjs";
import { createSupabaseClient } from "./supabase.mjs";

const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SCRIBELOG_FRONTEND_ORIGIN, PORT = "4180" } = process.env;
if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY || !SCRIBELOG_FRONTEND_ORIGIN) {
  throw new Error("Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY and SCRIBELOG_FRONTEND_ORIGIN.");
}

const handle = createApp({
  supabase: createSupabaseClient({ url: SUPABASE_URL, serviceKey: SUPABASE_SERVICE_ROLE_KEY }),
  frontendOrigin: new URL(SCRIBELOG_FRONTEND_ORIGIN).origin,
});

const server = createServer(async (request, response) => {
  const result = await handle({
    path: (request.url ?? "/").split("?")[0],
    method: request.method,
    origin: request.headers.origin,
    ip: request.socket.remoteAddress ?? "unknown",
    authorization: request.headers.authorization,
    async readBody() {
      let size = 0;
      const chunks = [];
      for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 4096) {
          request.resume();
          return null;
        }
        chunks.push(chunk);
      }
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    },
  });
  response.writeHead(result.status, result.headers);
  response.end(result.body === undefined ? undefined : JSON.stringify(result.body));
});
server.requestTimeout = 15000;
server.listen(Number(PORT), "0.0.0.0", () => console.log(`Scribe Log backend listening on port ${PORT}`));
