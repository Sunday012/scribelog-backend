import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { InvitationError } from "./invitations.js";
import { parseWorkspaceRecord } from "./people-records.js";

type Module = keyof typeof modules;
const modules = {
  "Staff & roles": ["staff", "appointments", "ordination", "roles", "leave", "discipline", "shifts", "payroll", "retirement"],
  "Ministry plan": ["drafts", "reports"],
  Attendance: ["services", "meetings", "staff"],
  Finance: ["account-book", "payments", "subaccounts", "returns"],
  Assets: ["land", "buildings", "mission-houses", "other-buildings", "inventory"],
  Meetings: ["minutes", "attendance"],
  Events: ["events", "calendar", "order"],
  "Record book": ["prophecies", "teachings", "announcements"],
  Documents: ["documents", "images", "audio"],
  Sanctions: ["cases", "types"],
  "Reports & returns": ["operational", "financial", "transfers"],
};
const headquartersWorkflows = new Set(["payroll", "retirement", "payments", "subaccounts"]);
const individualModules = new Set(["Events", "Record book", "Documents"]);
const staffSource = new Set(["staff", "ordination"]);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const limit = 1000;
const columns = `r.id, r.workflow, r.title, r.status, to_char(r.record_date, 'YYYY-MM-DD') as date, r.detail,
  r.created_at as "createdAt", r.staff_person_id as "staffPersonId", person.title as "staffName"`;
type Membership = { name: string; tier: string; parentId: string | null; role: "owner" | "admin" | "viewer"; actor: string };
type Row = { id: string; workflow: string; title: string; status: string; date: string; detail: string; createdAt: Date; staffPersonId: string | null; staffName: string | null };

function moduleName(page: string): Module {
  if (typeof page !== "string" || !Object.hasOwn(modules, page)) throw new InvitationError(404, "Record section not found.");
  return page as Module;
}

function allowed(page: Module, member: Membership) {
  if (member.tier.toLowerCase() === "individual" && !individualModules.has(page)) {
    throw new InvitationError(403, "This section is unavailable in your workspace.");
  }
  if (page === "Sanctions" && member.parentId) throw new InvitationError(403, "This section is unavailable in your workspace.");
  const top = member.tier === "Field" || (!member.parentId && !["Area", "District", "Assembly"].includes(member.tier));
  return modules[page].filter((workflow) => top || !headquartersWorkflows.has(workflow));
}

export async function migrateModuleRecords(pool: Pool) {
  const schema = await readFile(new URL("../postgres/modules.sql", import.meta.url), "utf8");
  const db = await pool.connect();
  try {
    await db.query("begin");
    await db.query("select pg_advisory_xact_lock(52617, 1)");
    await db.query(schema);
    await db.query("commit");
  } catch (error) {
    await db.query("rollback");
    throw error;
  } finally {
    db.release();
  }
}

