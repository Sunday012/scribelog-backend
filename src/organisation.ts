import { readFile } from "node:fs/promises";
import type { Pool, PoolClient } from "pg";
import { InvitationError } from "./invitation-error.js";

type Level = { id: string; name: string };
type Unit = { id: string; name: string; tier: string; parent_id: string | null; organisation_level_id: string | null; fac_code?: string | null };
type Role = "owner" | "admin" | "viewer";

const mainBranch = "Main Branch";
const defaults: Level[] = [{ id: "headquarters", name: mainBranch }, { id: "branch", name: "Branch" }];
const idFormat = /^(headquarters|branch|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const label = (value: unknown, max: number) => typeof value === "string" && value.trim().length >= 2 && value.trim().length <= max && !/[\u0000-\u001f\u007f]/.test(value)
  ? value.trim() : null;

function mainBranchName(name: string) {
  const suffix = name.trim()
    .replace(/^main\s+branch\b(?:\s*[-–—:]\s*|\s*)/i, "")
    .replace(/^headquarters?$/i, "")
    .trim();
  return suffix ? `${mainBranch} - ${suffix}` : mainBranch;
}

export function validateOrganisationLevels(raw: unknown): Level[] {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > 12) throw new InvitationError(400, "Use between 2 and 12 church levels.");
  const result = raw.map((item) => {
    const supplied = label(item?.name, 60);
    const name = supplied && item?.id === "headquarters" ? label(mainBranchName(supplied), 60) : supplied;
    if (!name || typeof item?.id !== "string" || !idFormat.test(item.id)) {
      throw new InvitationError(400, "Give each level a valid name.");
    }
    return { id: item.id, name };
  });
  if (result[0].id !== "headquarters" || new Set(result.map((level) => level.id)).size !== result.length ||
      new Set(result.map((level) => level.name.toLowerCase())).size !== result.length) {
    throw new InvitationError(400, "Keep the main branch first and give each level a unique name.");
  }
  return result;
}

function position(unit: Unit, levels: Level[]) {
  if (!unit.parent_id) return 0;
  return levels.findIndex(({ id, name }) => unit.organisation_level_id
    ? id === unit.organisation_level_id
    : name.toLowerCase() === unit.tier.toLowerCase() || id === unit.tier.toLowerCase());
}

export async function organisationRoot(db: PoolClient, workspaceId: string) {
  const { rows: [root] } = await db.query<{ id: string }>(
    `with recursive ancestors(id, parent_id) as (
       select id, parent_id from app_workspace where id = $1
       union select w.id, w.parent_id from app_workspace w join ancestors a on w.id = a.parent_id
     ) select id from ancestors where parent_id is null`, [workspaceId],
  );
  if (!root) throw new InvitationError(409, "The workspace structure is unavailable.");
  return root;
}

export async function organisationLevels(db: PoolClient, rootId: string) {
  const { rows: [config] } = await db.query<{ levels: Level[] }>(
    "select levels from app_workspace_organisation where root_workspace_id = $1", [rootId],
  );
  return config?.levels.map((level) => level.id === "headquarters" ? { ...level, name: mainBranchName(level.name) } : level) ?? defaults;
}

async function levelsWithFacCodes(db: PoolClient, rootId: string, levels: Level[]) {
  // Call in hierarchy order so coincident abbreviations get consistent suffixes.
  const coded: (Level & { facCode: string })[] = [];
  for (const level of levels) {
    const { rows: [item] } = await db.query<{ code: string }>(
      "select app_fac_tier_code($1, $2, $3) as code", [rootId, level.id, level.name],
    );
    coded.push({ ...level, facCode: item.code });
  }
  return coded;
}

export function organisationChildLevels(parent: Unit, levels: Level[]) {
  const index = position(parent, levels);
  return index < 0 ? [] : levels.slice(index + 1);
}

export async function organisationChildLevel(db: PoolClient, parent: Unit, rootId: string, levelId: unknown) {
  const level = organisationChildLevels(parent, await organisationLevels(db, rootId)).find(({ id }) => id === levelId);
  if (!level) throw new InvitationError(400, "Choose a valid level below this workspace.");
  return level;
}

export async function insertChurchUnit(db: PoolClient, parentId: string, level: Level, rawName: unknown) {
  const name = label(rawName, 100);
  if (!name) throw new InvitationError(400, "Enter a church unit name between 2 and 100 characters.");
  const { rowCount: duplicate } = await db.query(
    "select 1 from app_workspace where parent_id = $1 and lower(name) = lower($2)", [parentId, name],
  );
  if (duplicate) throw new InvitationError(409, "A church unit with this name already exists here.");
  const { rows: [unit] } = await db.query<Unit>(
    `insert into app_workspace (name, tier, parent_id, organisation_level_id)
     values ($1, $2, $3, $4) returning *`, [name, level.name, parentId, level.id],
  );
  return unit;
}

export async function migrateFacCodes(pool: Pool) {
  await pool.query(await readFile(new URL("../postgres/fac-codes.sql", import.meta.url), "utf8"));
}

