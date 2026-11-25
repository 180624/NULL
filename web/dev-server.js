// ================================================================
//  local dev server for the web edition: web/dist + POST /api/chat, on 127.0.0.1 only.
//  for trying the web build on this pc before it's deployed (step W6). never expose it.
//
//    node web/build.js
//    node --env-file=web/.env.dev web/dev-server.js        (port 8790; or pass another)
//
//  web/.env.dev (git-ignored) holds the server-side settings the deployed edition will have:
//    AI_BASE_URL=https://...       an openai-compatible endpoint
//    AI_API_KEY=...                the one hosted key
//    MODEL_CORE=...                model for NULL Core
//    MODEL_DEEP=...                model for NULL Deep (optional, falls back to core)
//    DEV_ALLOW_ANON=1              until sign-in exists (W4), lets this dev server chat without an account
//    DEV_PLAN=core|deep            the dev user's plan (default core; BETA_START makes everyone deep for 14 days)
//    MODEL_LIGHT=...               the light model used past 100% of the compute bar (optional, falls back to core)
//    COMPUTE_BUDGET, LIGHT_DAILY_CAP, GLOBAL_DAILY_CAP, BETA_START ...   see web/server/compute.js
//  compute is kept in memory here: it resets when the dev server restarts
// ================================================================
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const { Readable } = require("stream");
const { handleChat, handleCompute } = require("./server/chat.js");
const { createCompute, memoryStore } = require("./server/compute.js");

const PORT = Number(process.argv[2]) || Number(process.env.WEB_DEV_PORT) || 8790;
const HOST = "127.0.0.1";
const DIST = path.join(__dirname, "dist");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".png": "image/png", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };

const compute = createCompute(process.env, memoryStore());
const deps = {
  authenticate: async () => process.env.DEV_ALLOW_ANON === "1" ? { id: "dev", plan: process.env.DEV_PLAN === "deep" ? "deep" : "core" } : null,
  compute: {
    status: compute.status, reserve: compute.reserve,
    record: async (user, tier, usage, reservation) => {
      const view = await compute.record(user, tier, usage, reservation);
      if (usage) console.log("usage", user.id, tier, usage.prompt_tokens + "+" + usage.completion_tokens, "· compute " + view.pct + "%");
      return view;
    }
  }
};

function serveFile(res, urlPath) {
  const rel = urlPath === "/" ? "index.html" : decodeURIComponent(urlPath).replace(/^\/+/, "");
  const file = path.resolve(DIST, rel);
  if (!file.startsWith(DIST + path.sep) || !TYPES[path.extname(file)]) { res.writeHead(404); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file)], "Cache-Control": "no-store" });
    res.end(data);
  });
}

async function serveApi(req, res) {
  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ctl.abort(); });
  const request = new Request("http://" + HOST + ":" + PORT + req.url, {
    method: req.method, headers: req.headers, signal: ctl.signal,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : Readable.toWeb(req), duplex: "half" });
  const response = await (new URL(req.url, "http://x").pathname === "/api/compute" ? handleCompute : handleChat)(request, process.env, deps);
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
  if (url.pathname === "/api/chat" || url.pathname === "/api/compute") return serveApi(req, res).catch(e => { if (!res.headersSent) res.writeHead(500); res.end(); });
  if (req.method !== "GET") { res.writeHead(405); return res.end(); }
  serveFile(res, url.pathname);
});
if (require.main === module) {
  if (!fs.existsSync(path.join(DIST, "index.html"))) { console.error("web/dist is missing: run node web/build.js first"); process.exit(1); }
  server.listen(PORT, HOST, () => console.log("NULL web edition (dev) on http://" + HOST + ":" + PORT + " · model " + (process.env.MODEL_CORE ? "set" : "NOT set") + " · sign-in " + (process.env.DEV_ALLOW_ANON === "1" ? "skipped (dev)" : "required")));
}
module.exports = { server };
