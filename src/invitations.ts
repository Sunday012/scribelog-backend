import { createHash } from "node:crypto";

import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { generateInvitationCode, normalizeInvitationCode } from "./invitation-code.js";
import { invitationCodeStorage } from "./invitation-code-storage.js";

import { InvitationError } from "./invitation-error.js";
import { insertChurchUnit, organisationChildLevels, organisationLevels, organisationRoot } from "./organisation.js";

export { InvitationError } from "./invitation-error.js";

export async function migrateInvitationSetup(pool: Pool) {
  const schema = await readFile(new URL("../postgres/invitation-setup.sql", import.meta.url), "utf8");
  await pool.query(schema);
}

const unavailable = () => new InvitationError(409, "This invitation is unavailable for your account.");
const digest = (code: string) => createHash("sha256").update(code).digest();
const invalidCode = () => new InvitationError(409, "This invitation code is invalid or no longer active.");

function setupTier<T extends { id: string }>(childLevels: T[], levelId: string, issuerRole: string | null) {
  if (issuerRole === "owner") return childLevels.find(({ id }) => id === levelId);
  if (issuerRole === "admin" && childLevels[0]?.id === levelId) return childLevels[0];
}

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

  async function requireManager(db: PoolClient, workspace: string, user: string) {
    const { rows: [membership] } = await db.query<{ role: "owner" | "admin" }>(
      "select role from app_workspace_member where workspace_id = $1 and user_id = $2 and role in ('owner','admin') for share",
      [workspace, user],
    );
    if (!membership) throw new InvitationError(403, "Only workspace owners and admins can manage invitations.");
    return membership.role === "owner";
  }

  async function setupStructure(db: PoolClient, workspace: string, rootId?: string) {
    const { rows: [parent] } = await db.query("select * from app_workspace where id = $1", [workspace]);
    const levels = await organisationLevels(db, rootId ?? (await organisationRoot(db, workspace)).id);
    return { parent, levels, childLevels: organisationChildLevels(parent, levels) };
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
        const isOwner = await requireManager(db, workspace, user);
        if (!isOwner && !setupLevelId) throw new InvitationError(403, "Only workspace owners can invite people into an existing workspace.");
        const root = setupLevelId ? await organisationRoot(db, workspace) : null;
        if (root) await db.query("select id from app_workspace where id = $1 for no key update", [root.id]);
        const { rows: [unit] } = await db.query(
          "select id, name, tier, parent_id, organisation_level_id from app_workspace where id = $1 for no key update", [workspace],
        );
        const setupLevel = root && setupLevelId
          ? setupTier(organisationChildLevels(unit, await organisationLevels(db, root.id)), setupLevelId, isOwner ? "owner" : "admin")
          : undefined;
        if (setupLevelId && !setupLevel) {
          throw new InvitationError(400, isOwner ? "Choose a tier below this workspace." : "You can only invite someone to set up the next tier below this workspace.");
        }
        if (email) {
          // The workspace row is already locked, so concurrent sends share this budget.
          const { rows: [{ count }] } = await db.query<{ count: number }>(
            `select count(*)::int as count from app_workspace_invitation
             where workspace_id = $1 and email is not null and created_at > now() - interval '1 hour'`,
            [workspace],
          );
          if (count >= 30) throw new InvitationError(429, "This workspace has reached its hourly email invitation limit. Try again later or share a code-only invitation.");
          const { rows: [existing] } = await db.query<{ role: string }>(
            `select m.role from app_workspace_member m join "user" u on u.id = m.user_id
             where m.workspace_id = $1 and lower(u.email) = $2`, [workspace, email],
          );
          if (!setupLevel && existing && !(role === "admin" && existing.role === "viewer")) throw new InvitationError(409, "This email already belongs to the workspace.");
          await db.query(
            `update app_workspace_invitation set revoked_at = now(), protected_code = null
             where workspace_id = $1 and email = $2 and setup_level_id is not distinct from $3
               and accepted_at is null and revoked_at is null and expires_at > now()
               and ($4::boolean or invited_by = $5)`,
            [workspace, email, setupLevelId ?? null, isOwner, user],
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
        const isOwner = await requireManager(db, workspace, user);
        const { rows } = await db.query(
          `select i.id, i.email, i.role, i.created_at, i.expires_at, i.setup_level_id, m.role as issuer_role,
            (i.protected_code is not null and i.accepted_at is null and i.revoked_at is null
             and i.expires_at > now() and m.user_id is not null) as can_copy,
            case when i.accepted_at is not null then 'Used'
                 when i.revoked_at is not null then 'Revoked'
                 when i.expires_at <= now() then 'Expired'
                 when m.user_id is null then 'Inactive'
                 else 'Active' end as status
           from app_workspace_invitation i
           left join app_workspace_member m on m.workspace_id = i.workspace_id and m.user_id = i.invited_by and (m.role = 'owner' or (m.role = 'admin' and i.setup_level_id is not null))
           where i.workspace_id = $1 and ($3::boolean or (i.setup_level_id is not null and i.invited_by = $4))
           order by i.created_at desc, i.id desc limit 21 offset $2`,
          [workspace, offset, isOwner, user],
        );
        const page = rows.slice(0, 20);
        const structure = page.some((row) => row.setup_level_id) ? await setupStructure(db, workspace) : null;
        const names = new Map(structure?.levels.map(({ id, name }) => [id, name]));
        return {
          invitations: page.map(({ issuer_role, ...row }) => {
            if (!row.setup_level_id || !structure) return row;
            const outdated = row.status === "Active" && !setupTier(structure.childLevels, row.setup_level_id, issuer_role);
            return { ...row, setup_tier: names.get(row.setup_level_id),
              ...(outdated ? { status: "Inactive", can_copy: false } : {}) };
          }),
          hasMore: rows.length > 20,
        };
      });
    },
    async copyCode(workspace: string, user: string, id: string, replaceLegacy = false) {
      return transaction(async (db) => {
        const isOwner = await requireManager(db, workspace, user);
        const { rows: [invite] } = await db.query<{ protected_code: Buffer | null; token_hash: Buffer; setup_level_id: string | null; issuer_role: string }>(
          `select i.protected_code, i.token_hash, i.setup_level_id, issuer.role as issuer_role from app_workspace_invitation i
           join app_workspace_member issuer
             on issuer.workspace_id = i.workspace_id and issuer.user_id = i.invited_by and (issuer.role = 'owner' or (issuer.role = 'admin' and i.setup_level_id is not null))
           where i.workspace_id = $1 and i.id = $2 and i.accepted_at is null
             and i.revoked_at is null and i.expires_at > clock_timestamp()
             and ($3::boolean or (i.setup_level_id is not null and i.invited_by = $4))
           ${replaceLegacy ? "for update of i" : "for share of i"} for share of issuer`, [workspace, id, isOwner, user],
        );
        if (!invite || (invite.setup_level_id && !setupTier((await setupStructure(db, workspace)).childLevels, invite.setup_level_id, invite.issuer_role))) {
          throw new InvitationError(404, "This invitation is no longer active.");
        }
        if (replaceLegacy) {
          if (invite.protected_code) throw new InvitationError(409, "This invitation already has a copyable code. Refresh its history.");
          const code = generateInvitationCode();
          const hash = digest(normalizeInvitationCode(code)!);
          await db.query("update app_workspace_invitation set token_hash=$3, protected_code=$4 where workspace_id=$1 and id=$2",
            [workspace, id, hash, protectedCodes.seal(code, workspace, hash)]);
          return { code };
        }
        const code = invite.protected_code && protectedCodes.open(invite.protected_code, workspace, invite.token_hash);
        if (!code) throw new InvitationError(409, "This code can’t be copied from history. Create a new invitation if you need a code.");
        return { code };
      });
    },
    async revoke(workspace: string, user: string, id: string) {
      return transaction(async (db) => {
        const isOwner = await requireManager(db, workspace, user);
        const { rowCount } = await db.query(
          `update app_workspace_invitation set revoked_at = now(), protected_code = null
           where workspace_id = $1 and id = $2 and accepted_at is null and revoked_at is null and expires_at > now()
             and ($3::boolean or (setup_level_id is not null and invited_by = $4))`,
          [workspace, id, isOwner, user],
        );
        if (!rowCount) throw unavailable();
      });
    },
    async verify(code: string) {
      return transaction(async (db) => {
        const { rows: [invite] } = await db.query<{ workspace_id: string; setup_level_id: string | null; issuer_role: string }>(
          `select i.workspace_id, i.setup_level_id, m.role as issuer_role from app_workspace_invitation i
           join app_workspace_member m
             on m.workspace_id = i.workspace_id and m.user_id = i.invited_by
              and (m.role = 'owner' or (m.role = 'admin' and i.setup_level_id is not null))
           where i.token_hash = $1 and i.revoked_at is null and i.accepted_at is null
             and i.expires_at > now()`, [digest(code)],
        );
        if (!invite || (invite.setup_level_id && !setupTier((await setupStructure(db, invite.workspace_id)).childLevels, invite.setup_level_id, invite.issuer_role))) throw invalidCode();
        return { valid: true };
      });
    },
    async redeem(code: string, user: { id: string; email: string | null }, churchName?: unknown) {
      return transaction(async (db) => {
        const hash = digest(code);
        const { rows: [target] } = await db.query(
          "select workspace_id, setup_level_id from app_workspace_invitation where token_hash = $1", [hash],
        );
        if (!target) throw invalidCode();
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
        const { rows: [issuer] } = await db.query<{ role: string }>(
          "select role from app_workspace_member where workspace_id = $1 and user_id = $2 and (role = 'owner' or (role = 'admin' and $3::boolean)) for share",
          [invite.workspace_id, invite.invited_by, Boolean(invite.setup_level_id)],
        );
        if (!issuer) throw unavailable();
        if (invite.setup_level_id && root) {
          const { parent, childLevels } = await setupStructure(db, invite.workspace_id, root.id);
          const level = setupTier(childLevels, invite.setup_level_id, issuer.role);
          if (!level) throw invalidCode();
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