export function createModuleRecords(pool: Pool) {
  async function access<T>(workspace: string, user: string, write: boolean, work: (db: PoolClient, member: Membership) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const { rows: [member] } = await db.query<Membership>(
        `select w.name, w.tier, w.parent_id as "parentId", m.role, u.name as actor
         from app_workspace_member m join app_workspace w on w.id=m.workspace_id
         join "user" u on u.id=m.user_id where m.workspace_id=$1 and m.user_id=$2 for share of m`, [workspace, user],
      );
      if (!member) throw new InvitationError(404, "Workspace not found.");
      if (write && member.role === "viewer") throw new InvitationError(403, "Only owners and administrators can manage records.");
      const result = await work(db, member);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally { db.release(); }
  }

  function present(row: Row, workspaceCode: string, unit: string, page: Module) {
    const { staffPersonId, staffName, ...values } = row;
    return { ...values, workspaceCode, unit, page, reference: "SL-" + row.id.replaceAll("-", "").slice(0, 12).toUpperCase(),
      fields: staffPersonId ? { staff_person_id: staffPersonId, "Staff member": staffName ?? "" } : undefined };
  }

  async function recordById(db: PoolClient, workspace: string, page: string, id: string, lock = false) {
    const { rows: [record] } = await db.query<Row>(
      `select ${columns} from app_module_record r left join app_module_record person on person.id=r.staff_person_id and person.workspace_id=r.workspace_id
       where r.workspace_id=$1 and r.page=$2 and r.id=$3 ${lock ? "for update of r" : ""}`, [workspace, page, id],
    );
    if (!record) throw new InvitationError(404, "Record not found.");
    return record;
  }

  async function log(db: PoolClient, workspace: string, page: string, action: string, actor: string, title: string) {
    await db.query("insert into app_module_activity (workspace_id,page,action,actor,detail) values ($1,$2,$3,$4,$5)", [workspace, page, action, actor, title]);
  }

  return {
    list(workspace: string, user: string, section: string) {
      const page = moduleName(section);
      return access(workspace, user, false, async (db, member) => {
        const workflows = allowed(page, member);
        const { rows } = await db.query<Row>(
          `select ${columns} from app_module_record r left join app_module_record person on person.id=r.staff_person_id and person.workspace_id=r.workspace_id
           where r.workspace_id=$1 and r.page=$2 and r.workflow=any($3) order by r.created_at desc, r.id desc limit $4`,
          [workspace, page, workflows, limit + 1],
        );
        return { records: rows.slice(0, limit).map((row) => present(row, workspace, member.name, page)), truncated: rows.length > limit };
      });
    },
    create(workspace: string, user: string, section: string, body: unknown) {
      const page = moduleName(section);
      return access(workspace, user, true, async (db, member) => {
        const { staffPersonId, ...input } = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
        const { workflow, title, status, date, detail } = parseWorkspaceRecord(input, allowed(page, member));
        if (staffPersonId !== undefined) {
          if (page !== "Staff & roles" || workflow !== "appointments" || typeof staffPersonId !== "string" || !uuid.test(staffPersonId)) {
            throw new InvitationError(400, "Choose a valid staff member.");
          }
          const { rowCount } = await db.query(
            "select 1 from app_module_record where workspace_id=$1 and id=$2 and page='Staff & roles' and workflow=any($3) for share",
            [workspace, staffPersonId, [...staffSource]],
          );
          if (!rowCount) throw new InvitationError(404, "Staff member not found.");
        }
        const { rows: [created] } = await db.query<{id:string}>(
          `insert into app_module_record (workspace_id,page,workflow,title,status,record_date,detail,staff_person_id)
           values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`, [workspace, page, workflow, title, status, date, detail, staffPersonId ?? null],
        );
        await log(db, workspace, page, "Created record", member.actor, title);
        return { record: present(await recordById(db, workspace, page, created.id), workspace, member.name, page) };
      });
    },
    approve(workspace: string, user: string, section: string, id: string) {
      const page = moduleName(section);
      return access(workspace, user, true, async (db, member) => {
        const workflows = allowed(page, member);
        const row = await recordById(db, workspace, page, id, true);
        if (!workflows.includes(row.workflow)) throw new InvitationError(404, "Record not found.");
        if (row.status === "Approved") return { record: present(row, workspace, member.name, page) };
        if (!["Pending", "Draft"].includes(row.status)) throw new InvitationError(409, "Only draft or pending records can be approved.");
        await db.query("update app_module_record set status='Approved' where workspace_id=$1 and id=$2", [workspace, id]);
        await log(db, workspace, page, "Approved record", member.actor, row.title);
        return { record: present({ ...row, status: "Approved" }, workspace, member.name, page) };
      });
    },
    updateAppointment(workspace: string, user: string, id: string, body: unknown) {
      const page = "Staff & roles";
      return access(workspace, user, true, async (db, member) => {
        allowed(page, member);
        const row = await recordById(db, workspace, page, id, true);
        if (row.workflow !== "appointments" || !row.staffPersonId) throw new InvitationError(404, "Appointment not found.");
        const input = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
        const { title, detail } = parseWorkspaceRecord({ title: input.title, detail: input.detail, workflow: row.workflow, status: row.status, date: row.date }, ["appointments"]);
        await db.query("update app_module_record set title=$3, detail=$4 where workspace_id=$1 and id=$2", [workspace, id, title, detail]);
        await log(db, workspace, page, "Updated appointment", member.actor, title);
        return { record: present({ ...row, title, detail }, workspace, member.name, page) };
      });
    },
    audit(workspace: string, user: string) {
      return access(workspace, user, false, async (db, member) => {
        if (member.parentId || member.role === "viewer" || member.tier.toLowerCase() === "individual") throw new InvitationError(403, "This account cannot read the activity audit.");
        const { rows } = await db.query(
          `select * from (
             select id::text, action, actor, page, detail, occurred_at as "occurredAt"
             from app_module_activity where workspace_id=$1
             union all
             select p.id::text || '-created', 'Created membership record', coalesce(u.name,'Workspace user'), 'People', p.title, p.created_at
             from app_people_record p left join "user" u on u.id=p.created_by where p.workspace_id=$1
             union all
             select p.id::text || '-approved', 'Approved membership record', coalesce(u.name,'Workspace user'), 'People', p.title, p.approved_at
             from app_people_record p left join "user" u on u.id=p.approved_by where p.workspace_id=$1 and p.approved_at is not null
           ) a order by "occurredAt" desc, id desc limit $2`, [workspace, limit],
        );
        return { entries: rows };
      });
    },
  };
}
