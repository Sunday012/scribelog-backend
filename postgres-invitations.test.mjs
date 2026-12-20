import { createServer } from "node:net";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import pg from "pg";
import { createAuth } from "./dist/auth.js";
import { createInvitations } from "./dist/invitations.js";
import { createModuleRecords } from "./dist/module-records.js";
import { createPeopleRecords } from "./dist/people-records.js";
import { createOrganisation } from "./dist/organisation.js";
import { migratePostgres } from "./dist/migrate-postgres.js";
import { createApp } from "./dist/app.js";

test("Better Auth sessions can issue, copy, redeem, list, and revoke workspace invitations", {
  skip: !process.env.TEST_DATABASE_URL && "Set TEST_DATABASE_URL to an empty test database.",
  timeout: 60000,
}, async (t) => {
  const pool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  t.after(() => pool.end());
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((resolve, reject) => reservation.close((error) => error ? reject(error) : resolve()));
  const origin = `http://127.0.0.1:${port}`;
  const emailLinks = new Map();
  const smsCodes = new Map();
  const invitationsSent = [];
  const sendEmail = async (to, subject, url, content, key) => {
    invitationsSent.push({ to, subject, url, content, key });
    if (to === "unconfirmed@example.test") throw new Error("Synthetic delivery error");
  };
  const secret = randomBytes(32).toString("hex");
  const auth = createAuth({
    pool, origin, secret,
    sendEmail: async (address, subject, url, content) => emailLinks.set(address, { subject, url, content }),
    sendSms: async (phone, code) => smsCodes.set(phone, code),
  });
  await migratePostgres(pool, auth);
  const app = await createApp({ pool, auth, sendEmail, invitations: createInvitations(pool, secret), people: createPeopleRecords(pool), modules: createModuleRecords(pool), organisation: createOrganisation(pool), origin, trustedProxyIp: "127.0.0.1" });
  await app.listen(port, "127.0.0.1");
  t.after(() => app.close());

  async function request(path, { method = "GET", data, cookie, clientIp } = {}) {
    const response = await fetch(new URL(path, origin), {
      method, redirect: "manual",
      headers: { Origin: origin, ...(clientIp ? { "X-Forwarded-For": clientIp } : {}), ...(cookie ? { Cookie: cookie } : {}), ...(data ? { "Content-Type": "application/json" } : {}) },
      body: data ? JSON.stringify(data) : undefined,
    });
    return { status: response.status, cacheControl: response.headers.get("cache-control"), body: await response.json().catch(() => null), cookie: response.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ") };
  }

  let nextClient = 1;
  async function register(email) {
    const clientIp = `192.0.2.${nextClient++}`;
    const password = "test-password-for-integration";
    const signup = await request("/api/auth/sign-up/email", { method: "POST", clientIp, data: { email, name: email.split("@")[0], password } });
    assert.equal(signup.status, 200, JSON.stringify(signup.body));
    const message = emailLinks.get(email);
    assert.equal(message?.subject, "Verify your Scribe Log email");
    assert.ok(message.content.text.includes(message.url));
    const buttonUrl = message.content.html.match(/<a href="([^"]+)"[\s\S]*?>Verify email<\/a>/)?.[1];
    assert.equal(buttonUrl?.replaceAll("&amp;", "&"), message.url);
    assert.equal(message.content.html.includes(message.url), false);
    await request(buttonUrl.replaceAll("&amp;", "&"), { clientIp });
    const signIn = await request("/api/auth/sign-in/email", { method: "POST", clientIp, data: { email, password } });
    assert.equal(signIn.status, 200, JSON.stringify(signIn.body));
    return { id: signIn.body.user.id, cookie: signIn.cookie };
  }

  async function registerPhone(phone) {
    const send = await request("/api/auth/phone-number/send-otp", { method: "POST", data: { phoneNumber: phone } });
    assert.equal(send.status, 200, JSON.stringify(send.body));
    const verify = await request("/api/auth/phone-number/verify", { method: "POST", data: { phoneNumber: phone, code: smsCodes.get(phone) } });
    assert.equal(verify.status, 200, JSON.stringify(verify.body));
    assert.ok(verify.cookie);
    return { id: verify.body.user.id, cookie: verify.cookie };
  }

  const owner = await register("owner@example.test");
  const other = await register("other@example.test");
  const phoneOnly = await registerPhone("+2348000000001");
  const { rows: [root] } = await pool.query("insert into app_workspace (name,tier) values ('Grace Church','Headquarters') returning id");
  const { rows: [area] } = await pool.query("insert into app_workspace (name,tier,parent_id) values ('North Area','Area',$1) returning id", [root.id]);
  await pool.query("insert into app_workspace_member (workspace_id,user_id,role) values ($1,$3,'owner'),($2,$3,'owner')", [root.id, area.id, owner.id]);
  const route = `/api/workspaces/${area.id}/invitations`;
  const issue = (data) => request(route, { method: "POST", data, cookie: owner.cookie });
  const redeem = (code, cookie) => request("/api/invitations/redeem", { method: "POST", data: { code }, cookie });
  const verify = (code) => request("/api/invitations/verify", { method: "POST", data: { code } });
  const history = () => request(route, { cookie: owner.cookie });
  const copy = (id, cookie, base = route) => request(`${base}/${id}/copy-code`, { method: "POST", cookie, data: {} });

  assert.equal((await request(route)).status, 401);
  assert.equal((await request(route, { cookie: other.cookie })).status, 403);
  assert.equal((await issue({ role: "owner" })).status, 400);
  const code = await issue({ role: "viewer" });
  assert.equal(code.status, 201, JSON.stringify(code.body));
  assert.equal(invitationsSent.length, 0);
  const forbiddenSend = await request(route, { method: "POST", data: { email: "recipient@example.test" }, cookie: other.cookie });
  assert.equal(forbiddenSend.status, 403);
  assert.equal(invitationsSent.length, 0);
  assert.equal(code.body.workspace.tier, "Area");
  assert.equal(code.body.workspace.name, "North Area");
  assert.match(code.body.code, /^SL(?:-[2-9A-HJ-NP-Z]{6}){4}$/);
  assert.equal((await verify("incomplete")).status, 400);
  assert.equal((await verify(randomBytes(32).toString("hex"))).status, 409);
  const verification = await verify(code.body.code.toLowerCase());
  assert.equal(verification.status, 200);
  assert.deepEqual(verification.body, { valid: true });
  assert.equal((await redeem(code.body.code)).status, 401);
  const before = await history();
  assert.equal(before.body.invitations[0].status, "Active");
  assert.equal(JSON.stringify(before.body).includes(code.body.code), false);
  assert.equal(before.body.invitations[0].can_copy, true);
  assert.equal(before.body.invitations[0].protected_code, undefined);
  const copied = await copy(code.body.id, owner.cookie);
  assert.equal(copied.status, 200);
  assert.equal(copied.cacheControl, "no-store");
  assert.deepEqual(copied.body, { code: code.body.code });
  assert.equal((await copy(code.body.id)).status, 401);
  assert.equal((await copy(code.body.id, other.cookie)).status, 403);
  assert.equal((await copy(code.body.id, owner.cookie, `/api/workspaces/${root.id}/invitations`)).status, 404);
  const { rows: [stored] } = await pool.query("select protected_code from app_workspace_invitation where id=$1", [code.body.id]);
  assert.equal(stored.protected_code.includes(Buffer.from(code.body.code)), false);

  const first = await redeem(code.body.code.toLowerCase().replaceAll("-", " "), phoneOnly.cookie);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.workspaceId, area.id);
  assert.equal((await copy(code.body.id, owner.cookie)).status, 404);
  assert.equal((await history()).body.invitations.find((row) => row.id === code.body.id).can_copy, false);
  assert.equal((await verify(code.body.code)).status, 409);
  assert.equal((await redeem(code.body.code, other.cookie)).status, 409);
  assert.deepEqual((await request("/api/workspaces", { cookie: phoneOnly.cookie })).body.workspaces.map(({ id, role }) => [id, role]), [[area.id, "viewer"]]);

  const renewed = await issue({ email: "other@example.test", role: "admin" });
  assert.equal(renewed.status, 201);
  assert.equal(renewed.body.emailStatus, "sent");
  assert.equal(invitationsSent.length, 1);
  const sent = invitationsSent[0];
  assert.equal(sent.to, "other@example.test");
  assert.equal(sent.subject, "Your Scribe Log invitation");
  assert.equal(sent.key, `workspace-invite/${renewed.body.id}`);
  const inviteUrl = new URL(sent.url);
  assert.equal(inviteUrl.origin, origin);
  assert.equal(inviteUrl.pathname, "/invite");
  assert.equal(inviteUrl.search, "");
  assert.equal(new URLSearchParams(inviteUrl.hash.slice(1)).get("invitation"), renewed.body.code);
  assert.ok(sent.content.text.includes(sent.url));
  assert.ok(sent.content.text.includes("join North Area as an admin"));
  const failed = await issue({ email: "unconfirmed@example.test" });
  assert.equal(failed.status, 201);
  assert.equal(failed.body.emailStatus, "unconfirmed");
  assert.deepEqual((await copy(failed.body.id, owner.cookie)).body, { code: failed.body.code });
  assert.equal((await verify(failed.body.code)).status, 200);
  assert.equal((await redeem(renewed.body.code, phoneOnly.cookie)).status, 409);
  const replacement = await issue({ email: "other@example.test", role: "viewer" });
  assert.equal(replacement.status, 201);
  assert.equal((await redeem(renewed.body.code, other.cookie)).status, 409);
  assert.equal((await request(`${route}/${replacement.body.id}`, { method: "DELETE", cookie: owner.cookie })).status, 204);
  assert.equal((await verify(replacement.body.code)).status, 409);
  assert.equal((await copy(replacement.body.id, owner.cookie)).status, 404);
  assert.equal((await redeem(replacement.body.code, other.cookie)).status, 409);

  const expired = await issue({});
  await pool.query("update app_workspace_invitation set expires_at = now() - interval '1 second' where id = $1", [expired.body.id]);
  assert.equal((await verify(expired.body.code)).status, 409);
  assert.equal((await copy(expired.body.id, owner.cookie)).status, 404);
  assert.equal((await redeem(expired.body.code, other.cookie)).status, 409);
  const rival = await register("rival@example.test");
  const racing = await issue({});
  const results = await Promise.all([redeem(racing.body.code, other.cookie), redeem(racing.body.code, rival.cookie)]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [200, 409]);

  const legacyCode = randomBytes(32).toString("hex");
  const { rows: [legacy] } = await pool.query(
    "insert into app_workspace_invitation (workspace_id, invited_by, role, token_hash) values ($1, $2, 'viewer', $3) returning id",
    [root.id, owner.id, createHash("sha256").update(legacyCode).digest()],
  );
  assert.equal((await verify(legacyCode.toUpperCase())).status, 200);
  assert.equal((await copy(legacy.id, owner.cookie, `/api/workspaces/${root.id}/invitations`)).status, 409);
  const legacyJoin = await redeem(legacyCode.toUpperCase(), other.cookie);
  assert.equal(legacyJoin.status, 200);
  assert.equal(legacyJoin.body.workspaceId, root.id);

  const oldCode = randomBytes(32).toString("hex");
  const { rows: [oldInvite] } = await pool.query(
    "insert into app_workspace_invitation (workspace_id, invited_by, role, token_hash) values ($1,$2,'viewer',$3) returning id, expires_at",
    [area.id, owner.id, createHash("sha256").update(oldCode).digest()],
  );
  const replaceCode = (cookie) => request(`${route}/${oldInvite.id}/replace-code`, { method: "POST", cookie, data: {} });
  assert.equal((await replaceCode(other.cookie)).status, 403);
  const replaced = await replaceCode(owner.cookie);
  assert.equal(replaced.status, 200);
  assert.equal((await verify(oldCode)).status, 409);
  assert.equal((await verify(replaced.body.code)).status, 200);
  assert.deepEqual((await copy(oldInvite.id, owner.cookie)).body, replaced.body);
  assert.equal((await replaceCode(owner.cookie)).status, 409);
  assert.equal((await history()).body.invitations.find(({ id }) => id === oldInvite.id).expires_at, oldInvite.expires_at.toISOString());

  const statuses = (await history()).body.invitations.map(({ status }) => status);
  assert.ok(statuses.includes("Used") && statuses.includes("Revoked") && statuses.includes("Expired"));

  await t.test("Organisation and People endpoints persist records only in the authorized workspace", async () => {
    const rootApi = `/api/workspaces/${root.id}`;
    const areaApi = `/api/workspaces/${area.id}`;
    const organisation = `${rootApi}/organisation`;
    const people = `${rootApi}/people`;
    const write = (path, data, actor = owner) => request(path, { method: "POST", data, cookie: actor.cookie });
    const read = (path, actor = owner) => request(path, { cookie: actor.cookie });
    const levels = [{ id: "headquarters", name: "Main branch" }, { id: "branch", name: "Branch" }];
    assert.equal((await request(organisation)).status, 401);
    assert.equal((await read(organisation, phoneOnly)).status, 404);
    assert.equal((await write(`${organisation}/levels`, { levels }, other)).status, 403);
    const saved = await write(`${organisation}/levels`, { levels });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));
    const unit = await write(`${organisation}/units`, { name: "Synthetic Branch", levelId: "branch" });
    assert.equal(unit.status, 201, JSON.stringify(unit.body));
    const reloaded = await read(organisation);
    assert.ok(reloaded.body.units.some(({ id }) => id === unit.body.unit.id));
    assert.equal((await read(organisation, other)).body.canEditLevels, false);

    assert.equal((await request(people)).status, 401);
    assert.equal((await read(people, phoneOnly)).status, 404);
    const draft = { workflow: "members", title: "Synthetic Member", status: "Draft", date: "2026-12-20", detail: "" };
    assert.equal((await write(people, draft, other)).status, 403);
    const added = await write(people, draft);
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const record = added.body.record;
    assert.equal((await read(people, other)).body.records[0].id, record.id);
    assert.equal((await read(`${areaApi}/people`)).body.records.length, 0);
    assert.equal((await write(`${areaApi}/people/${record.id}/approve`, {})).status, 404);
    assert.equal((await write(`${people}/${record.id}/approve`, {}, other)).status, 403);
    assert.equal((await write(`${people}/${record.id}/approve`, {})).body.record.status, "Approved");
    assert.equal((await read(people)).body.records[0].status, "Approved");
  });

  await t.test("connected dashboard sections persist scoped records and enforce workspace roles", async () => {
    await pool.query("insert into app_workspace_member (workspace_id,user_id,role) values ($1,$2,'admin')", [root.id, rival.id]);
    const recordsPath = (workspace, page, action = "") =>
      `/api/workspaces/${workspace}/records${action}?page=${encodeURIComponent(page)}`;
    const read = (path, actor) => request(path, { cookie: actor?.cookie });
    const post = (path, data, actor) => request(path, { method: "POST", data, cookie: actor.cookie });
    const workflows = {
      "Staff & roles": "staff",
      "Ministry plan": "drafts",
      Attendance: "services",
      Finance: "account-book",
      Assets: "land",
      Meetings: "minutes",
      Events: "events",
      "Record book": "teachings",
      Documents: "documents",
      Sanctions: "cases",
      "Reports & returns": "operational",
    };
    const input = (workflow, title) => ({ workflow, title, status: "Draft", date: "2026-12-20", detail: "Test notes" });
    const ministry = recordsPath(root.id, "Ministry plan");
    assert.equal((await read(ministry)).status, 401);
    assert.equal((await read(ministry, phoneOnly)).status, 404);
    assert.equal((await post(ministry, input("drafts", "Viewer plan"), other)).status, 403);

    let staffId;
    for (const [page, workflow] of Object.entries(workflows)) {
      const route = recordsPath(root.id, page);
      const title = `Test ${page} record`;
      const created = await post(route, input(workflow, title), rival);
      assert.equal(created.status, 201, JSON.stringify(created.body));
      const { id } = created.body.record;
      if (page === "Staff & roles") staffId = id;
      const listed = await read(route, other);
      assert.equal(listed.status, 200, JSON.stringify(listed.body));
      assert.deepEqual(listed.body.records.map((record) => [record.id, record.title]), [[id, title]]);
      const approve = recordsPath(root.id, page, `/${id}/approve`);
      assert.equal((await post(approve, {}, other)).status, 403);
      assert.equal((await post(approve, {}, rival)).body.record.status, "Approved");
    }

    assert.equal((await read(recordsPath(area.id, "Ministry plan"), owner)).body.records.length, 0);
    assert.equal((await read(recordsPath(area.id, "Sanctions"), owner)).status, 403);
    assert.equal((await post(recordsPath(area.id, "Finance"), input("payments", "Branch payment"), owner)).status, 400);
    const appointment = { ...input("appointments", "Test appointment"), staffPersonId: staffId };
    assert.equal((await post(recordsPath(area.id, "Staff & roles"), appointment, owner)).status, 404);
    const linked = await post(recordsPath(root.id, "Staff & roles"), appointment, rival);
    assert.equal(linked.status, 201);
    assert.equal(linked.body.record.fields.staff_person_id, staffId);
    const edited = await post(`/api/workspaces/${root.id}/appointments/${linked.body.record.id}`, {
      title: "Updated appointment", detail: "Test update",
    }, rival);
    assert.equal(edited.body.record.title, "Updated appointment");
    const audit = `/api/workspaces/${root.id}/activity`;
    assert.equal((await read(audit, other)).status, 403);
    const result = await read(audit, owner);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.ok(result.body.entries.some((entry) => entry.page === "Ministry plan" && entry.action === "Approved record" && entry.actor === "rival"));
  });

  await t.test("code-only admins and pastor setup codes stay within the owner-selected workspace and tier", async () => {
    const pastor = await register("pastor@example.test");
    const zone = "74a54142-f1ab-4e51-b58c-f6b5eb57ed03";
    const district = "e3c169e3-3244-4d65-b622-40ce884d425e";
    const addLevels = await request(`/api/workspaces/${root.id}/organisation/levels`, {
      method: "POST", cookie: owner.cookie,
      data: { levels: [{ id: "headquarters", name: "Main branch" }, { id: zone, name: "Zone" }, { id: district, name: "District" }, { id: "branch", name: "Branch" }] },
    });
    assert.equal(addLevels.status, 200, JSON.stringify(addLevels.body));
    const rootInvites = `/api/workspaces/${root.id}/invitations`;
    const rootIssue = (data, actor = owner) => request(rootInvites, { method: "POST", data, cookie: actor.cookie });
    assert.equal((await rootIssue({ role: "viewer", setupLevelId: zone })).status, 400);
    assert.equal((await rootIssue({ role: "admin", setupLevelId: "headquarters" })).status, 400);
    assert.equal((await rootIssue({ role: "admin", setupLevelId: zone }, phoneOnly)).status, 403);
    const directDistrictAdmin = await register("main-branch-district-admin@example.test");
    const directDistrict = await rootIssue({ role: "admin", setupLevelId: district });
    assert.equal(directDistrict.status, 201, JSON.stringify(directDistrict.body));
    assert.equal(directDistrict.body.setupTier, "District");
    assert.equal((await verify(directDistrict.body.code)).status, 200);
    assert.deepEqual((await copy(directDistrict.body.id, owner.cookie, rootInvites)).body, { code: directDistrict.body.code });
    const activeHistory = (await request(rootInvites, { cookie: owner.cookie })).body.invitations;
    assert.ok(activeHistory.some((item) => item.id === directDistrict.body.id && item.status === "Active" && item.setup_tier === "District"));
    const createdDistrict = await request("/api/invitations/redeem", { method: "POST", cookie: directDistrictAdmin.cookie,
      data: { code: directDistrict.body.code, churchName: "Main Branch District" } });
    assert.equal(createdDistrict.status, 200, JSON.stringify(createdDistrict.body));
    const districtWorkspaces = (await request("/api/workspaces", { cookie: directDistrictAdmin.cookie })).body.workspaces;
    assert.deepEqual(districtWorkspaces.map(({ id, role, parent_id, tier }) => [id, role, parent_id, tier]),
      [[createdDistrict.body.workspaceId, "admin", root.id, "District"]]);

    const invalidTierCode = randomBytes(32).toString("hex");
    const { rows: [invalidTier] } = await pool.query(
      "insert into app_workspace_invitation (workspace_id, invited_by, role, token_hash, setup_level_id) values ($1, $2, 'admin', $3, $4) returning id",
      [createdDistrict.body.workspaceId, owner.id, createHash("sha256").update(invalidTierCode).digest(), district],
    );
    assert.equal((await verify(invalidTierCode)).status, 409);
    assert.equal((await redeem(invalidTierCode, pastor.cookie)).status, 409);
    assert.ok((await request(`/api/workspaces/${createdDistrict.body.workspaceId}/invitations`, { cookie: owner.cookie }))
      .body.invitations.some((item) => item.id === invalidTier.id && item.status === "Inactive" && item.can_copy === false));
    const issued = await rootIssue({ role: "admin", setupLevelId: zone });
    assert.equal(issued.status, 201, JSON.stringify(issued.body));
    assert.equal(issued.body.setupTier, "Zone");
    const code = issued.body.code;
    assert.deepEqual((await copy(issued.body.id, owner.cookie, rootInvites)).body, { code });
    assert.equal((await redeem(code)).status, 401);
    assert.equal((await redeem(code, phoneOnly.cookie)).status, 403);
    const setup = await redeem(code, pastor.cookie);
    assert.deepEqual(setup.body, { setup: { tier: "Zone", parentName: "Grace Church" } });
    assert.deepEqual((await request("/api/workspaces", { cookie: pastor.cookie })).body.workspaces, []);
    const complete = (name, cookie = pastor.cookie) =>
      request("/api/invitations/redeem", { method: "POST", cookie, data: { code, churchName: name } });
    assert.equal((await complete(" ")).status, 400);
    const [completed, concurrent] = await Promise.all([complete("Central Zone"), complete("Duplicate Zone")]);
    assert.equal(completed.status, 200, JSON.stringify(completed.body));
    assert.equal(concurrent.body.workspaceId, completed.body.workspaceId);
    assert.equal(completed.body.setupProfile, true);
    assert.equal((await complete("Other Zone", other.cookie)).status, 409);
    const child = completed.body.workspaceId;
    const assigned = (await request("/api/workspaces", { cookie: pastor.cookie })).body.workspaces;
    assert.deepEqual(assigned.map(({ id, role, parent_id, tier }) => [id, role, parent_id, tier]), [[child, "admin", root.id, "Zone"]]);
    const ownerMemberships = (await request("/api/workspaces", { cookie: owner.cookie })).body.workspaces;
    assert.ok(ownerMemberships.some(({ id, role }) => id === child && role === "owner"));
    const history = (await request(rootInvites, { cookie: owner.cookie })).body.invitations;
    assert.ok(history.some((item) => item.id === issued.body.id && item.status === "Used" && item.setup_tier === "Zone"));

    const childInvites = `/api/workspaces/${child}/invitations`;
    const issueAt = (path, actor, data) => request(path, { method: "POST", cookie: actor.cookie, data });
    assert.equal((await issueAt(childInvites, pastor, { role: "viewer" })).status, 403);
    assert.equal((await issueAt(childInvites, pastor, { role: "admin", setupLevelId: "branch" })).status, 400);
    assert.equal((await issueAt(rootInvites, pastor, { role: "admin", setupLevelId: zone })).status, 403);
    const ownerOnly = await issueAt(childInvites, owner, { role: "viewer" });
    assert.equal(ownerOnly.status, 201);
    assert.equal((await copy(ownerOnly.body.id, pastor.cookie, childInvites)).status, 404);
    const districtInvite = await issueAt(childInvites, pastor, { role: "admin", setupLevelId: district });
    assert.equal(districtInvite.status, 201, JSON.stringify(districtInvite.body));
    assert.equal((await verify(districtInvite.body.code)).status, 200);
    assert.equal((await copy(districtInvite.body.id, pastor.cookie, childInvites)).body.code, districtInvite.body.code);
    assert.deepEqual((await request(childInvites, { cookie: pastor.cookie })).body.invitations.map((item) => item.id), [districtInvite.body.id]);
    const localAdmin = await register("district-admin@example.test");
    const localChurch = await request("/api/invitations/redeem", { method: "POST", cookie: localAdmin.cookie, data: { code: districtInvite.body.code, churchName: "District One" } });
    assert.equal(localChurch.status, 200, JSON.stringify(localChurch.body));
    const districtInvites = `/api/workspaces/${localChurch.body.workspaceId}/invitations`;
    const lastInvite = await issueAt(districtInvites, localAdmin, { role: "admin", setupLevelId: "branch" });
    assert.equal(lastInvite.status, 201, JSON.stringify(lastInvite.body));
    const lastAdmin = await register("branch-admin@example.test");
    const branchChurch = await request("/api/invitations/redeem", { method: "POST", cookie: lastAdmin.cookie, data: { code: lastInvite.body.code, churchName: "Last Branch" } });
    assert.equal(branchChurch.status, 200, JSON.stringify(branchChurch.body));
    const branchInvites = `/api/workspaces/${branchChurch.body.workspaceId}/invitations`;
    assert.equal((await issueAt(branchInvites, lastAdmin, { role: "admin", setupLevelId: "branch" })).status, 400);
    assert.equal((await issueAt(branchInvites, owner, { role: "viewer" })).status, 201);

    const codeOnlyAdmin = await issue({ role: "admin" });
    assert.equal(codeOnlyAdmin.status, 201, JSON.stringify(codeOnlyAdmin.body));
    assert.equal((await redeem(codeOnlyAdmin.body.code, phoneOnly.cookie)).status, 403);
    const joined = await redeem(codeOnlyAdmin.body.code, pastor.cookie);
    assert.equal(joined.body.workspaceId, area.id);
    const workspaces = (await request("/api/workspaces", { cookie: pastor.cookie })).body.workspaces;
    assert.ok(workspaces.some(({ id, role }) => id === area.id && role === "admin"));
    assert.ok(workspaces.every(({ id }) => id !== root.id));
  });
});
