// W6: the Cloudflare Pages Function, the deploy files the build adds, and the live-site checker.
"use strict";
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const P = require("../web/server/pages.js");
const B = require("../web/build.js");
const { devAuth } = require("../web/server/auth.js");
const { memoryDb } = require("../web/server/db.js");
const { createCompute, memoryStore } = require("../web/server/compute.js");
const { check } = require("../web/check-deploy.js");

const ROOT = path.join(__dirname, "..");
const ctx = (p, init, env) => ({ request: new Request("https://null.example" + p, init), env: env || {} });
const post = (p, body, ip) => ({ method: "POST", headers: Object.assign({ "content-type": "application/json" }, ip ? { "cf-connecting-ip": ip } : {}), body: JSON.stringify(body) });
function memDeps() {
  const env = { DEV_JWT_SECRET: "k".repeat(64) }, db = memoryDb();
  return { env, deps: { db, auth: devAuth(env, db), compute: createCompute(env, memoryStore()) } };
}

describe("Pages Function", () => {
  test("refuses to run without its settings, and says which are missing only in the log", async () => {
    const logged = [], orig = console.error;
    console.error = m => logged.push(String(m));
    try {
      const r = await P.handle(ctx("/api/me", {}, { SUPABASE_URL: "https://x.example" }));
      assert.equal(r.status, 503);
      const t = await r.text();
      assert.doesNotMatch(t, /SUPABASE|AI_|MODEL/);
      assert.match(logged.join("\n"), /SUPABASE_ANON_KEY.*AI_API_KEY.*MODEL_CORE/);
    } finally { console.error = orig; }
  });
  test("lists exactly the settings production needs", () => {
    assert.deepEqual(P.missing({}), P.REQUIRED);
    const full = Object.fromEntries(P.REQUIRED.map(k => [k, "v"]));
    assert.deepEqual(P.missing(full), []);
    assert.deepEqual(P.missing(Object.assign({}, full, { AI_API_KEY: "  " })), ["AI_API_KEY"]);
  });
  test("runs the whole API: sign up (13+), sign in, then signed-in routes", async () => {
    P._resetLimits();
    const { env, deps } = memDeps();
    const no = await P.handle(ctx("/api/auth/signup", post("/", { email: "a@x.io", password: "long enough pw" }), env), { deps });
    assert.equal(no.status, 400, "sign-up without the 13+ confirmation is refused");
    const up = await (await P.handle(ctx("/api/auth/signup", post("/", { email: "a@x.io", password: "long enough pw", age13: true }), env), { deps })).json();
    assert.ok(up.ok && up.session.access_token);
    const me = await P.handle(ctx("/api/me", { headers: { authorization: "Bearer " + up.session.access_token } }, env), { deps });
    assert.equal(me.status, 200);
    assert.equal((await me.json()).email, "a@x.io");
    assert.equal((await P.handle(ctx("/api/me", {}, env), { deps })).status, 401);
  });
  test("the account still loads when the compute bar's store fails (so chats load and save)", async () => {
    P._resetLimits();
    const { env, deps } = memDeps();
    const up = await (await P.handle(ctx("/api/auth/signup", post("/", { email: "c@x.io", password: "long enough pw", age13: true }), env), { deps })).json();
    const broken = Object.assign({}, deps, { compute: { status: async () => { throw new Error("compute store 403"); } } });
    const orig = console.error, logged = []; console.error = m => logged.push(String(m));
    try {
      const me = await P.handle(ctx("/api/me", { headers: { authorization: "Bearer " + up.session.access_token } }, env), { deps: broken });
      assert.equal(me.status, 200);
      assert.equal((await me.json()).compute, null);
      assert.match(logged.join("\n"), /compute store 403/, "the cause goes to the server log");
    } finally { console.error = orig; }
  });
  test("slows down repeated sign-in attempts from one address, not from others", async () => {
    P._resetLimits();
    const { env, deps } = memDeps();
    const now = 1e12;
    for (let i = 0; i < 20; i++) {
      const r = await P.handle(ctx("/api/auth/signin", post("/", { email: "a@x.io", password: "wrong pw " + i }, "203.0.113.9"), env), { deps, now });
      assert.notEqual(r.status, 429);
    }
    const blocked = await P.handle(ctx("/api/auth/signin", post("/", { email: "a@x.io", password: "x" }, "203.0.113.9"), env), { deps, now });
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers.get("retry-after"), "600");
    const other = await P.handle(ctx("/api/auth/signin", post("/", { email: "a@x.io", password: "x" }, "198.51.100.4"), env), { deps, now });
    assert.notEqual(other.status, 429);
    const later = await P.handle(ctx("/api/auth/signin", post("/", { email: "a@x.io", password: "x" }, "203.0.113.9"), env), { deps, now: now + 11 * 60 * 1000 });
    assert.notEqual(later.status, 429, "the window rolls");
  });
  test("a crash answers a plain 500 with no detail", async () => {
    const { env, deps } = memDeps();
    const broken = Object.assign({}, deps, { db: new Proxy({}, { get: () => { throw new Error("secret internals at E:\\NULL"); } }) });
    const up = await (await P.handle(ctx("/api/auth/signup", post("/", { email: "b@x.io", password: "long enough pw", age13: true }), env), { deps })).json();
    const r = await P.handle(ctx("/api/projects", { headers: { authorization: "Bearer " + up.session.access_token } }, env), { deps: broken });
    assert.equal(r.status, 500);
    assert.doesNotMatch(await r.text(), /secret|NULL\\|E:/);
  });
  test("production wiring talks to the project's Supabase and the hosted endpoint only", async () => {
    const seen = [];
    const fake = async (url, init) => { seen.push(String(url)); return new Response(JSON.stringify({ error: "invalid_grant", error_description: "Invalid login credentials" }), { status: 400 }); };
    const env = { SUPABASE_URL: "https://proj.example", SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "sb_secret_x", AI_BASE_URL: "https://ai.example/v1", AI_API_KEY: "k", MODEL_CORE: "m" };
    const r = await P.handle(ctx("/api/auth/signin", post("/", { email: "a@x.io", password: "pw" }), env), { deps: P.productionDeps(env, fake) });
    assert.equal(r.status, 400);
    assert.ok(seen.length && seen.every(u => u.startsWith("https://proj.example/auth/v1/")), seen.join(", "));
  });
  test("the Function file (functions/api/[[path]].js) loads and hands requests to the server code", async () => {
    const mod = await import(pathToFileURL(path.join(ROOT, "functions", "api", "[[path]].js")).href);
    assert.equal(typeof mod.onRequest, "function");
    const orig = console.error; console.error = () => {};
    try { assert.equal((await mod.onRequest(ctx("/api/me", {}, {}))).status, 503); } finally { console.error = orig; }
  });
});

