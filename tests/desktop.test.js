// desktop app support in the helper: it stops cleanly when the app says so, when the app disappears, or on
// POST /shutdown, and it keeps a copy of the page's settings on disk. temp folders only.
"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const { fork } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const HELPER = path.join(__dirname, "..", "null_helper.js");
function start(port) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "null-desktop-test-"));
  const child = fork(HELPER, [], { stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: Object.assign({}, process.env, { NULL_HELPER_PORT: String(port), NULL_DATA_ROOT: path.join(tmp, "data"), NULL_TOKEN_DIR: tmp, NULL_ENV_FILE: path.join(tmp, ".env"), NULL_CONFIG_FILE: path.join(tmp, "config.json") }) });
  const ready = new Promise((resolve, reject) => { child.on("message", m => m && m.ready && resolve(m)); child.on("exit", c => reject(new Error("exited " + c))); });
  const exited = new Promise(resolve => child.on("exit", code => resolve(code)));
  return { child, ready, exited, tmp, token: () => fs.readFileSync(path.join(tmp, "bridge_token.txt"), "utf8").trim() };
}
const call = (port, route, token, opts) => fetch("http://127.0.0.1:" + port + route, Object.assign({}, opts, { headers: { "Content-Type": "application/json", "X-Null-Token": token } })).then(async r => Object.assign({ status: r.status }, await r.json()));

describe("helper lifecycle for the desktop app", () => {
  test("it reports ready with its port and version over the app's channel", async () => {
    const h = start(41990);
    assert.deepEqual(await h.ready, { ready: true, port: 41990, version: 8 });
    h.child.send("shutdown");
    assert.equal(await h.exited, 0);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  });
  test("if the app disappears (crash, kill), the helper exits on its own", async () => {
    const h = start(41991);
    await h.ready;
    h.child.disconnect();
    assert.equal(await h.exited, 0);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  });
  test("POST /shutdown (token required) stops it too", async () => {
    const h = start(41992);
    await h.ready;
    assert.equal((await fetch("http://127.0.0.1:41992/shutdown", { method: "POST" })).status, 401);
    assert.equal((await call(41992, "/shutdown", h.token(), { method: "POST", body: "{}" })).ok, true);
    assert.equal(await h.exited, 0);
    fs.rmSync(h.tmp, { recursive: true, force: true });
  });
});

describe("settings copy on disk", () => {
  test("the page's settings round-trip, and nothing that looks like a key is accepted", async () => {
    const h = start(41993);
    await h.ready;
    const t = h.token();
    assert.equal((await call(41993, "/settings", t)).settings, null, "nothing yet");
    const body = { settings: { think: "fast", temperature: 0.45 }, ui: { sideCollapsed: true }, canvas: { lang: "js" }, junk: { x: 1 } };
    assert.deepEqual((await call(41993, "/settings", t, { method: "POST", body: JSON.stringify(body) })).saved, ["settings", "ui", "canvas"]);
    assert.deepEqual((await call(41993, "/settings", t)).settings, { settings: { think: "fast", temperature: 0.45 }, ui: { sideCollapsed: true }, canvas: { lang: "js" } });
    const leak = await call(41993, "/settings", t, { method: "POST", body: JSON.stringify({ settings: { systemPrompt: "my key is gsk_abc123" } }) });
    assert.equal(leak.status, 400);
    assert.match(leak.error, /api keys/);
    h.child.send("shutdown");
    await h.exited;
    fs.rmSync(h.tmp, { recursive: true, force: true });
  });
});
