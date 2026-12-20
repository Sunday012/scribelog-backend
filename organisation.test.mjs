import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { createOrganisation, migrateFacCodes, validateOrganisationLevels } from "./dist/organisation.js";

const valid = [{id: "headquarters", name: "Main Branch"}, {id: "branch", name: "Parish"}];
const subLevel = {id: "163aadd8-9877-4d26-965c-f9530ee03b4b", name: "Assembly"};

test("hierarchy names are validated and the root stays first", () => {
  assert.deepEqual(validateOrganisationLevels(valid), valid);
  assert.equal(validateOrganisationLevels([{ ...valid[0], name: "National" }, valid[1]])[0].name, "Main Branch - National");
  assert.equal(validateOrganisationLevels([{ ...valid[0], name: "Main Branch — National" }, valid[1]])[0].name, "Main Branch - National");
  assert.equal(validateOrganisationLevels([{ ...valid[0], name: "Headquarters" }, valid[1]])[0].name, "Main Branch");
  assert.equal(validateOrganisationLevels([valid[0], { ...valid[1], name: "National" }])[1].name, "National");
  assert.throws(() => validateOrganisationLevels([{ ...valid[0], name: "N".repeat(47) }, valid[1]]), (error) => error.getStatus() === 400);
  for (const bad of [[...valid].reverse(), [valid[0], {...valid[1], name:"MAIN BRANCH"}], [valid[0], {...valid[1], name:"A\u0000B"}], [valid[0], valid[0]]]) {
    assert.throws(() => validateOrganisationLevels(bad), (error) => error.getStatus() === 400);
  }
});

test("organisation persists units and tiers with workspace scope and role checks", {
  skip: !process.env.ORGANISATION_TEST_DATABASE_URL && "Set ORGANISATION_TEST_DATABASE_URL to an empty test database.",
}, async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.ORGANISATION_TEST_DATABASE_URL });
  t.after(() => pool.end());
  await pool.query('create table "user" (id text primary key)');
  await pool.query(await readFile(new URL("./postgres/workspaces.sql", import.meta.url), "utf8"));
  const migration = await readFile(new URL("./postgres/organisation.sql", import.meta.url), "utf8");
  await pool.query(migration);
  await pool.query(migration); // Idempotent.
  await pool.query(`insert into "user" (id) values ('owner'), ('admin'), ('viewer'), ('external')`);
  const { rows: [root, external] } = await pool.query(`
    insert into app_workspace (name,tier) values ('Test church','Headquarters'),('Other church','Headquarters') returning id`);
  await pool.query(`insert into app_workspace_member (workspace_id,user_id,role) values
    ($1,'owner','owner'), ($1,'admin','admin'), ($1,'viewer','viewer'), ($2,'external','owner')`, [root.id, external.id]);
  const { rows: [oldUnit] } = await pool.query(
    "insert into app_workspace (name, tier, parent_id) values ('Old Branch', 'Branch', $1) returning id", [external.id],
  );
  await migrateFacCodes(pool);
  await migrateFacCodes(pool);
  const api = createOrganisation(pool);
  assert.equal((await api.read(external.id, "external")).units[0].fac_code, "FAC-OTHE-BR-01");
  const status = (code) => (error) => error.getStatus() === code;
  await assert.rejects(api.read(root.id, "external"), status(404));
  await assert.rejects(api.createUnit(root.id, "viewer", {name:"Denied", levelId:"branch"}), status(403));
  await assert.rejects(api.saveLevels(root.id, "viewer", valid), status(403));
  assert.equal((await api.read(root.id,"viewer")).canCreateUnit, false);
  const configuredLevels = (await api.saveLevels(root.id, "admin", [...valid, subLevel])).levels;
  assert.deepEqual(configuredLevels.map(({ facCode }) => facCode), ["FAC-TEST-HQ", "FAC-TEST-BR", "FAC-TEST-AS"]);

  const { unit } = await api.createUnit(root.id, "admin", {name:"Ibom Parish", levelId:"branch"});
  assert.equal(unit.parent_id, root.id);
  assert.equal(unit.tier, "Parish");
  assert.equal(unit.fac_code, "FAC-TEST-BR-01");
  assert.equal((await api.read(unit.id, "owner")).canCreateUnit, true);
  assert.equal((await api.read(unit.id, "admin")).canEditLevels, false);
  await assert.rejects(api.read(unit.id, "viewer"), status(404));
  await assert.rejects(api.createUnit(unit.id, "owner", {name:"Wrong tier", levelId:"branch"}), status(400));
  await assert.rejects(api.createUnit(root.id, "owner", {name:"ibom parish", levelId:"branch"}), status(409));
  await assert.rejects(api.saveLevels(unit.id,"owner",valid), status(403));
  const { unit: nested } = await api.createUnit(unit.id,"owner",{name:"Staging Assembly",levelId:subLevel.id});
  assert.equal(nested.parent_id, unit.id);
  assert.equal(nested.fac_code, "FAC-TEST-AS-01");
  assert.equal((await api.read(unit.id, "owner")).units[0].fac_code, nested.fac_code);
  const rootOrg = await api.read(root.id,"viewer");
  assert.deepEqual(rootOrg.units.map(({id})=>id), [unit.id,nested.id]);
  assert.deepEqual((await api.read(external.id,"external")).units.map(({ id }) => id), [oldUnit.id]);
  await assert.rejects(api.saveLevels(root.id,"owner",valid), status(409));
  await assert.rejects(api.saveLevels(root.id,"owner",[valid[0],subLevel,valid[1]]), status(409));
  await api.saveLevels(root.id,"owner",[{...valid[0],name:"National"},{...valid[1],name:"Diocese"},subLevel]);
  await migrateFacCodes(pool);
  const renamedLevels = (await api.read(root.id,"owner")).levels;
  assert.equal(renamedLevels.find(({ id }) => id === "branch").facCode, "FAC-TEST-BR");
  assert.equal(renamedLevels[0].facCode, "FAC-TEST-HQ");
  assert.equal(renamedLevels[0].name, "Main Branch - National");
  const renamed = (await api.read(root.id,"owner")).units.find(({ id }) => id === unit.id);
  assert.equal(renamed.tier, "Diocese");
  assert.equal(renamed.fac_code, unit.fac_code);
  const peers = await Promise.all(["First Diocese", "Second Diocese"].map((name) => api.createUnit(root.id, "owner", { name, levelId: "branch" })));
  assert.deepEqual(peers.map(({ unit }) => unit.fac_code).sort(), ["FAC-TEST-BR-02", "FAC-TEST-BR-03"]);
});
