import type { Pool, PoolClient } from "pg";
import { InvitationError } from "./invitations.js";

const workflows = ["members", "communicants", "baptism", "tithers", "permits", "marriage", "departments"] as const;
const statuses = ["Active", "Draft", "Pending", "Approved", "On leave", "Closed"] as const;
const fields = new Set(["workflow", "title", "status", "date", "detail"]);
const limit = 1000;
type Workflow = typeof workflows[number];
type Status = typeof statuses[number];
type Input = { workflow: Workflow; title: string; status: Status; date: string; detail: string };
type Row = Input & { id: string; createdAt: Date };
type Membership = { name: string; role: "owner" | "admin" | "viewer" };
const columns = 'id, workflow, title, status, to_char(record_date, \'YYYY-MM-DD\') as date, detail, created_at as "createdAt"';

export function parsePeopleRecord(input: unknown): Input {
  return parseWorkspaceRecord(input, workflows, true);
}

export function parseWorkspaceRecord<WorkflowName extends string>(input: unknown, allowedWorkflows: readonly WorkflowName[], membership = false) {
  const invalid = (message: string): never => { throw new InvitationError(400, message); };
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid(membership ? "Enter a valid membership record." : "Enter a valid workspace record.");
  const data = input as Record<string, unknown>;
  if (Object.keys(data).some((key) => !fields.has(key))) return invalid(membership ? "Unexpected membership record fields." : "Unexpected record fields.");
  const { workflow, title, status, date, detail = "" } = data;
  if (!allowedWorkflows.includes(workflow as WorkflowName)) return invalid(membership ? "Choose a membership workflow." : "Choose a valid workflow.");
  if (!statuses.includes(status as Status)) return invalid("Choose a valid record status.");
  if (typeof title !== "string" || !title.trim() || title.length > 140 || /[\u0000-\u001f\u007f]/u.test(title)) return invalid("Enter a name or title up to 140 characters.");
  if (typeof detail !== "string" || detail.length > 700 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(detail)) return invalid("Enter details up to 700 characters.");
  if (typeof date !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date)) return invalid("Enter a valid date.");
  const parsed = new Date(date + "T00:00:00Z");
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) return invalid("Enter a valid date.");
  return { workflow: workflow as WorkflowName, status: status as Status, title: title.trim(), date, detail: detail.trim() };
}

export function createPeopleRecords(pool: Pool) {
  // Lock the authorized membership for the duration of each operation. A role
  // change or removal cannot take effect between the permission check and the query.
  async function inWorkspace<T>(workspace: string, user: string, write: boolean, action: (db: PoolClient, membership: Membership) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const { rows: [membership] } = await db.query<Membership>(
        'select w.name, m.role from app_workspace_member m join app_workspace w on w.id=m.workspace_id where m.workspace_id=$1 and m.user_id=$2 for share of m',
        [workspace, user],
      );
      if (!membership) throw new InvitationError(404, "Workspace not found.");
      if (write && membership.role === "viewer") throw new InvitationError(403, "Only workspace owners and administrators can manage membership records.");
      const result = await action(db, membership);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally {
      db.release();
    }
  }

  function present(row: Row, workspace: string, unit: string) {
    return { ...row, workspaceCode: workspace, unit, page: "People", reference: "SL-P-" + row.id.replaceAll("-", "").slice(0, 12).toUpperCase() };
  }

  return {
    async list(workspace: string, user: string) {
      return inWorkspace(workspace, user, false, async (db, membership) => {
        const { rows } = await db.query<Row>(
          `select ${columns} from app_people_record where workspace_id=$1 order by created_at desc, id desc limit $2`,
          [workspace, limit + 1],
        );
        return { records: rows.slice(0, limit).map((row) => present(row, workspace, membership.name)), truncated: rows.length > limit };
      });
    },
    async create(workspace: string, user: string, input: unknown) {
      return inWorkspace(workspace, user, true, async (db, membership) => {
        const { workflow, title, status, date, detail } = parsePeopleRecord(input);
        const { rows: [row] } = await db.query<Row>(
          `insert into app_people_record (workspace_id, workflow, title, status, record_date, detail, created_by, approved_by, approved_at)
           values ($1,$2,$3,$4,$5,$6,$7,case when $4='Approved' then $7 end,case when $4='Approved' then now() end) returning ${columns}`,
          [workspace, workflow, title, status, date, detail, user],
        );
        return { record: present(row, workspace, membership.name) };
      });
    },
    async approve(workspace: string, user: string, id: string) {
      return inWorkspace(workspace, user, true, async (db, membership) => {
        const { rows: [row] } = await db.query<Row>(
          `update app_people_record set status='Approved', approved_by=$3, approved_at=now()
           where workspace_id=$1 and id=$2 and status in ('Draft','Pending') returning ${columns}`,
          [workspace, id, user],
        );
        if (row) return { record: present(row, workspace, membership.name) };
        const { rows: [existing] } = await db.query<Row>(
          `select ${columns} from app_people_record where workspace_id=$1 and id=$2`, [workspace, id],
        );
        if (existing?.status === "Approved") return { record: present(existing, workspace, membership.name) };
        if (existing) throw new InvitationError(409, "Only draft or pending records can be approved.");
        throw new InvitationError(404, "Membership record not found.");
      });
    },
  };
}
