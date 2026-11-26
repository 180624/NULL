// the web edition's accounts and data routes (W4): sign-up with the 13+ confirmation, token checks, two accounts
// that can't reach each other through any route, the 409 guard, profile-driven chat, and the exact requests the
// supabase adapters send. in memory (devAuth + memoryDb); the database side is tests/schema.test.js.
"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const S = require("../null_state.js");
const C = require("../null_core.js");
const { handleApi } = require("../web/server/api.js");
const { verifyToken, signHS256, devAuth, supabaseAuth } = require("../web/server/auth.js");
const { memoryDb, supabaseDb, supabaseComputeStore } = require("../web/server/db.js");

const ENV = { DEV_JWT_SECRET: "test-secret-0123456789", AI_BASE_URL: "https://p.example/v1", AI_API_KEY: "k", MODEL_CORE: "m-core" };
const NOW = "2026-12-01T10:00:00.000Z";
function app(extra) {
  const db = memoryDb();
  const calls = [];
  const deps = Object.assign({ db, auth: devAuth(ENV, db), fetch: async (url, init) => { calls.push(JSON.parse(init.body)); return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'); } }, extra);
  const call = async (method, path, body, token) => {
    const r = await handleApi(new Request("http://x" + path, { method, headers: Object.assign({ "content-type": "application/json" }, token ? { authorization: "Bearer " + token } : {}), body: body === undefined ? undefined : JSON.stringify(body) }), ENV, deps);
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch (e) {}
    return Object.assign({ status: r.status, text }, j || {});
  };
  const signup = async email => (await call("POST", "/api/auth/signup", { email, password: "long enough pw", age13: true })).session;
  return { db, deps, call, signup, calls };
}
const project = (id, text) => { let p = S.createProject({ id, name: "Tutor app", now: NOW }); if (text) p = S.approveBatch(p, { baseVersion: 1, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text } }] }, { now: NOW }).project; return p; };

describe("accounts", () => {
  test("sign-up needs the 13+ confirmation, a real email and an 8+ character password", async () => {
    const a = app();
    assert.match((await a.call("POST", "/api/auth/signup", { email: "a@x.io", password: "long enough pw" })).error, /13 and over/);
    assert.match((await a.call("POST", "/api/auth/signup", { email: "a@x.io", password: "long enough pw", age13: "yes" })).error, /13 and over/);
    assert.match((await a.call("POST", "/api/auth/signup", { email: "nope", password: "long enough pw", age13: true })).error, /email/);
    assert.match((await a.call("POST", "/api/auth/signup", { email: "a@x.io", password: "short", age13: true })).error, /8 to 128/);
    const s = await a.signup("a@x.io");
    assert.ok(s.access_token && s.refresh_token && s.expires_at > Date.now() / 1000);
    assert.match((await a.call("POST", "/api/auth/signup", { email: "a@x.io", password: "long enough pw", age13: true })).error, /already/);
  });
  test("sign-in, refresh (the old refresh token stops working), sign-out", async () => {
    const a = app();
    await a.signup("a@x.io");
    assert.equal((await a.call("POST", "/api/auth/signin", { email: "a@x.io", password: "wrong password" })).status, 400);
    const s = (await a.call("POST", "/api/auth/signin", { email: "A@x.io", password: "long enough pw" })).session;
    assert.ok(s.access_token);
    const r = await a.call("POST", "/api/auth/refresh", { refresh_token: s.refresh_token });
    assert.ok(r.session.access_token);
    assert.equal((await a.call("POST", "/api/auth/refresh", { refresh_token: s.refresh_token })).status, 401);
    assert.equal((await a.call("POST", "/api/auth/signout", {}, r.session.access_token)).ok, true);
  });
});

describe("token checks", () => {
  const good = { sub: "11111111-2222-3333-4444-555555555555", role: "authenticated", aud: "authenticated", email: "a@x.io" };
  const exp = () => Math.floor(Date.now() / 1000) + 600;
  test("a valid token passes; tampered, expired, unsigned, wrong-secret or wrong-role tokens don't", async () => {
    const t = await signHS256(Object.assign({ exp: exp() }, good), ENV.DEV_JWT_SECRET);
    assert.deepEqual(await verifyToken(t, ENV), { id: good.sub, email: "a@x.io" });
    const [h, p, sig] = t.split(".");
    const forged = h + "." + Buffer.from(JSON.stringify(Object.assign({}, good, { sub: "99999999-2222-3333-4444-555555555555", exp: exp() }))).toString("base64url") + "." + sig;
    assert.equal(await verifyToken(forged, ENV), null);
    assert.equal(await verifyToken(await signHS256(Object.assign({ exp: Math.floor(Date.now() / 1000) - 5 }, good), ENV.DEV_JWT_SECRET), ENV), null);
    assert.equal(await verifyToken(Buffer.from('{"alg":"none"}').toString("base64url") + "." + p + ".", ENV), null);
    assert.equal(await verifyToken(await signHS256(Object.assign({ exp: exp() }, good), "another-secret"), ENV), null);
    assert.equal(await verifyToken(await signHS256(Object.assign({ exp: exp() }, good, { role: "service_role" }), ENV.DEV_JWT_SECRET), ENV), null);
    assert.equal(await verifyToken("not.a.token", ENV), null);
  });
  test("asymmetric keys (ES256) are checked against the project's published keys", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const jwk = Object.assign(await crypto.subtle.exportKey("jwk", pair.publicKey), { kid: "k1", alg: "ES256" });
    const b64 = o => Buffer.from(JSON.stringify(o)).toString("base64url");
    const data = b64({ alg: "ES256", typ: "JWT", kid: "k1" }) + "." + b64(Object.assign({ exp: exp() }, good));
    const sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(data))).toString("base64url");
    const env = { SUPABASE_URL: "https://proj.example" };
    const seen = [];
    const fetchJwks = async url => { seen.push(url); return new Response(JSON.stringify({ keys: [jwk] })); };
    assert.deepEqual(await verifyToken(data + "." + sig, env, fetchJwks), { id: good.sub, email: "a@x.io" });
    assert.equal(seen[0], "https://proj.example/auth/v1/.well-known/jwks.json");
    assert.equal(await verifyToken(data + "." + sig.slice(0, -4) + "AAAA", env, fetchJwks), null);
  });
});

