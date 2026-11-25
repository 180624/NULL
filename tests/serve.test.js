// phase 6 tests: the helper serves NULL, keeps API keys in .env, proxies AI calls, stores chats and the
// profile, and moves the old file:// page's data over once. everything runs against temp folders, a temp
// .env and a fake AI provider, so your real keys, token files and data are never touched.
"use strict";
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const PORT = 41998, FAKE_PORT = 41996;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "null-serve-test-"));
const DATA = path.join(TMP, "data"), TOKENS = path.join(TMP, "tokens"), ENV = path.join(TMP, ".env");
fs.mkdirSync(TOKENS);
fs.writeFileSync(ENV, "# my own comment\nOTHER_SETTING=keep me\n");
let child, fake, token;
const seen = [];   // what the fake provider received

// raw request with full control over headers (fetch can't set Host)
function raw(method, route, headers, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: PORT, path: route, method, headers: Object.assign({ Host: "127.0.0.1:" + PORT }, headers) }, res => {
      const chunks = [];
      res.on("data", c => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}
async function call(route, opts) {
  opts = opts || {};
  const r = await raw(opts.method || "GET", route, Object.assign({ "Content-Type": "application/json", "X-Null-Token": token }, opts.headers), opts.body);
  let json = {};
  try { json = JSON.parse(r.text); } catch (e) {}
  return Object.assign({ status: r.status, headers: r.headers, text: r.text }, json);
}
const post = (route, body, headers) => call(route, { method: "POST", body: JSON.stringify(body), headers });

before(async () => {
  // a fake AI provider: records what it gets, answers like an openai-compatible api
  fake = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", c => chunks.push(c));
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString("utf8") });
      if (req.url.endsWith("/models")) { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "fake-model" }] })); }
      res.writeHead(200, { "Content-Type": "text/event-stream", "x-ratelimit-remaining-tokens": "5999", "set-cookie": "nope=1", "x-secret-upstream": "hide" });
      res.write('data: {"choices":[{"delta":{"content":"hel"}}]}\n\n');
      setTimeout(() => { res.write('data: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n'); res.end(); }, 30);
    });
  }).listen(FAKE_PORT, "127.0.0.1");
  child = spawn(process.execPath, [path.join(ROOT, "null_helper.js")], { stdio: "ignore", env: Object.assign({}, process.env, {
    NULL_HELPER_PORT: String(PORT), NULL_DATA_ROOT: DATA, NULL_TOKEN_DIR: TOKENS, NULL_ENV_FILE: ENV,
    NULL_UPSTREAM_GROQ: "http://127.0.0.1:" + FAKE_PORT + "/openai/v1" }) });
  for (let i = 0; i < 50; i++) {
    try { token = fs.readFileSync(path.join(TOKENS, "bridge_token.txt"), "utf8").trim(); const r = await call("/status"); if (r.ok) return; } catch (e) {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error("helper didn't start");
});
after(() => { if (child) child.kill(); if (fake) fake.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

describe("serving NULL", () => {
  test("GET / is NULL with the token written into the page, and strict headers", async () => {
    const r = await raw("GET", "/", {});
    assert.equal(r.status, 200);
    assert.match(r.text, /window\.NULL_SERVED = true; window\.NULL_BRIDGE_TOKEN = "[a-f0-9]{32,}";/);
    assert.ok(r.text.includes(token));
    assert.ok(!r.text.includes('src="bridge_token.js"'), "the page no longer loads the token from a file");
    assert.equal(r.headers["x-frame-options"], "DENY");
    assert.match(r.headers["content-security-policy"], /connect-src 'self'/);
    assert.match(r.headers["content-security-policy"], /frame-ancestors 'none'/);
    assert.equal(r.headers["access-control-allow-origin"], undefined);
  });
  test("only the app's own files are served; secrets and data never are", async () => {
    assert.equal((await raw("GET", "/null_core.js", {})).status, 200);
    assert.equal((await raw("GET", "/null_state.js", {})).headers["content-type"], "text/javascript");
    for (const p of ["/bridge_token.js", "/bridge_token.txt", "/.env", "/null_helper.js", "/data/profile.json", "/../.env", "/%2e%2e/.env"]) {
      const r = await raw("GET", p, {});
      assert.notEqual(r.status, 200, p);
      assert.ok(!r.text.includes(token), p + " leaked the token");
    }
  });
  test("a request for another host name is refused (dns rebinding)", async () => {
    const r = await raw("GET", "/", { Host: "evil.example:" + PORT });
    assert.equal(r.status, 421);
    assert.ok(!r.text.includes(token));
    assert.equal((await raw("GET", "/", { Host: "localhost:" + PORT })).status, 200);
  });
  test("CORS is closed: other websites get nothing, the old file:// page only /status", async () => {
    const evil = await call("/keys", { headers: { Origin: "https://evil.example" } });
    assert.equal(evil.status, 403, "even with the token");
    assert.equal(evil.headers["access-control-allow-origin"], undefined);
    const pre = await raw("OPTIONS", "/keys", { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" });
    assert.equal(pre.status, 403);
    assert.equal(pre.headers["access-control-allow-origin"], undefined);
    const st = await call("/status", { headers: { Origin: "null" } });
    assert.equal(st.status, 200);
    assert.equal(st.headers["access-control-allow-origin"], "null");
    assert.equal((await call("/keys", { headers: { Origin: "null" } })).status, 403);
    assert.equal((await call("/chats", { headers: { Origin: "null" } })).status, 403);
    assert.equal((await call("/keys", { headers: { Origin: "http://127.0.0.1:" + PORT } })).status, 200, "NULL's own page");
  });
});

describe("api keys live in .env", () => {
  test("keys are written to .env and only their last 4 characters come back", async () => {
    assert.deepEqual((await call("/keys")).groq, { set: false, last4: "" });
    const r = await post("/keys", { groq: "gsk_test_0123456789abcd", customUrl: "https://example.org/v1/chat/completions", customModel: "m-1" });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual(r.groq, { set: true, last4: "abcd" });
    assert.equal(r.customUrl, "https://example.org/v1");
    assert.ok(!r.text.includes("gsk_test_0123456789"), "the key itself never goes back to the page");
    const env = fs.readFileSync(ENV, "utf8");
    assert.match(env, /^# my own comment\nOTHER_SETTING=keep me\nGROQ_API_KEY=gsk_test_0123456789abcd\nCUSTOM_BASE_URL=https:\/\/example\.org\/v1\nCUSTOM_MODEL=m-1\n$/);
  });
  test("bad values are refused, an empty value clears a key", async () => {
    assert.match((await post("/keys", { customUrl: "http://plain.example" })).error, /https/);
    assert.match((await post("/keys", { gemini: "short" })).error, /api key/);
    await post("/keys", { customModel: "" });
    assert.ok(!fs.readFileSync(ENV, "utf8").includes("CUSTOM_MODEL"));
  });
});

describe("ai proxy", () => {
  test("streams the provider's answer through and adds the key from .env", async () => {
    seen.length = 0;
    const body = JSON.stringify({ model: "x", stream: true, messages: [{ role: "user", content: "hi" }] });
    const r = await call("/ai/groq/chat/completions", { method: "POST", body });
    assert.equal(r.status, 200);
    assert.equal(r.text, 'data: {"choices":[{"delta":{"content":"hel"}}]}\n\ndata: {"choices":[{"delta":{"content":"lo"}}]}\n\ndata: [DONE]\n\n');
    assert.equal(r.headers["x-ratelimit-remaining-tokens"], "5999", "rate limit headers pass through");
    assert.equal(r.headers["set-cookie"], undefined);
    assert.equal(r.headers["x-secret-upstream"], undefined);
    assert.deepEqual(seen.map(x => [x.method, x.url, x.auth, x.body]), [["POST", "/openai/v1/chat/completions", "Bearer gsk_test_0123456789abcd", body]]);
    const models = await call("/ai/groq/models");
    assert.equal(models.data[0].id, "fake-model");
  });
  test("only chat and model list, only known providers, and a clear error without a key", async () => {
    assert.equal((await call("/ai/groq/embeddings", { method: "POST", body: "{}" })).status, 404);
    assert.equal((await call("/ai/evil/chat/completions", { method: "POST", body: "{}" })).status, 404);
    assert.equal((await call("/ai/groq/chat/completions", { method: "POST", body: "not json" })).status, 400);
    const g = await call("/ai/gemini/chat/completions", { method: "POST", body: "{}" });
    assert.equal(g.status, 412);
    assert.match(g.error, /no gemini key/);
    assert.equal((await raw("POST", "/ai/groq/chat/completions", { "Content-Type": "application/json" }, "{}")).status, 401, "the token is still required");
  });
});

describe("chats and profile on disk", () => {
  test("chats are saved one file each, listed newest first, and removed", async () => {
    const a = { id: "chat_a", title: "a", messages: [{ role: "user", content: "hi" }], updated: 100 };
    const b = { id: "chat_b", title: "b", messages: [], updated: 200 };
    assert.deepEqual((await post("/chats", { put: [a, b] })).written, 2);
    assert.deepEqual((await call("/chats")).sessions.map(s => s.id), ["chat_b", "chat_a"]);
    await post("/chats", { remove: ["chat_b"] });
    assert.deepEqual((await call("/chats")).sessions, [a]);
    assert.equal((await post("/chats", { put: [{ id: "../x", messages: [] }] })).status, 400);
    assert.equal((await post("/chats", { remove: ["..\\x"] })).status, 400);
  });
  test("the profile keeps at most 100 short memories", async () => {
    const many = Array.from({ length: 120 }, (_, i) => ({ id: "m" + i, text: "fact " + i, source: "manual", created: i }));
    assert.equal((await post("/profile", { memories: many })).count, 100);
    const r = await call("/profile");
    assert.equal(r.memories[0].text, "fact 20");
  });
});

describe("one-time migration from the old file:// page", () => {
  test("keys you already have win, existing chats are kept, then the route closes and bridge_token.js goes", async () => {
    assert.ok(fs.existsSync(path.join(TOKENS, "bridge_token.js")), "the old page still needs it before migrating");
    assert.equal((await call("/status")).migrated, false);
    const r = await post("/migrate", {
      keys: { groq: "gsk_old_page_key_zzzz", gemini: "AIza_old_page_gemini_1234" },
      sessions: [{ id: "chat_a", title: "old copy", messages: [] }, { id: "chat_old", title: "old", messages: [{ role: "user", content: "x" }] }],
      memories: [{ text: "fact 21" }, { text: "Prefers short answers" }],
      prefs: { settings: { think: "fast" } }
    }, { Origin: "null" });
    assert.equal(r.ok, true, r.error);
    assert.deepEqual([r.keys, r.chats, r.memories], [1, 1, 100]);
    const env = fs.readFileSync(ENV, "utf8");
    assert.match(env, /GROQ_API_KEY=gsk_test_0123456789abcd/, "the key already in .env wins");
    assert.match(env, /GEMINI_API_KEY=AIza_old_page_gemini_1234/);
    const chats = (await call("/chats")).sessions;
    assert.equal(chats.find(c => c.id === "chat_a").title, "a", "an existing chat isn't replaced");
    assert.ok(chats.find(c => c.id === "chat_old"));
    assert.ok((await call("/profile")).memories.some(m => m.text === "Prefers short answers"));
    assert.equal((await call("/status")).migrated, true);
    assert.equal(fs.existsSync(path.join(TOKENS, "bridge_token.js")), false);
    // closed from now on
    assert.equal((await post("/migrate", { sessions: [] }, { Origin: "null" })).status, 403);
    assert.equal((await post("/migrate", { sessions: [] })).status, 409);
    assert.equal((await call("/projects", { headers: { Origin: "null" } })).status, 403);
    assert.equal((await call("/status", { headers: { Origin: "null" } })).status, 200, "the old page can still find out where to go");
  });
  test("the old page's settings are picked up once", async () => {
    assert.deepEqual((await call("/migrate/prefs")).prefs, { settings: { think: "fast" } });
    await post("/migrate/prefs/done", {});
    assert.equal((await call("/migrate/prefs")).prefs, null);
  });
});

describe("deleting a project", () => {
  const S = require("../null_state.js");
  test("the project and its threads move to data/deleted/, nothing is erased", async () => {
    const p = S.createProject({ id: "p_deleteme", name: "Throwaway", now: "2026-11-25T12:00:00.000Z" });
    assert.equal((await post("/project", { project: p })).ok, true);
    await post("/chats", { put: [{ id: "thread_x", projectId: "p_deleteme", messages: [] }, { id: "keep_me", messages: [] }] });
    const r = await post("/project/delete", { id: "p_deleteme" });
    assert.equal(r.ok, true, r.error);
    assert.equal(r.threads, 1);
    assert.match(r.moved, /^data\/deleted\/p_deleteme-/);
    const dest = path.join(DATA, "deleted", path.basename(r.moved));
    assert.ok(fs.existsSync(path.join(dest, "project", "project_state.json")));
    assert.ok(fs.existsSync(path.join(dest, "chats", "thread_x.json")));
    assert.equal((await call("/project?id=p_deleteme")).status, 404);
    const chats = (await call("/chats")).sessions.map(c => c.id);
    assert.ok(chats.includes("keep_me") && !chats.includes("thread_x"), "other chats stay");
  });
  test("unknown or bad ids are refused; a missing project says so (gone), unlike a missing route", async () => {
    const r = await post("/project/delete", { id: "p_nothere1" });
    assert.equal(r.status, 404);
    assert.equal(r.gone, true);
    const noRoute = await post("/project/no-such-route", { id: "p_nothere1" });
    assert.equal(noRoute.status, 404);
    assert.equal(noRoute.gone, undefined, "an older helper's 404 must not read as 'already deleted'");
    assert.equal((await post("/project/delete", { id: "../../x" })).status, 400);
  });
  test("the store only reports a delete when the helper really did it", async () => {
    global.self = {};   // null_store.js attaches to self in a browser
    require("../null_store.js");
    const make = answer => self.NULL_STORE.createStore(async () => answer, () => true);
    assert.equal((await make({ ok: false, status: 404, error: "not found" }).remove("p_x1")).ok, false, "old helper without the route");
    assert.match((await make({ ok: false, status: 404, error: "not found" }).remove("p_x1")).error, /older than this page/);
    assert.equal((await make({ ok: false, status: 404, gone: true, error: "no such project on disk" }).remove("p_x1")).ok, true);
    assert.deepEqual(await make({ ok: true, moved: "data/deleted/p_x1-t", threads: 2 }).remove("p_x1"), { ok: true, moved: "data/deleted/p_x1-t", threads: 2 });
  });
});

describe("icons", () => {
  test("a multi-size icon, large PNGs and a manifest are served; the page links them", async () => {
    const ico = await new Promise(resolve => http.get({ host: "127.0.0.1", port: PORT, path: "/null_v2.ico", headers: { Host: "127.0.0.1:" + PORT } }, res => { const c = []; res.on("data", d => c.push(d)); res.on("end", () => resolve(Buffer.concat(c))); }));
    const sizes = Array.from({ length: ico.readUInt16LE(4) }, (_, i) => ico[6 + i * 16] || 256);
    assert.deepEqual(sizes, [16, 20, 24, 32, 40, 48, 64, 96, 128, 256]);
    for (const s of [32, 192, 256, 512]) assert.equal((await raw("GET", "/icons/null-" + s + ".png", {})).headers["content-type"], "image/png");
    const man = await raw("GET", "/null.webmanifest", {});
    assert.equal(man.headers["content-type"], "application/manifest+json");
    assert.deepEqual(JSON.parse(man.text).icons.map(i => i.sizes), ["192x192", "256x256", "512x512"]);
    const page = (await raw("GET", "/", {})).text;
    assert.match(page, /<link rel="manifest" href="null.webmanifest">/);
    assert.match(page, /<link rel="icon" href="null_v2.ico" sizes="16x16 [^"]*256x256">/);
  });
});
