import { createHash } from "node:crypto";

import { HttpException } from "@nestjs/common";
import type { Pool, PoolClient } from "pg";
import { generateInvitationCode, normalizeInvitationCode } from "./invitation-code.js";

export class InvitationError extends HttpException {
  constructor(status: number, message: string) {
    super({ error: message }, status);
  }
}

const unavailable = () => new InvitationError(409, "This invitation is unavailable for your account.");
const digest = (code: string) => createHash("sha256").update(code).digest();

export function createInvitations(pool: Pool) {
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
    async issue(workspace: string, user: string, { email, role }: { email: string | null; role: "admin" | "viewer" }) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rows: [unit] } = await db.query(
          "select id, name, tier from app_workspace where id = $1 for no key update", [workspace],
        );
        if (email) {
          const { rowCount } = await db.query(
            `select 1 from app_workspace_member m join "user" u on u.id = m.user_id
             where m.workspace_id = $1 and lower(u.email) = $2`, [workspace, email],
          );
          if (rowCount) throw new InvitationError(409, "This email already belongs to the workspace.");
          await db.query(
            `update app_workspace_invitation set revoked_at = now()
             where workspace_id = $1 and email = $2 and accepted_at is null and revoked_at is null and expires_at > now()`,
            [workspace, email],
          );
        }
        const code = generateInvitationCode();
        const { rows: [invitation] } = await db.query(
          `insert into app_workspace_invitation (workspace_id, invited_by, email, role, token_hash)
           values ($1, $2, $3, $4, $5) returning id, expires_at`, [workspace, user, email, role, digest(normalizeInvitationCode(code)!)],
        );
        return { ...invitation, code, workspace: unit };
      });
    },
    async history(workspace: string, user: string, offset: number) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rows } = await db.query(
          `select i.id, i.email, i.role, i.created_at, i.expires_at,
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
        return { invitations: rows.slice(0, 20), hasMore: rows.length > 20 };
      });
    },
    async revoke(workspace: string, user: string, id: string) {
      return transaction(async (db) => {
        await requireOwner(db, workspace, user);
        const { rowCount } = await db.query(
          `update app_workspace_invitation set revoked_at = now()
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
    async redeem(code: string, user: { id: string; email: string | null }) {
      return transaction(async (db) => {
        const { rows: [invite] } = await db.query(
          `select *, expires_at <= clock_timestamp() as expired from app_workspace_invitation where token_hash = $1 for update`,
          [digest(code)],
        );
        if (!invite || invite.revoked_at || (invite.email && invite.email !== user.email)) throw unavailable();
        if (invite.accepted_at) {
          if (invite.accepted_by !== user.id) throw unavailable();
          const { rowCount } = await db.query(
            "select 1 from app_workspace_member where workspace_id = $1 and user_id = $2", [invite.workspace_id, user.id],
          );
          if (!rowCount) throw unavailable();
          return { workspaceId: invite.workspace_id };
        }
        if (invite.expired) throw unavailable();
        const { rowCount } = await db.query(
          "select 1 from app_workspace_member where workspace_id = $1 and user_id = $2 and role = 'owner' for share",
          [invite.workspace_id, invite.invited_by],
        );
        if (!rowCount) throw unavailable();
        await db.query(
          `insert into app_workspace_member (workspace_id, user_id, role) values ($1, $2, $3)
           on conflict (workspace_id, user_id) do nothing`, [invite.workspace_id, user.id, invite.role],
        );
        await db.query("update app_workspace_invitation set accepted_at = now(), accepted_by = $2 where id = $1", [invite.id, user.id]);
        return { workspaceId: invite.workspace_id };
      });
    },
  };
}
