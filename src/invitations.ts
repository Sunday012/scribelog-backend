import { createHash } from "node:crypto";

import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { generateInvitationCode, normalizeInvitationCode } from "./invitation-code.js";
import { invitationCodeStorage } from "./invitation-code-storage.js";

import { InvitationError } from "./invitation-error.js";
import { insertChurchUnit, organisationChildLevel, organisationLevels, organisationRoot } from "./organisation.js";

export { InvitationError } from "./invitation-error.js";

export async function migrateInvitationSetup(pool: Pool) {
  const schema = await readFile(new URL("../postgres/invitation-setup.sql", import.meta.url), "utf8");
  await pool.query(schema);
}

const unavailable = () => new InvitationError(409, "This invitation is unavailable for your account.");
const digest = (code: string) => createHash("sha256").update(code).digest();

export function createInvitations(pool: Pool, secret: string) {
  const protectedCodes = invitationCodeStorage(secret);
  async function transaction<T>(work: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const result = await work(db);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally {
      db.release();
    }
  }

  async function requireOwner(db: PoolClient, workspace: string, user: string) {
    const { rowCount } = await db.query(
      "select 1 from app_workspace_member where workspace_id = $1 and user_id = $2 and role = 'owner' for share",
      [workspace, user],
    );
    if (!rowCount) throw new InvitationError(403, "Only the workspace owner can manage invitations.");
  }

  return {
    async workspaces(user: string) {
      const { rows } = await pool.query(
        `select w.id, w.name, w.tier, w.parent_id, m.role
         from app_workspace_member m join app_workspace w on w.id = m.workspace_id
         where m.user_id = $1 order by w.name, w.id`, [user],
      );
      return rows;
    },
    async issue(workspace: string, user: string, { email, role, setupLevelId }: { email: string | null; role: "admin" | "viewer"; setupLevelId?: string }) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rows: [unit] } = await db.query(
          "select id, name, tier, parent_id, organisation_level_id from app_workspace where id = $1 for no key update", [workspace],
        );
        const setupLevel = setupLevelId ? await organisationChildLevel(db, unit, (await organisationRoot(db, workspace)).id, setupLevelId) : null;
        if (email) {
          const { rows: [existing] } = await db.query<{ role: string }>(
            `select m.role from app_workspace_member m join "user" u on u.id = m.user_id
             where m.workspace_id = $1 and lower(u.email) = $2`, [workspace, email],
          );
          if (!setupLevel && existing && !(role === "admin" && existing.role === "viewer")) throw new InvitationError(409, "This email already belongs to the workspace.");
          await db.query(
            `update app_workspace_invitation set revoked_at = now(), protected_code = null
             where workspace_id = $1 and email = $2 and setup_level_id is not distinct from $3
               and accepted_at is null and revoked_at is null and expires_at > now()`,
            [workspace, email, setupLevelId ?? null],
          );
        }
        const code = generateInvitationCode();
        const hash = digest(normalizeInvitationCode(code)!);
        const protectedCode = protectedCodes.seal(code, workspace, hash);
        const { rows: [invitation] } = await db.query(
          `insert into app_workspace_invitation (workspace_id, invited_by, email, role, token_hash, setup_level_id, protected_code)
           values ($1, $2, $3, $4, $5, $6, $7) returning id, expires_at`, [workspace, user, email, role, hash, setupLevelId ?? null, protectedCode],
        );
        return { ...invitation, code, workspace: { id: unit.id, name: unit.name, tier: unit.tier }, setupTier: setupLevel?.name };
      });
    },
    async history(workspace: string, user: string, offset: number) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rows } = await db.query(
          `select i.id, i.email, i.role, i.created_at, i.expires_at, i.setup_level_id,
            (i.protected_code is not null and i.accepted_at is null and i.revoked_at is null
             and i.expires_at > now() and m.user_id is not null) as can_copy,
            case when i.accepted_at is not null then 'Used'
                 when i.revoked_at is not null then 'Revoked'
                 when i.expires_at <= now() then 'Expired'
                 when m.user_id is null then 'Inactive'
                 else 'Active' end as status
           from app_workspace_invitation i
           left join app_workspace_member m on m.workspace_id = i.workspace_id and m.user_id = i.invited_by and m.role = 'owner'
           where i.workspace_id = $1 order by i.created_at desc, i.id desc limit 21 offset $2`,
          [workspace, offset],
        );
        const page = rows.slice(0, 20);
        if (!page.some((row) => row.setup_level_id)) return { invitations: page, hasMore: rows.length > 20 };
        const { id: rootId } = await organisationRoot(db, workspace);
        const names = new Map((await organisationLevels(db, rootId)).map(({ id, name }) => [id, name]));
        return {
          invitations: page.map((row) => ({ ...row, setup_tier: names.get(row.setup_level_id) })),
          hasMore: rows.length > 20,
        };
      });
    },
    async copyCode(workspace: string, user: string, id: string) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rows: [invite] } = await db.query<{ protected_code: Buffer | null; token_hash: Buffer }>(
          `select i.protected_code, i.token_hash from app_workspace_invitation i
           join app_workspace_member issuer
             on issuer.workspace_id = i.workspace_id and issuer.user_id = i.invited_by and issuer.role = 'owner'
           where i.workspace_id = $1 and i.id = $2 and i.accepted_at is null
             and i.revoked_at is null and i.expires_at > clock_timestamp() for share of i`, [workspace, id],
        );
        if (!invite) throw new InvitationError(404, "This invitation is no longer active.");
        const code = invite.protected_code && protectedCodes.open(invite.protected_code, workspace, invite.token_hash);
        if (!code) throw new InvitationError(409, "This code can’t be copied from history. Create a new invitation if you need a code.");
        return { code };
      });
    },
    async revoke(workspace: string, user: string, id: string) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rowCount } = await db.query(
          `update app_workspace_invitation set revoked_at = now(), protected_code = null
           where workspace_id = $1 and id = $2 and accepted_at is null and revoked_at is null and expires_at > now()`,
          [workspace, id],
        );
        if (!rowCount) throw unavailable();
      });
    },
    async verify(code: string) {
      const { rowCount } = await pool.query(
        `select 1 from app_workspace_invitation i
         join app_workspace_member m
           on m.workspace_id = i.workspace_id and m.user_id = i.invited_by and m.role = 'owner'
         where i.token_hash = $1 and i.revoked_at is null and i.accepted_at is null
           and i.expires_at > now()`,
        [digest(code)],
      );
      if (!rowCount) throw new InvitationError(409, "This invitation code is invalid or no longer active.");
      return { valid: true };
    },
    async redeem(code: string, user: { id: string; email: string | null }, churchName?: unknown) {
      return transaction(async (db) => {
        const hash = digest(code);
        const { rows: [target] } = await db.query(
          "select workspace_id, setup_level_id from app_workspace_invitation where token_hash = $1", [hash],
        );
        if (!target) throw new InvitationError(409, "This invitation code is invalid or no longer active.");
        const root = target.setup_level_id ? await organisationRoot(db, target.workspace_id) : null;
        if (root && churchName !== undefined) {
          await db.query("select id from app_workspace where id = $1 for no key update", [root.id]);
        }
        const { rows: [invite] } = await db.query(
          `select *, expires_at <= clock_timestamp() as expired from app_workspace_invitation where token_hash = $1 for update`,
          [hash],
        );
        if (!invite || invite.revoked_at || (invite.email && invite.email !== user.email)) throw unavailable();
        if (!user.email && (invite.role === "admin" || invite.setup_level_id)) {
          throw new InvitationError(403, "Verify your email before using an administrator invitation.");
        }
        if (invite.accepted_at) {
          const workspaceId = invite.setup_level_id ? invite.provisioned_workspace_id : invite.workspace_id;
          if (invite.accepted_by !== user.id || !workspaceId) throw unavailable();
          const { rows: [membership] } = await db.query(
            `select m.role, p.workspace_id as profile_id from app_workspace_member m
             left join app_workspace_profile p on p.workspace_id = m.workspace_id
             where m.workspace_id = $1 and m.user_id = $2`, [workspaceId, user.id],
          );
          if (!membership) throw unavailable();
          return { workspaceId, setupProfile: Boolean(invite.setup_level_id && !membership.profile_id && membership.role !== "viewer") };
        }
        if (invite.expired) throw unavailable();
        const { rowCount } = await db.query(
          "select 1 from app_workspace_member where workspace_id = $1 and user_id = $2 and role = 'owner' for share",
          [invite.workspace_id, invite.invited_by],
        );
        if (!rowCount) throw unavailable();
        if (invite.setup_level_id && root) {
          const { rows: [parent] } = await db.query("select * from app_workspace where id = $1", [invite.workspace_id]);
          const level = await organisationChildLevel(db, parent, root.id, invite.setup_level_id);
          if (churchName === undefined) return { setup: { tier: level.name, parentName: parent.name } };
          const unit = await insertChurchUnit(db, parent.id, level, churchName);
          await db.query(
            `insert into app_workspace_member (workspace_id, user_id, role)
             select $1::uuid, user_id, 'owner' from app_workspace_member where workspace_id = $2 and role = 'owner'
             union all select $1::uuid, $3::text, 'admin' on conflict do nothing`, [unit.id, parent.id, user.id],
          );
          await db.query(
            "update app_workspace_invitation set accepted_at = now(), protected_code = null, accepted_by = $2, provisioned_workspace_id = $3 where id = $1",
            [invite.id, user.id, unit.id],
          );
          return { workspaceId: unit.id, setupProfile: true };
        }
        if (churchName !== undefined) throw new InvitationError(400, "This invitation is for an existing workspace.");
        await db.query(
          `insert into app_workspace_member (workspace_id, user_id, role) values ($1, $2, $3)
           on conflict (workspace_id, user_id) do update set role = 'admin'
           where app_workspace_member.role = 'viewer' and excluded.role = 'admin'`, [invite.workspace_id, user.id, invite.role],
        );
        await db.query("update app_workspace_invitation set accepted_at = now(), protected_code = null, accepted_by = $2 where id = $1", [invite.id, user.id]);
        return { workspaceId: invite.workspace_id };
      });
    },
  };
}