describe("deploy files in the build", () => {
  const OUT = fs.mkdtempSync(path.join(require("os").tmpdir(), "null-w6-test-"));
  before(() => B.build(OUT));
  after(() => fs.rmSync(OUT, { recursive: true, force: true }));
  test("only /api/* runs the Function", () => {
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(OUT, "_routes.json"), "utf8")), { version: 1, include: ["/api/*"], exclude: [] });
  });
  test("security headers: same-origin only, no framing, no sniffing", () => {
    const h = fs.readFileSync(path.join(OUT, "_headers"), "utf8");
    assert.match(h, /^\/\*\n/);
    assert.match(h, /Content-Security-Policy: default-src 'self';.*connect-src 'self';.*frame-ancestors 'none'/);
    assert.match(h, /X-Frame-Options: DENY/);
    assert.match(h, /X-Content-Type-Options: nosniff/);
  });
  test("the page loads nothing from other sites (so the policy can stay 'self')", () => {
    const page = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
    // things a page loads by itself: any src=, and <link href> (stylesheets, icons, manifests). an <a href> only goes there when clicked
    const loads = [...page.matchAll(/src=["'](https?:)?\/\/[^"']+/g), ...page.matchAll(/<link\b[^>]*\bhref=["'](https?:)?\/\/[^"']+/g)].map(m => m[0]);
    assert.deepEqual(loads, []);
    // the only links off the site are the Windows download and its release notes, on this project's GitHub
    const away = [...page.matchAll(/<a\b[^>]*\bhref=["'](https?:\/\/[^"']+)/g)].map(m => m[1]);
    assert.ok(away.length >= 1 && away.every(u => u.startsWith("https://github.com/180624/NULL/releases/")), away.join(", "));
  });
  test("the Windows download points at the latest release's stable installer name", () => {
    const page = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
    assert.match(page, /href="https:\/\/github\.com\/180624\/NULL\/releases\/latest\/download\/NULL-Setup\.exe"/);
    assert.match(page, />Download for Windows</);
  });
  test("a 404 page ships; server code never does", () => {
    assert.ok(fs.existsSync(path.join(OUT, "404.html")));
    for (const bad of ["functions", "server", "pages.js", "api.js", "chat.js", "null_core.js"]) assert.ok(!fs.existsSync(path.join(OUT, bad)), bad);
  });
});

describe("live-site checker", () => {
  test("passes a clean site served like Pages serves it", async () => {
    const OUT = fs.mkdtempSync(path.join(require("os").tmpdir(), "null-w6-site-"));
    B.build(OUT);
    const headers = { "content-security-policy": "default-src 'self'", "x-frame-options": "DENY", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" };
    const site = async url => {
      const p = new URL(url).pathname;
      if (p.startsWith("/api/")) return new Response("{}", { status: 401 });
      const f = p === "/" ? "index.html" : decodeURIComponent(p.slice(1));
      const file = path.join(OUT, f);
      if (!f.startsWith("_") && fs.existsSync(file) && fs.statSync(file).isFile()) return new Response(fs.readFileSync(file), { status: 200, headers });
      return new Response(fs.readFileSync(path.join(OUT, "404.html")), { status: 404, headers });
    };
    // _headers and _routes.json are read by Pages, not served: the checker fetches them, so serve them here
    const withSpecial = async url => { const p = new URL(url).pathname; return (p === "/_headers" || p === "/_routes.json") ? new Response(fs.readFileSync(path.join(OUT, p.slice(1))), { status: 200 }) : site(url); };
    const r = await check("https://null.example", withSpecial);
    fs.rmSync(OUT, { recursive: true, force: true });
    assert.deepEqual(r.problems, []);
  });
  test("catches a leak, an exposed server file and a missing setting", async () => {
    const site = async url => {
      const p = new URL(url).pathname;
      if (p === "/null_core.client.js") return new Response("const k = 'gsk_live';", { status: 200 });
      if (p === "/null_core.js") return new Response("module.exports = {}", { status: 200 });
      if (p.startsWith("/api/")) return new Response("{}", { status: 503 });
      if (p === "/" || p.endsWith(".html") || p.endsWith(".json") || p.startsWith("/_") || p.endsWith(".js") || p.endsWith(".webmanifest")) return new Response("ok", { status: p.startsWith("/no-such") ? 404 : 200 });
      return new Response("", { status: 404 });
    };
    const r = await check("https://null.example", site);
    const all = r.problems.join("\n");
    assert.match(all, /null_core\.client\.js leaks/);
    assert.match(all, /\/null_core\.js is served/);
    assert.match(all, /503: a setting is missing/);
    assert.match(all, /no content-security-policy header/);
  });
});
