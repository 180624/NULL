// tests for null_helper.js project storage. starts a real helper on a spare port with a temp data folder.
"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const S = require("../null_state.js");

const ROOT = path.join(__dirname, "..");
const PORT = 41999;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "null-helper-test-"));
const NOW = "2026-11-25T12:00:00.000Z";
let child, token;

async function call(route, opts) {
  const res = await fetch("http://127.0.0.1:" + PORT + route, Object.assign({}, opts, { headers: { "Content-Type": "application/json", "X-Null-Token": token } }));
  return Object.assign({ status: res.status }, await res.json());
}
const save = project => call("/project", { method: "POST", body: JSON.stringify({ project }) });

before(async () => {
  child = spawn(process.execPath, [path.join(ROOT, "null_helper.js")], { env: Object.assign({}, process.env, { NULL_HELPER_PORT: String(PORT), NULL_DATA_DIR: DATA }), stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try { token = fs.readFileSync(path.join(ROOT, "bridge_token.txt"), "utf8").trim(); const r = await call("/status"); if (r.ok) return; } catch (e) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("helper didn't start");
});
after(() => { if (child) child.kill(); fs.rmSync(DATA, { recursive: true, force: true }); });

const project = () => S.createProject({ id: "p_helpertest", name: "Helper test", now: NOW });
const add = (p, text) => S.approveBatch(p, { baseVersion: p.state.version, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text } }] }, { now: NOW }).project;

test("status reports version 4 and project storage", async () => {
  const r = await call("/status");
  assert.equal(r.version, 4);
});
test("a request without the token is refused", async () => {
  const res = await fetch("http://127.0.0.1:" + PORT + "/projects");
  assert.equal(res.status, 401);
});
test("save writes project_state.json byte-identical to serializeState, and load returns it", async () => {
  const p = add(project(), "Who pays?");
  const r = await save(p);
  assert.equal(r.ok, true, r.error);
  const file = fs.readFileSync(path.join(DATA, "p_helpertest", "project_state.json"), "utf8");
  assert.equal(file, S.serializeState(p.state));
  const back = await call("/project?id=p_helpertest");
  assert.deepEqual(back.project.state, JSON.parse(S.serializeState(p.state)));
  assert.equal(back.project.versions.length, 2);
  assert.equal(back.project.patchLog.length, 1);
  const list = await call("/projects");
  assert.deepEqual(list.projects.map(x => [x.id, x.version]), [["p_helpertest", 2]]);
});
test("an older version can't overwrite a newer one (409)", async () => {
  const v2 = add(project(), "Who pays?");
  const v3 = add(v2, "When do we launch?");
  assert.equal((await save(v3)).ok, true);
  const r = await save(v2);
  assert.equal(r.status, 409);
  assert.equal(r.version, 3);
});
test("the same version with different content is a conflict, a log-only update is fine", async () => {
  const v2 = add(project(), "Who pays?");
  const v3 = add(v2, "When do we launch?");
  const other = add(v2, "Something else?");
  assert.equal((await save(v3)).ok, true);
  assert.equal((await save(other)).status, 409);
  const declined = S.approveBatch(v3, { baseVersion: 3, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text: "Nope?" } }] }, { now: NOW, approved: [] }).project;
  assert.equal(declined.state.version, 3);
  assert.equal((await save(declined)).ok, true);
  assert.equal((await save(v3)).status, 409, "a shorter patch log is an older copy");
});
test("invalid states and bad ids are refused before anything is written", async () => {
  const bad = add(project(), "Who pays?");
  bad.state.id = "p_other1";
  bad.state.items.push(Object.assign({}, bad.state.items[0]));
  const r = await save(bad);
  assert.equal(r.status, 400);
  assert.match(r.error, /invalid project state/);
  assert.equal(fs.existsSync(path.join(DATA, "p_other1")), false);
  const evil = project();
  evil.state.id = "../../escape";
  assert.equal((await save(evil)).status, 400);
  assert.equal((await call("/project?id=" + encodeURIComponent("../x"))).status, 400);
});
