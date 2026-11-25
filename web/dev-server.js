// ================================================================
//  local dev server for the web edition: web/dist + every /api route, on 127.0.0.1 only.
//  for trying the web build on this pc before it's deployed (step W6). never expose it.
//
//    node web/build.js
//    node --env-file=web/.env.dev web/dev-server.js        (port 8790; or pass another)
//
//  web/.env.dev (git-ignored) holds the server-side settings the deployed edition will have:
//    AI_BASE_URL=https://...       an openai-compatible endpoint
//    AI_API_KEY=...                the one hosted key
//    MODEL_CORE=... MODEL_DEEP=... MODEL_LIGHT=...   models per tier (deep and light fall back to core)
//    COMPUTE_BUDGET, LIGHT_DAILY_CAP, GLOBAL_DAILY_CAP, BETA_START ...   see web/server/compute.js
//  accounts and data:
//    with SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY (+ SUPABASE_JWT_SECRET for HS256 projects)
//      -> your supabase project (schema.sql + compute.sql applied)
//    without them -> accounts, projects, chats and compute in memory, gone when this server stops
// ================================================================
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { handleApi } = require("./server/api.js");
const { devAuth, supabaseAuth } = require("./server/auth.js");
const { memoryDb, supabaseDb, supabaseComputeStore } = require("./server/db.js");
const { createCompute, memoryStore } = require("./server/compute.js");

const PORT = Number(process.argv[2]) || Number(process.env.WEB_DEV_PORT) || 8790;
const HOST = "127.0.0.1";
const DIST = path.join(__dirname, "dist");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".json": "application/json" };

const env = Object.assign({}, process.env);
const cloud = !!(env.SUPABASE_URL && env.SUPABASE_ANON_KEY && env.SUPABASE_SERVICE_ROLE_KEY);
if (!cloud && !env.DEV_JWT_SECRET) env.DEV_JWT_SECRET = require("crypto").randomBytes(32).toString("hex");   // dev tokens die with the server
const db = cloud ? supabaseDb(env, fetch) : memoryDb();
const deps = {
  db,
  auth: cloud ? supabaseAuth(env, fetch) : devAuth(env, db),
  compute: createCompute(env, cloud ? supabaseComputeStore(env, fetch) : memoryStore())
};

// the same security headers Cloudflare Pages adds from dist/_headers (the "/*" block), so the policy is tried locally
function siteHeaders() {
  try {
    const lines = fs.readFileSync(path.join(DIST, "_headers"), "utf8").split("\n"), out = {};
    let on = false;
    for (const l of lines) { if (!/^\s/.test(l)) { on = l.trim() === "/*"; continue; } const m = on && /^\s+([^:]+):\s*(.*)$/.exec(l); if (m) out[m[1]] = m[2]; }
    return out;
  } catch (e) { return {}; }
}

function serveFile(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const file = path.resolve(DIST, rel);
  const notFound = () => { res.writeHead(404, Object.assign({ "Content-Type": TYPES[".html"] }, siteHeaders())); res.end(fs.existsSync(path.join(DIST, "404.html")) ? fs.readFileSync(path.join(DIST, "404.html")) : ""); };
  if (!file.startsWith(DIST + path.sep) || !TYPES[path.extname(file)] || path.basename(file).startsWith("_")) return notFound();
  fs.readFile(file, (err, data) => {
    if (err) return notFound();
    res.writeHead(200, Object.assign({ "Content-Type": TYPES[path.extname(file)], "Cache-Control": "no-store" }, siteHeaders()));
    res.end(data);
  });
}

async function serveApi(req, res) {
  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ctl.abort(); });
  const request = new Request("http://" + HOST + ":" + PORT + req.url, {
    method: req.method, headers: req.headers, signal: ctl.signal,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req), duplex: "half" });
  const response = await handleApi(request, env, deps);
  const headers = {};
  response.headers.forEach((v, k) => { headers[k] = v; });
  res.writeHead(response.status, headers);
  if (!response.body) return res.end();
  try { for await (const chunk of response.body) res.write(chunk); } catch (e) { /* stopped */ }
  res.end();
}

const server = http.createServer((req, res) => {
  const host = String(req.headers.host || "").toLowerCase();
  if (host !== HOST + ":" + PORT && host !== "localhost:" + PORT) { res.writeHead(421); return res.end(); }
  const url = new URL(req.url, "http://" + HOST);
  if (url.pathname.startsWith("/api/")) return serveApi(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end(); });
  if (req.method !== "GET") { res.writeHead(405); return res.end(); }
  serveFile(res, url.pathname);
});
if (require.main === module) {
  if (!fs.existsSync(path.join(DIST, "index.html"))) { console.error("web/dist is missing: run node web/build.js first"); process.exit(1); }
  server.listen(PORT, HOST, () => console.log("NULL web edition (dev) on http://" + HOST + ":" + PORT + " · model " + (env.MODEL_CORE ? "set" : "NOT set") +
    " · accounts " + (cloud ? "supabase" : "in memory (gone on restart)")));
}
module.exports = { server };
