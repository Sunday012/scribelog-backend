import { createApp } from "./app.js";
import { migrateInvitationSetup } from "./invitations.js";
import { migrateFacCodes } from "./organisation.js";
import { migrateModuleRecords } from "./module-records.js";
import { stagingOrigins } from "./sandbox-activation.js";
import { createPostgresRuntime } from "./postgres-runtime.js";

const runtime = createPostgresRuntime(process.env);
// The staging deployment applies this additive schema before serving record requests.
if (stagingOrigins.includes(runtime.origin)) {
  await migrateModuleRecords(runtime.pool);
  await migrateInvitationSetup(runtime.pool);
  await migrateFacCodes(runtime.pool);
}

const app = await createApp(runtime);
await app.listen(Number(process.env.PORT ?? 4180), "0.0.0.0");
console.log("Scribe Log NestJS invitation service is listening.");

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { void app.close().finally(() => runtime.pool.end()); });
}
