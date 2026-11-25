// tests for null_helper.js project storage. starts a real helper on a spare port with a temp data folder.
"use strict";
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const S = require("../null_state.js");

const ROOT = path.join(__dirname, "..");
const PORT = 41999;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "null-helper-test-"));
// a throwaway vault and config file: the test never touches your real vault setting
const VAULT = fs.mkdtempSync(path.join(os.tmpdir(), "null-vault-test-"));
const CONFIG = path.join(DATA, "test_config.json");
const NOW = "2026-11-25T12:00:00.000Z";
let child, token;

async function call(route, opts) {
  const res = await fetch("http://127.0.0.1:" + PORT + route, Object.assign({}, opts, { headers: { "Content-Type": "application/json", "X-Null-Token": token } }));
  return Object.assign({ status: res.status }, await res.json());
}
const save = project => call("/project", { method: "POST", body: JSON.stringify({ project }) });

before(async () => {
  child = spawn(process.execPath, [path.join(ROOT, "null_helper.js")], { env: Object.assign({}, process.env, { NULL_HELPER_PORT: String(PORT), NULL_DATA_DIR: path.join(DATA, "projects"), NULL_CONFIG_FILE: CONFIG, NULL_TOKEN_DIR: DATA, NULL_ENV_FILE: path.join(DATA, ".env") }), stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try { token = fs.readFileSync(path.join(DATA, "bridge_token.txt"), "utf8").trim(); const r = await call("/status"); if (r.ok) return; } catch (e) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("helper didn't start");
});
after(() => { if (child) child.kill(); fs.rmSync(DATA, { recursive: true, force: true }); fs.rmSync(VAULT, { recursive: true, force: true }); });

const project = () => S.createProject({ id: "p_helpertest", name: "Helper test", now: NOW });
const add = (p, text) => S.approveBatch(p, { baseVersion: p.state.version, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text } }] }, { now: NOW }).project;

test("status reports version 7", async () => {
  const r = await call("/status");
  assert.equal(r.version, 7);
});
test("a request without the token is refused", async () => {
  const res = await fetch("http://127.0.0.1:" + PORT + "/projects");
  assert.equal(res.status, 401);
});
test("save writes project_state.json byte-identical to serializeState, and load returns it", async () => {
  const p = add(project(), "Who pays?");
  const r = await save(p);
  assert.equal(r.ok, true, r.error);
  const file = fs.readFileSync(path.join(DATA, "projects", "p_helpertest", "project_state.json"), "utf8");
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
  assert.equal(fs.existsSync(path.join(DATA, "projects", "p_other1")), false);
  const evil = project();
  evil.state.id = "../../escape";
  assert.equal((await save(evil)).status, 400);
  assert.equal((await call("/project?id=" + encodeURIComponent("../x"))).status, 400);
});

describe("vault export (overwrite mode, NULL/<project>/ only)", () => {
  const exp = body => call("/project/vault-export", { method: "POST", body: JSON.stringify(body) });
  const p = () => add(S.createProject({ id: "p_vaultexp", name: "Vault: test/one", now: NOW }), "Who pays?");
  const dir = path.join(VAULT, "NULL", "Vault- test-one");
  test("needs a vault, then writes the three generated files byte-identical to exportMarkdown", async () => {
    assert.equal((await save(p())).ok, true);
    assert.match((await exp({ id: "p_vaultexp" })).error, /no obsidian vault configured/);
    assert.equal((await call("/vault/config", { method: "POST", body: JSON.stringify({ path: VAULT }) })).ok, true);
    const r = await exp({ id: "p_vaultexp", version: 2 });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.folder, "NULL/Vault- test-one", "the project name is made safe for a folder");
    assert.deepEqual(r.files.map(f => [f.file, f.changed]), [["NULL/Vault- test-one/PROJECT_BLUEPRINT.md", true], ["NULL/Vault- test-one/TASKS.md", true], ["NULL/Vault- test-one/DECISION_LOG.md", true]]);
    const md = S.exportMarkdown(p().state);
    for (const f of Object.keys(md)) assert.equal(fs.readFileSync(path.join(dir, f), "utf8"), md[f], f);
  });
  test("exporting the same version again changes nothing; a newer version overwrites", async () => {
    assert.deepEqual((await exp({ id: "p_vaultexp" })).files.map(f => f.changed), [false, false, false]);
    const v3 = add(p(), "When do we launch?");
    assert.equal((await save(v3)).ok, true);
    const r = await exp({ id: "p_vaultexp", version: 3 });
    assert.deepEqual(r.files.map(f => f.changed), [true, true, true], "the version in every file's front-matter moved");
    assert.match(fs.readFileSync(path.join(dir, "PROJECT_BLUEPRINT.md"), "utf8"), /When do we launch[?]/);
  });
  test("a version the page didn't expect is a conflict (409)", async () => {
    const r = await exp({ id: "p_vaultexp", version: 2 });
    assert.equal(r.status, 409);
    assert.equal(r.version, 3);
  });
  test("your own note with the same name, or another project's file, is never overwritten", async () => {
    const mine = "# my own tasks" + "\n";
    fs.writeFileSync(path.join(dir, "TASKS.md"), mine);
    const r = await exp({ id: "p_vaultexp" });
    assert.equal(r.status, 409);
    assert.match(r.error, /wasn't generated by NULL for this project/);
    assert.equal(fs.readFileSync(path.join(dir, "TASKS.md"), "utf8"), mine);
    fs.rmSync(path.join(dir, "TASKS.md"));
    // a different project with the same name lands in the same folder: refused, not merged
    const twin = add(S.createProject({ id: "p_vaulttwin", name: "Vault: test/one", now: NOW }), "Other?");
    assert.equal((await save(twin)).ok, true);
    assert.equal((await exp({ id: "p_vaulttwin" })).status, 409);
    assert.match(fs.readFileSync(path.join(dir, "PROJECT_BLUEPRINT.md"), "utf8"), /project_id: "p_vaultexp"/);
  });
  test("bad ids are refused", async () => {
    assert.equal((await exp({ id: "../x" })).status, 400);
    assert.equal((await exp({ id: "p_nothere1" })).status, 400);
  });
});
