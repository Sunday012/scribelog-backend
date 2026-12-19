import { createApp } from "./app.js";
import { createPostgresRuntime } from "./postgres-runtime.js";

const runtime = createPostgresRuntime(process.env);
const app = await createApp(runtime);
await app.listen(Number(process.env.PORT ?? 4180), "0.0.0.0");
console.log("Scribe Log NestJS invitation service is listening.");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void app.close().finally(() => runtime.pool.end()); });
}