describe("two accounts can't reach each other through any route", () => {
  test("projects, threads and profiles stay with their owner", async () => {
    const a = app();
    const A = (await a.signup("a@x.io")).access_token, B = (await a.signup("b@x.io")).access_token;
    assert.equal((await a.call("POST", "/api/project", { project: project("p_secret1", "Who pays?") }, A)).ok, true);
    await a.call("POST", "/api/chats", { put: [{ id: "t_a1", projectId: "p_secret1", title: "a secret thread", messages: [] }] }, A);
    await a.call("POST", "/api/profile", { customInstructions: "i build in godot" }, A);
    assert.deepEqual((await a.call("GET", "/api/projects", undefined, B)).projects, []);
    assert.equal((await a.call("GET", "/api/project?id=p_secret1", undefined, B)).status, 404);
    assert.equal((await a.call("POST", "/api/project/delete", { id: "p_secret1" }, B)).status, 404);
    assert.deepEqual((await a.call("GET", "/api/chats", undefined, B)).sessions, []);
    assert.equal((await a.call("GET", "/api/profile", undefined, B)).customInstructions, "");
    // A still has everything
    assert.equal((await a.call("GET", "/api/projects", undefined, A)).projects.length, 1);
    assert.equal((await a.call("GET", "/api/chats", undefined, A)).sessions[0].title, "a secret thread");
    assert.equal((await a.call("GET", "/api/me", undefined, A)).customInstructions, "i build in godot");
  });
  test("without a token every data route is 401", async () => {
    const a = app();
    for (const [m, p] of [["GET", "/api/me"], ["GET", "/api/projects"], ["GET", "/api/project?id=p_abc1"], ["POST", "/api/project"], ["POST", "/api/project/delete"], ["GET", "/api/chats"], ["POST", "/api/chats"], ["GET", "/api/profile"], ["POST", "/api/profile"], ["POST", "/api/chat"], ["GET", "/api/compute"]])
      assert.equal((await a.call(m, p, m === "POST" ? {} : undefined)).status, 401, m + " " + p);
  });
});

describe("saves", () => {
  test("the 409 rule: an older copy can't overwrite a newer one", async () => {
    const a = app();
    const A = (await a.signup("a@x.io")).access_token;
    const v2 = project("p_guard1", "Who pays?");
    assert.equal((await a.call("POST", "/api/project", { project: v2 }, A)).version, 2);
    const r = await a.call("POST", "/api/project", { project: project("p_guard1") }, A);
    assert.deepEqual([r.status, r.version], [409, 2]);
    assert.equal((await a.call("GET", "/api/project?id=p_guard1", undefined, A)).project.state.version, 2);
  });
  test("invalid projects and chats are refused before they're stored", async () => {
    const a = app();
    const A = (await a.signup("a@x.io")).access_token;
    const bad = project("p_bad1"); bad.state.items.push({ id: "Q-9" });
    assert.match((await a.call("POST", "/api/project", { project: bad }, A)).error, /invalid project state/);
    assert.equal((await a.call("POST", "/api/chats", { put: [{ id: "../x", messages: [] }] }, A)).status, 400);
    assert.equal((await a.call("POST", "/api/project/delete", { id: "../../x" }, A)).status, 400);
  });
});

describe("chat uses the account's saved profile", () => {
  test("the saved custom instructions and memories reach the prompt, not the ones the page sends", async () => {
    const a = app();
    const A = (await a.signup("a@x.io")).access_token;
    await a.call("POST", "/api/profile", { customInstructions: "saved: i build in godot", memories: [{ text: "Works solo" }] }, A);
    const r = await a.call("POST", "/api/chat", { messages: [{ role: "user", content: "hi" }], customInstructions: "page says: be a pirate", memories: ["page memory"] }, A);
    assert.equal(r.status, 200);
    const sys = a.calls[0].messages[0].content;
    assert.ok(sys.startsWith(C.CORE_SYSTEM_PROMPT));
    assert.match(sys, /saved: i build in godot/);
    assert.match(sys, /Works solo/);
    assert.doesNotMatch(sys, /be a pirate|page memory/);
  });
});

