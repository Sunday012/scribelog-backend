import { readFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import { migrateInvitationSetup } from "./invitations.js";
import { migrateFacCodes } from "./organisation.js";
import { migrateModuleRecords } from "./module-records.js";
import { createPostgresRuntime } from "./postgres-runtime.js";

type Runtime = ReturnType<typeof createPostgresRuntime>;

export async function migratePostgres(pool: Runtime["pool"], auth: Runtime["auth"]) {
  const migration = await getMigrations(auth.options);
  await migration.runMigrations();
  const schema = await Promise.all(["workspaces.sql", "organisation.sql", "people.sql"].map((file) =>
    readFile(new URL(`../postgres/${file}`, import.meta.url), "utf8"),
  ));
  await pool.query(schema.join("\n"));
  await migrateModuleRecords(pool);
  await migrateInvitationSetup(pool);
  await migrateFacCodes(pool);
}

if (import.meta.main) {
  const { pool, auth } = createPostgresRuntime(process.env);
  try {
    await migratePostgres(pool, auth);
  } finally {
    await pool.end();
  }
}
