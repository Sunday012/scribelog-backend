import { readFile } from "node:fs/promises";
import { getMigrations } from "better-auth/db/migration";
import { createPostgresRuntime } from "./postgres-runtime.js";

type Runtime = ReturnType<typeof createPostgresRuntime>;

export async function migratePostgres(pool: Runtime["pool"], auth: Runtime["auth"]) {
  const migration = await getMigrations(auth.options);
  await migration.runMigrations();
  await pool.query(await readFile(new URL("../postgres/workspaces.sql", import.meta.url), "utf8"));
}

if (import.meta.main) {
  const { pool, auth } = createPostgresRuntime(process.env);
  try {
    await migratePostgres(pool, auth);
  } finally {
    await pool.end();
  }
}
