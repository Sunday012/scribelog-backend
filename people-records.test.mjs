import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import pg from "pg";
import { createAuth } from "./dist/auth.js";
import { migratePostgres } from "./dist/migrate-postgres.js";
import { createPeopleRecords, parsePeopleRecord } from "./dist/people-records.js";

const base = { workflow: "members", title: "  Test Member  ", status: "Draft", date: "2024-02-29", detail: "  QA only  " };
const status = (expected) => (error) => error?.getStatus() === expected;

test("membership input is scoped, bounded and validates actual civil dates", () => {
  assert.deepEqual(parsePeopleRecord(base), { ...base, title: "Test Member", detail: "QA only" });
  assert.equal(parsePeopleRecord({ ...base, detail: undefined }).detail, "");
  for (const patch of [
    { workspaceCode: "other-workspace" }, { role: "owner" }, { attachment: "fake-path" },
    { title: " " }, { title: "A\u0000" }, { title: "X".repeat(141) }, { detail: "X".repeat(701) },
    { workflow: "finance" }, { date: "2026-02-29" }, { date: "2026-02-31" }, { status: "Administrator" },
  ]) assert.throws(() => parsePeopleRecord({ ...base, ...patch }), status(400));
});

test("Postgres membership records persist, remain tenant-scoped and enforce roles", {
  skip: !process.env.TEST_PEOPLE_DATABASE_URL && "Set TEST_PEOPLE_DATABASE_URL to an empty test database.",
  timeout: 20000,
}, async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_PEOPLE_DATABASE_URL });
  t.after(() => pool.end());
  const auth = createAuth({
    pool, origin: "http://127.0.0.1:5174", secret: randomBytes(32).toString("hex"),
    sendEmail: async () => {}, sendSms: async () => {},
  });
  await migratePostgres(pool, auth);
  await pool.query(await readFile(new URL("./postgres/people.sql", import.meta.url), "utf8"));
  const people = createPeopleRecords(pool);
  const { rows: [one, two] } = await pool.query("insert into app_workspace(name,tier) values ('Staging One','Headquarters'),('Staging Two','Headquarters') returning id");
  for (const actor of ["owner", "admin", "viewer", "other"]) {
    await pool.query('insert into "user"(id,name,email,"emailVerified","createdAt","updatedAt") values($1,$1,$2,true,now(),now())', [actor, actor + "@example.test"]);
  }
  await pool.query("insert into app_workspace_member(workspace_id,user_id,role) values($1,'owner','owner'),($1,'admin','admin'),($1,'viewer','viewer'),($2,'other','owner'),($2,'owner','owner')", [one.id, two.id]);

  assert.deepEqual(await people.list(one.id, "viewer"), { records: [], truncated: false });
  await assert.rejects(() => people.list(one.id, "other"), status(404));
  await assert.rejects(() => people.create(one.id, "viewer", base), status(403));
  await assert.rejects(() => people.create(one.id, "other", base), status(404));
  const { record: created } = await people.create(one.id, "admin", base);
  assert.equal(created.unit, "Staging One");
  assert.equal(created.workspaceCode, one.id);
  assert.equal(created.date, "2024-02-29");
  assert.equal(created.status, "Draft");
  assert.deepEqual(await createPeopleRecords(pool).list(one.id, "viewer"), { records: [created], truncated: false });
  assert.deepEqual(await people.list(two.id, "owner"), { records: [], truncated: false });
  await assert.rejects(() => people.approve(two.id, "owner", created.id), status(404));
  await assert.rejects(() => people.approve(one.id, "viewer", created.id), status(403));
  await assert.rejects(() => people.approve(one.id, "other", created.id), status(404));
  const { record: approved } = await people.approve(one.id, "owner", created.id);
  assert.equal(approved.status, "Approved");
  assert.deepEqual((await people.approve(one.id, "admin", created.id)).record, approved);
  const { rows: [audit] } = await pool.query("select approved_by from app_people_record where id=$1", [created.id]);
  assert.equal(audit.approved_by, "owner");
  const { record: active } = await people.create(one.id, "owner", {...base, workflow:"baptism", status:"Active"});
  await assert.rejects(() => people.approve(one.id, "admin", active.id), status(409));
  await pool.query("delete from app_workspace_member where workspace_id=$1 and user_id='admin'", [one.id]);
  await assert.rejects(() => people.create(one.id, "admin", base), status(404));
});