export function createOrganisation(pool: Pool) {
  async function transaction<T>(callback: (db: PoolClient) => Promise<T>) {
    const db = await pool.connect();
    try {
      await db.query("begin");
      const result = await callback(db);
      await db.query("commit");
      return result;
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally { db.release(); }
  }

  async function access(db: PoolClient, workspace: string, user: string, write: boolean) {
    const { rows: [current] } = await db.query<Unit & { role: Role }>(
      `select w.*, m.role from app_workspace w join app_workspace_member m on m.workspace_id = w.id
       where w.id = $1 and m.user_id = $2 for share of m`, [workspace, user],
    );
    if (!current) throw new InvitationError(404, "Workspace not found.");
    if (write && current.role === "viewer") throw new InvitationError(403, "Only owners and admins can change the organisation.");
    const root = await organisationRoot(db, workspace);
    if (write) await db.query("select id from app_workspace where id = $1 for no key update", [root.id]);
    return { current, root };
  }

  async function subtree(db: PoolClient, id: string, max?: number) {
    const { rows } = await db.query<Unit>(
      `with recursive units(id, name, tier, parent_id, organisation_level_id, fac_code) as (
         select id, name, tier, parent_id, organisation_level_id, fac_code from app_workspace where id = $1
         union select w.id, w.name, w.tier, w.parent_id, w.organisation_level_id, w.fac_code from app_workspace w
           join units u on w.parent_id = u.id
       ) select * from units where id <> $1 order by lower(name), id limit $2`, [id, max ?? null],
    );
    return rows;
  }

  return {
    read(workspace: string, user: string) {
      return transaction(async (db) => {
        const { current, root } = await access(db, workspace, user, false);
        const levels = await organisationLevels(db, root.id);
        const units = await subtree(db, workspace, 501);
        return {
          levels: await levelsWithFacCodes(db, root.id, levels), units: units.slice(0, 500), truncated: units.length > 500,
          canEditLevels: !current.parent_id && current.role !== "viewer",
          canCreateUnit: current.role !== "viewer" && position(current, levels) >= 0 && position(current, levels) < levels.length - 1,
          parentLevelIndex: position(current, levels),
        };
      });
    },
    saveLevels(workspace: string, user: string, rawLevels: unknown) {
      return transaction(async (db) => {
        const { current, root } = await access(db, workspace, user, true);
        if (current.parent_id) throw new InvitationError(403, "Edit the hierarchy from the main branch.");
        const levels = validateOrganisationLevels(rawLevels);
        const previous = await organisationLevels(db, root.id);
        const units = await subtree(db, workspace);
        const nextPositions = new Map(levels.map(({ id }, index) => [id, index]));
        const previousIds = new Map(units.flatMap((unit) => {
          const oldLevel = previous[position(unit, previous)];
          return oldLevel ? [[unit.id, oldLevel.id] as const] : [];
        }));
        for (const unit of units) {
          const id = previousIds.get(unit.id);
          if (!id) continue; // Legacy custom tier with no configured level.
          const nextIndex = nextPositions.get(id);
          if (nextIndex === undefined) throw new InvitationError(409, "A church unit still uses a level you removed.");
          const parentId = unit.parent_id === root.id ? "headquarters" : previousIds.get(unit.parent_id!);
          const parentIndex = parentId ? nextPositions.get(parentId) : undefined;
          if (parentIndex !== undefined && parentIndex >= nextIndex) {
            throw new InvitationError(409, "Keep parent levels before child levels.");
          }
        }
        await db.query(
          `insert into app_workspace_organisation (root_workspace_id, levels) values ($1, $2::jsonb)
           on conflict (root_workspace_id) do update set levels = excluded.levels`,
          [root.id, JSON.stringify(levels)],
        );
        // Keep tier labels used by the workspace switcher up to date, including mapped legacy units.
        for (const level of levels.slice(1)) {
          const ids = units.filter((unit) => previousIds.get(unit.id) === level.id &&
            (unit.tier !== level.name || !unit.organisation_level_id)).map(({id}) => id);
          if (ids.length) await db.query("update app_workspace set tier = $1, organisation_level_id = $2 where id = any($3::uuid[])", [level.name, level.id, ids]);
        }
        return { levels: await levelsWithFacCodes(db, root.id, levels) };
      });
    },
    createUnit(workspace: string, user: string, body: { name?: unknown; levelId?: unknown } | undefined) {
      return transaction(async (db) => {
        const { current, root } = await access(db, workspace, user, true);
        const level = await organisationChildLevel(db, current, root.id, body?.levelId);
        const unit = await insertChurchUnit(db, workspace, level, body?.name);
        // Owners retain stewardship. Only the acting admin is copied; viewers are never inherited.
        await db.query(`insert into app_workspace_member(workspace_id, user_id, role)
          select $1, user_id, role from app_workspace_member
          where workspace_id = $2 and (role = 'owner' or (role = 'admin' and user_id = $3))`, [unit.id, workspace, user]);
        return { unit };
      });
    },
  };
}
