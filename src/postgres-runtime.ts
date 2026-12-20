import pg from "pg";
import { createAuth } from "./auth.js";
import { createDelivery } from "./delivery.js";
import { createSandboxActivation, publicStagingOrigin, sandboxConfig, stagingOrigins } from "./sandbox-activation.js";
import { createChurchProfiles } from "./church-profile.js";
import { createInvitations } from "./invitations.js";
import { createOrganisation } from "./organisation.js";
import { createModuleRecords } from "./module-records.js";
import { createPeopleRecords } from "./people-records.js";

export function createPostgresRuntime(env: NodeJS.ProcessEnv) {
  const { DATABASE_URL, BETTER_AUTH_SECRET, BETTER_AUTH_URL } = env;
  if (!DATABASE_URL || !BETTER_AUTH_URL || !BETTER_AUTH_SECRET || BETTER_AUTH_SECRET.length < 32) {
    throw new Error("Set DATABASE_URL, BETTER_AUTH_URL and a Better Auth secret of at least 32 characters.");
  }
  const baseURL = new URL(BETTER_AUTH_URL);
  if (baseURL.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(baseURL.hostname)) {
    throw new Error("Set an HTTPS Better Auth URL for a deployed backend.");
  }
  const isStaging = stagingOrigins.includes(baseURL.origin);
  const origin = isStaging ? publicStagingOrigin : baseURL.origin;
  const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
  pool.on("error", (error) => console.error("Scribe Log database connection was interrupted", error.name));
  const trustedOrigins = isStaging ? [...stagingOrigins] : [origin];
  const delivery = createDelivery(env);
  const auth = createAuth({ pool, origin, trustedOrigins, secret: BETTER_AUTH_SECRET, ...delivery });
  return { pool, auth, sendEmail: delivery.sendEmail, invitations: createInvitations(pool, BETTER_AUTH_SECRET), profiles: createChurchProfiles(pool), organisation: createOrganisation(pool), people: createPeopleRecords(pool), modules: createModuleRecords(pool), activation: createSandboxActivation(pool, sandboxConfig(env, origin), fetch, BETTER_AUTH_SECRET), origin, trustedOrigins, trustedProxyIp: env.SCRIBELOG_TRUSTED_PROXY_IP };
}