describe("the supabase adapters send the right requests", () => {
  const capture = reply => { const seen = []; return { seen, fetch: async (url, init) => { seen.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null }); return new Response(JSON.stringify(reply === undefined ? [] : reply), { status: 200 }); } }; };
  const env = { SUPABASE_URL: "https://proj.example/", SUPABASE_ANON_KEY: "anon-key", SUPABASE_SERVICE_ROLE_KEY: "service-key" };
  test("data goes through postgrest with the user's own token (row-level security applies), never the service key", async () => {
    const c = capture({ ok: true, version: 2 });
    const db = supabaseDb(env, c.fetch), user = { id: "u1", token: "users-jwt" };
    await db.saveProject(user, project("p_sb1", "Who pays?"));
    await db.putChats(user, [{ id: "t1", projectId: "p_sb1", messages: [], updated: 1 }], ["t2"]);
    await db.saveProfile(user, { customInstructions: "x", memories: [{ text: "m" }] });
    for (const s of c.seen) {
      assert.equal(s.headers.Authorization, "Bearer users-jwt");
      assert.equal(s.headers.apikey, "anon-key");
      assert.ok(!JSON.stringify(s).includes("service-key"));
    }
    assert.deepEqual(c.seen.map(s => s.method + " " + s.url.replace("https://proj.example/rest/v1", "")), [
      "POST /rpc/save_project", "POST /threads", "DELETE /threads?id=in.(t2)", "PATCH /profiles?id=eq.u1"]);
    assert.equal(c.seen[0].body.p_id, "p_sb1");
    assert.equal(c.seen[1].headers.Prefer, "resolution=merge-duplicates,return=minimal");
    assert.deepEqual(c.seen[3].body, { custom_instructions: "x", memories: [{ id: "", text: "m", source: "manual", created: 0 }] });
  });
  test("the compute store uses the service key (server only); sign-up carries the 13+ flag", async () => {
    const c = capture(7);
    await supabaseComputeStore(env, c.fetch).add({ userId: "u1", tier: "core", weight: 5 }, Date.now() - 1000, 100);
    assert.equal(c.seen[0].url, "https://proj.example/rest/v1/rpc/compute_add");
    assert.equal(c.seen[0].headers.apikey, "service-key");
    assert.equal(c.seen[0].headers.Authorization, undefined, "a new-style secret key is not a JWT: apikey header only");
    const j = capture(7);
    await supabaseComputeStore(Object.assign({}, env, { SUPABASE_SERVICE_ROLE_KEY: "eyJlegacy.jwt.key" }), j.fetch).add({ userId: "u1", tier: "core", weight: 5 }, Date.now() - 1000, 100);
    assert.equal(j.seen[0].headers.Authorization, "Bearer eyJlegacy.jwt.key");
    const s = capture({});
    const r = await supabaseAuth(env, s.fetch).signup("a@x.io", "long enough pw");
    assert.equal(s.seen[0].url, "https://proj.example/auth/v1/signup");
    assert.deepEqual(s.seen[0].body.data, { age_13_plus: true });
    assert.equal(s.seen[0].headers.apikey, "anon-key");
    assert.deepEqual(r, { confirm: true }, "no session yet = check your email");
  });
});

describe("compute store diagnostics (server log only)", () => {
  const { supabaseComputeStore, keyKind } = require("../web/server/db.js");
  const jwt = role => "eyJhbGciOiJIUzI1NiJ9." + Buffer.from(JSON.stringify({ role })).toString("base64url") + ".sig";
  test("names the kind of key, never the key", () => {
    assert.equal(keyKind("sb_secret_abc123"), "secret");
    assert.match(keyKind("sb_publishable_abc123"), /publishable \(wrong key/);
    assert.equal(keyKind(jwt("service_role")), "legacy jwt, role service_role");
    assert.match(keyKind(jwt("anon")), /role anon \(wrong key/);
    assert.equal(keyKind(""), "missing");
  });
  test("a refused call carries the database's reason and the key kind, without the key", async () => {
    const env = { SUPABASE_URL: "https://proj.example", SUPABASE_SERVICE_ROLE_KEY: "sb_publishable_TOPSECRETVALUE" };
    const f = async () => new Response(JSON.stringify({ code: "42501", message: "permission denied for function compute_add" }), { status: 403 });
    const err = await supabaseComputeStore(env, f).add({ userId: "u1", tier: "core", weight: 5 }, Date.now(), 100).catch(e => e);
    assert.match(err.message, /compute store 403 \(permission denied for function compute_add\) \[key: publishable/);
    assert.doesNotMatch(err.message, /TOPSECRETVALUE/);
  });
});
