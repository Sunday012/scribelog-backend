import { test } from "node:test";
import assert from "node:assert/strict";
import { createChurchProfiles, parseChurchProfile } from "./dist/church-profile.js";

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXwAAAAASUVORK5CYII=";
const valid = { contactEmail: " hello@example.org ", phone: "+234 (800) 000-0000",
  address: "Church Road", website: "https://example.org/church", logoDataUrl: png };
const status = (expected) => (error) => error.getStatus() === expected;

test("optional values, legitimate contact information and processed image", () => {
  assert.deepEqual(parseChurchProfile({}), { contactEmail: "", phone: "", address: "", website: "", logoDataUrl: null });
  assert.deepEqual(parseChurchProfile(valid), {...valid, contactEmail:"hello@example.org"});
});

test("rejects unsafe URLs, wrong types, oversized, malformed, mislabeled and SVG logos", () => {
  for (const profile of [
    { contactEmail:"wrong" }, { phone: 12345 }, { phone:"hello" }, { address:"x".repeat(301) },
    { website:"javascript:alert(1)" }, { website:"https://user:pass@example.org" },
    { website:"https:\\\\example.org" }, { logoDataUrl:"data:image/svg+xml;base64,PHN2Zz4=" },
    { logoDataUrl:"data:image/png;base64,"+"a".repeat(180000) },
    { logoDataUrl:"data:image/png;base64,AAAAAAAAAAAA" },
    { logoDataUrl:png.replace("image/png", "image/jpeg") },
  ]) assert.throws(() => parseChurchProfile(profile), status(400));
  const oversized = Buffer.from(png.split(",")[1], "base64");
  oversized.writeUInt32BE(321,16);
  assert.throws(() => parseChurchProfile({logoDataUrl:"data:image/png;base64,"+oversized.toString("base64")}),status(400));
});

function fixture() {
  const memberships = new Map([["alpha/owner","owner"],["alpha/admin","admin"],["alpha/member","viewer"],["beta/outside","owner"]]);
  const profiles = new Map();
  const history = [];
  const pool = {
    async query(sql, values) {
      assert.match(sql, /m\.workspace_id=\$1 and m\.user_id=\$2/);
      const [workspace, user] = values;
      return {rows: memberships.has(workspace+"/"+user) ? [{profileId:profiles.has(workspace) ? workspace : null,...profiles.get(workspace)}] : []};
    },
    async connect() {
      return { release() { history.push("release"); }, async query(sql, values) {
        history.push(sql);
        if (sql.startsWith("select")) {
          assert.match(sql, /workspace_id=\$1 and user_id=\$2 and role in \('owner','admin'\) for share/);
          const role = memberships.get(values.join("/"));
          return { rowCount: role === "owner" || role === "admin" ? 1 : 0 };
        }
        if (sql.startsWith("insert")) {
          const [workspace,contactEmail,phone,address,website,logoDataUrl] = values;
          profiles.set(workspace,{contactEmail,phone,address,website,logoDataUrl});
        }
        return {rows:[]};
      }};
    },
  };
  return { service:createChurchProfiles(pool), history };
}

test("members can read only their workspace, and only owners/admins write", async () => {
  const {service,history}=fixture();
  assert.deepEqual(await service.read("alpha","member"),{profile:null});
  await assert.rejects(service.read("alpha","outside"),status(404));
  await assert.rejects(service.write("alpha","outside",valid),status(403));
  await assert.rejects(service.write("alpha","member",valid),status(403));
  assert.equal(history.filter(sql=>sql.startsWith("insert")).length,0);
  const saved = await service.write("alpha","owner",valid);
  assert.deepEqual(await service.read("alpha","member"),saved);
  await service.write("alpha","admin",{...valid,address:"New address"});
  assert.equal((await service.read("alpha","owner")).profile.address,"New address");
  assert.deepEqual(await service.read("beta","outside"),{profile:null});
  assert.equal(history.filter(x=>x==="rollback").length,2);
  assert.equal(history.filter(x=>x==="commit").length,2);
});
