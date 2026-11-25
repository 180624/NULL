// ================================================================
//  NULL studio bridge - tiny local relay between NULL.html and the
//  "NULL Agent" Roblox Studio plugin. zero dependencies.
//
//    NULL.html  --POST /command-->  bridge  <--GET /poll--  studio plugin
//    NULL.html  <--GET /result----  bridge  <--POST /result-- studio plugin
//    NULL.html  <--GET /snapshot--  bridge  <--POST /snapshot- studio plugin
//
//  security: listens on 127.0.0.1 only, and every request must carry the
//  secret token from bridge_token.txt (header X-Null-Token). CORS is open so
//  NULL.html (a file:// page) can call it, but without the token any other
//  website gets 401 and can't read your scripts or push code into studio.
//
//  on start it also (re)installs the plugin into %LOCALAPPDATA%\Roblox\Plugins
//  with the current token baked in.
//
//  run:  node studio_bridge.js            (Launch_NULL.vbs does this silently)
//        node studio_bridge.js --install  (only install the plugin, then exit)
// ================================================================
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = 41932;
const HOST = "127.0.0.1";
const VERSION = 2;
const DIR = __dirname;
const TOKEN_TXT = path.join(DIR, "bridge_token.txt");
const TOKEN_JS = path.join(DIR, "bridge_token.js");
const PLUGIN_TEMPLATE = path.join(DIR, "NullAgent.lua");
const PLUGIN_DIR = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "Roblox", "Plugins");
const LOG_FILE = path.join(DIR, "studio_bridge.log");
const MAX_BODY = 16 * 1024 * 1024;    // studio snapshots with many scripts can be big
const STUDIO_ALIVE_MS = 4000;          // plugin polls every ~0.6s; silence longer than this = offline
const SENT_TIMEOUT_MS = 30000;         // a command studio picked up but never answered
const RESULT_TTL_MS = 10 * 60 * 1000;
const ACTIONS = new Set(["write_script", "create_instance", "set_properties", "delete_instance", "read_script"]);
const CONFIG_FILE = path.join(DIR, "bridge_config.json");   // { vaultPath } (the groq key is never written to disk)
const MAX_NOTE_BYTES = 200 * 1024;

/* ---------- config (vault path persists; the groq key lives in memory only) ---------- */
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {}; } catch (e) { config = {}; }
let groqKeyMemory = "";
function saveConfig() { try { fs.writeFileSync(CONFIG_FILE, JSON.stringify({ vaultPath: config.vaultPath || "" }, null, 2)); } catch (e) { log("config save failed: " + e.message); } }

/* ---------- obsidian vault: every path is forced to stay inside the vault ---------- */
const sameOrInside = (root, p) => { const r = root.toLowerCase(), q = p.toLowerCase(); return q === r || q.startsWith(r.endsWith(path.sep) ? r : r + path.sep); };
function vaultRoot() {
  const v = config.vaultPath;
  if (!v) throw new Error("no obsidian vault configured");
  let real;
  try { real = fs.realpathSync(v); } catch (e) { throw new Error("vault folder not found: " + v); }
  if (!fs.statSync(real).isDirectory()) throw new Error("vault path is not a folder");
  return real;
}
// relative note path -> absolute path inside the vault. blocks absolute paths, "..", dot folders and symlink escapes
function vaultResolve(rel, mustExist) {
  const root = vaultRoot();
  if (typeof rel !== "string" || !rel.trim()) throw new Error("missing file");
  const norm = rel.replace(/\\/g, "/").replace(/^\/+/, "");
  const parts = norm.split("/").filter(Boolean);
  if (path.isAbsolute(rel) || /^[a-z]:/i.test(rel) || parts.some(p => p === ".." || p === "." || p.startsWith("."))) throw new Error("path not allowed");
  const full = path.resolve(root, ...parts);
  if (!sameOrInside(root, full) || full === root) throw new Error("path escapes the vault");
  if (fs.existsSync(full)) {
    const real = fs.realpathSync(full);
    if (!sameOrInside(root, real)) throw new Error("path escapes the vault");
  } else if (mustExist) throw new Error("note not found: " + parts.join("/"));
  return full;
}
let noteCache = { at: 0, root: "", notes: [] };
function listNotes() {
  const root = vaultRoot();
  if (noteCache.root === root && Date.now() - noteCache.at < 10000) return noteCache.notes;
  const notes = [];
  const walk = (dir, depth) => {
    if (depth > 12 || notes.length >= 20000) return;
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, depth + 1);
      else if (e.isFile() && e.name.toLowerCase().endsWith(".md")) {
        let st = null; try { st = fs.statSync(full); } catch (err) {}
        notes.push({ file: path.relative(root, full).split(path.sep).join("/"), size: st ? st.size : 0, mtime: st ? st.mtimeMs : 0 });
      }
    }
  };
  walk(root, 0);
  noteCache = { at: Date.now(), root, notes };
  return notes;
}
function searchNotes(query, limit) {
  const words = String(query || "").toLowerCase().split(/[^a-z0-9_]+/).filter(w => w.length > 1).slice(0, 8);
  if (!words.length) return [];
  const root = vaultRoot();
  const scored = [];
  for (const n of listNotes()) {
    const title = n.file.toLowerCase();
    let score = 0;
    for (const w of words) if (title.includes(w)) score += 6;
    let text = "";
    if (n.size < 400 * 1024) { try { text = fs.readFileSync(path.join(root, n.file), "utf8"); } catch (e) {} }
    const low = text.toLowerCase();
    let firstHit = -1;
    for (const w of words) {
      let i = low.indexOf(w), hits = 0;
      if (i >= 0 && (firstHit < 0 || i < firstHit)) firstHit = i;
      while (i >= 0 && hits < 20) { hits++; i = low.indexOf(w, i + w.length); }
      score += Math.min(hits, 10);
    }
    if (score > 0) {
      const at = Math.max(0, firstHit - 80);
      scored.push({ file: n.file, score, snippet: text.slice(at, at + 260).replace(/\s+/g, " ").trim() });
    }
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit || 8);
}
function safeName(s, max) {
  return String(s || "").replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]+/g, "-").replace(/\s+/g, " ").replace(/^[.\-\s]+|[.\-\s]+$/g, "").slice(0, max || 120);
}
function writeNote(b) {
  const title = safeName(String(b.title || "").replace(/\.md$/i, ""));
  if (!title) throw new Error("missing note title");
  const content = String(b.content || "");
  if (!content.trim()) throw new Error("missing note content");
  if (Buffer.byteLength(content) > MAX_NOTE_BYTES) throw new Error("note too large");
  const folder = String(b.folder || "").split(/[\\/]+/).map(p => safeName(p, 60)).filter(Boolean).join("/");
  const rel = (folder ? folder + "/" : "") + title + ".md";
  const full = vaultResolve(rel, false);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  const exists = fs.existsSync(full);
  if (exists) fs.appendFileSync(full, "\n\n---\n\n" + content.trim() + "\n");
  else fs.writeFileSync(full, (/^#\s/.test(content.trim()) ? "" : "# " + title + "\n\n") + content.trim() + "\n");
  noteCache.at = 0;
  return { file: rel, created: !exists };
}
// find obsidian vaults (folders holding a .obsidian dir) on C: and E: without crawling forever
async function detectVaults() {
  const home = os.homedir();
  const roots = [path.join(home, "Documents"), path.join(home, "Desktop"), path.join(home, "OneDrive"), home, "E:\\", "C:\\"];
  const skip = /^(\$recycle\.bin|system volume information|windows|program files|program files \(x86\)|programdata|appdata|node_modules|\.git|ollamamodels|recovery|perflogs)$/i;
  const found = new Set();
  const seen = new Set();
  const started = Date.now();
  for (const r of roots) {
    const queue = [[r, 0]];
    while (queue.length && Date.now() - started < 6000 && seen.size < 60000) {
      const [dir, depth] = queue.shift();
      const key = dir.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let entries;
      try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) { continue; }
      if (entries.some(e => e.isDirectory() && e.name === ".obsidian")) { found.add(dir); continue; }
      if (depth >= 5) continue;
      for (const e of entries) if (e.isDirectory() && !e.name.startsWith(".") && !skip.test(e.name)) queue.push([path.join(dir, e.name), depth + 1]);
    }
  }
  return [...found];
}

/* ---------- log (hidden process, so keep a small log file) ---------- */
function log(msg) {
  const line = new Date().toISOString() + "  " + msg + "\n";
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 512 * 1024) fs.writeFileSync(LOG_FILE, "");
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) { /* logging must never crash the bridge */ }
}

/* ---------- token ---------- */
function loadToken() {
  let t = "";
  try { t = fs.readFileSync(TOKEN_TXT, "utf8").trim(); } catch (e) {}
  if (!/^[a-f0-9]{32,}$/.test(t)) {
    t = crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(TOKEN_TXT, t);
    log("generated a new bridge token");
  }
  const js = "// written by studio_bridge.js - lets NULL.html talk to the local bridge\nwindow.NULL_BRIDGE_TOKEN = \"" + t + "\";\n";
  let cur = null;
  try { cur = fs.readFileSync(TOKEN_JS, "utf8"); } catch (e) {}
  if (cur !== js) fs.writeFileSync(TOKEN_JS, js);
  return t;
}
const TOKEN = loadToken();
const TOKEN_BUF = Buffer.from(TOKEN);
function tokenOk(req, url) {
  const got = Buffer.from(String(req.headers["x-null-token"] || url.searchParams.get("token") || ""));
  return got.length === TOKEN_BUF.length && crypto.timingSafeEqual(got, TOKEN_BUF);
}

/* ---------- plugin install ---------- */
function installPlugin() {
  try {
    const tpl = fs.readFileSync(PLUGIN_TEMPLATE, "utf8");
    const out = tpl.split("__NULL_BRIDGE_TOKEN__").join(TOKEN);
    fs.mkdirSync(PLUGIN_DIR, { recursive: true });
    const dest = path.join(PLUGIN_DIR, "NullAgent.lua");
    let cur = null;
    try { cur = fs.readFileSync(dest, "utf8"); } catch (e) {}
    if (cur !== out) { fs.writeFileSync(dest, out); log("plugin installed -> " + dest); }
    return dest;
  } catch (e) {
    log("plugin install failed: " + e.message);
    return null;
  }
}

if (process.argv.includes("--install")) {
  const dest = installPlugin();
  console.log(dest ? "installed " + dest : "install failed, see studio_bridge.log");
  process.exit(dest ? 0 : 1);
}

/* ---------- state ---------- */
const state = {
  snapshot: { placeName: "", placeId: 0, explorerTree: "", scriptsSourceMap: {}, recentOutputErrors: [], lastPing: 0, updated: 0 },
  queue: [],            // commands waiting for studio
  inflight: new Map(),  // id -> command studio has picked up
  results: new Map(),   // id -> { ok, message, data, at }
  seq: 0
};
const studioConnected = () => Date.now() - state.snapshot.lastPing < STUDIO_ALIVE_MS;

function sweep() {
  const now = Date.now();
  for (const [id, cmd] of state.inflight) {
    if (now - cmd.sentAt > SENT_TIMEOUT_MS) {
      state.inflight.delete(id);
      state.results.set(id, { ok: false, message: "studio picked this up but never answered", at: now });
    }
  }
  for (const [id, r] of state.results) if (now - r.at > RESULT_TTL_MS) state.results.delete(id);
  // commands nobody collected for a while (studio closed) fail instead of running later by surprise
  state.queue = state.queue.filter(cmd => {
    if (now - cmd.created > SENT_TIMEOUT_MS) {
      state.results.set(cmd.id, { ok: false, message: "studio isn't connected (is the NULL Agent button on?)", at: now });
      return false;
    }
    return true;
  });
}
setInterval(sweep, 2000).unref();

/* ---------- http helpers ---------- */
function cors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Null-Token");
  res.setHeader("Access-Control-Allow-Private-Network", "true");
  res.setHeader("Access-Control-Max-Age", "600");
}
function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch (e) { reject(new Error("invalid json")); }
    });
    req.on("error", reject);
  });
}

/* ---------- routes ---------- */
async function route(req, res, url) {
  const p = url.pathname;

  if (req.method === "GET" && p === "/status") {
    return send(res, 200, {
      ok: true, version: VERSION, studio: studioConnected(),
      lastPing: state.snapshot.lastPing, placeName: state.snapshot.placeName,
      queued: state.queue.length, inflight: state.inflight.size, groqKey: !!groqKeyMemory
    });
  }

  // studio -> bridge: latest view of the place (scripts arrive as a delta unless full=true)
  if (req.method === "POST" && p === "/snapshot") {
    const b = await readBody(req);
    const snap = state.snapshot;
    if (typeof b.placeName === "string") snap.placeName = b.placeName;
    if (typeof b.placeId === "number") snap.placeId = b.placeId;
    if (typeof b.explorerTree === "string") snap.explorerTree = b.explorerTree;
    if (Array.isArray(b.recentOutputErrors)) snap.recentOutputErrors = b.recentOutputErrors.slice(-30);
    if (b.full) snap.scriptsSourceMap = {};
    if (b.scriptsSourceMap && typeof b.scriptsSourceMap === "object") {
      for (const [k, v] of Object.entries(b.scriptsSourceMap)) if (typeof v === "string") snap.scriptsSourceMap[k] = v;
    }
    if (Array.isArray(b.removedScripts)) for (const k of b.removedScripts) delete snap.scriptsSourceMap[k];
    snap.lastPing = Date.now();
    snap.updated = Date.now();
    return send(res, 200, { ok: true });
  }

  // NULL.html <- bridge: snapshot (script paths only unless ?sources=1)
  if (req.method === "GET" && p === "/snapshot") {
    const snap = state.snapshot;
    const withSources = url.searchParams.get("sources") === "1";
    return send(res, 200, {
      ok: true, studio: studioConnected(), placeName: snap.placeName, placeId: snap.placeId,
      explorerTree: snap.explorerTree, recentOutputErrors: snap.recentOutputErrors,
      scripts: Object.keys(snap.scriptsSourceMap).sort(),
      scriptsSourceMap: withSources ? snap.scriptsSourceMap : undefined,
      lastPing: snap.lastPing, updated: snap.updated
    });
  }

  // NULL.html -> bridge: queue an action for studio
  if (req.method === "POST" && p === "/command") {
    const b = await readBody(req);
    if (!ACTIONS.has(b.type)) return send(res, 400, { ok: false, error: "unknown action type" });
    if (typeof b.path !== "string" && typeof b.parent !== "string") return send(res, 400, { ok: false, error: "missing path" });
    const id = "c" + (++state.seq) + "_" + Date.now().toString(36);
    state.queue.push(Object.assign({}, b, { id, created: Date.now() }));
    return send(res, 200, { ok: true, id, studio: studioConnected() });
  }

  // studio -> bridge: give me queued work (also counts as a heartbeat)
  if (req.method === "GET" && p === "/poll") {
    state.snapshot.lastPing = Date.now();
    const now = Date.now();
    const commands = state.queue.splice(0, 20).map(cmd => {
      state.inflight.set(cmd.id, Object.assign({}, cmd, { sentAt: now }));
      const out = Object.assign({}, cmd);
      delete out.created;
      return out;
    });
    return send(res, 200, { ok: true, commands });
  }

  // studio -> bridge: how an action went
  if (req.method === "POST" && p === "/result") {
    const b = await readBody(req);
    if (typeof b.id !== "string") return send(res, 400, { ok: false, error: "missing id" });
    state.inflight.delete(b.id);
    state.results.set(b.id, { ok: !!b.ok, message: String(b.message || ""), data: b.data, at: Date.now() });
    state.snapshot.lastPing = Date.now();
    return send(res, 200, { ok: true });
  }

  // NULL.html <- bridge: is my action done yet?
  if (req.method === "GET" && p === "/result") {
    const id = url.searchParams.get("id") || "";
    const r = state.results.get(id);
    if (r) return send(res, 200, Object.assign({ done: true }, r));
    const queued = state.queue.some(c => c.id === id);
    if (queued || state.inflight.has(id)) return send(res, 200, { done: false, status: queued ? "queued" : "running" });
    return send(res, 404, { done: true, ok: false, message: "unknown action id" });
  }

  /* ---------- config sync from NULL.html ---------- */
  // groq key: memory only, so train_eval.js can use the key saved in NULL without it ever touching disk
  if (req.method === "POST" && p === "/config/groq") {
    const b = await readBody(req);
    groqKeyMemory = typeof b.key === "string" ? b.key.trim().slice(0, 200) : "";
    return send(res, 200, { ok: true, hasKey: !!groqKeyMemory });
  }
  if (req.method === "GET" && p === "/config/groq") return send(res, 200, { ok: true, key: groqKeyMemory });

  /* ---------- obsidian vault ---------- */
  if (req.method === "GET" && p === "/vault/status") {
    if (!config.vaultPath) return send(res, 200, { ok: true, configured: false });
    try {
      const root = vaultRoot();
      return send(res, 200, { ok: true, configured: true, path: root, name: path.basename(root), notes: listNotes().length, obsidian: fs.existsSync(path.join(root, ".obsidian")) });
    } catch (e) { return send(res, 200, { ok: true, configured: true, path: config.vaultPath, error: e.message }); }
  }
  if (req.method === "POST" && p === "/vault/config") {
    const b = await readBody(req);
    const v = String(b.path || "").trim();
    if (!v) { config.vaultPath = ""; saveConfig(); return send(res, 200, { ok: true, configured: false }); }
    if (!path.isAbsolute(v)) return send(res, 400, { ok: false, error: "use a full folder path, like E:\\Notes\\MyVault" });
    try {
      const real = fs.realpathSync(v);
      if (!fs.statSync(real).isDirectory()) throw new Error("not a folder");
      config.vaultPath = real; saveConfig(); noteCache.at = 0;
      log("vault set -> " + real);
      return send(res, 200, { ok: true, configured: true, path: real, name: path.basename(real), notes: listNotes().length, obsidian: fs.existsSync(path.join(real, ".obsidian")) });
    } catch (e) { return send(res, 400, { ok: false, error: "folder not found: " + v }); }
  }
  if (req.method === "GET" && p === "/vault/detect") return send(res, 200, { ok: true, vaults: await detectVaults() });
  if (req.method === "GET" && p === "/vault/list") {
    try {
      const q = url.searchParams.get("q");
      if (q) return send(res, 200, { ok: true, results: searchNotes(q, Number(url.searchParams.get("limit")) || 8) });
      const notes = listNotes();
      return send(res, 200, { ok: true, count: notes.length, notes: notes.slice(0, 2000).map(n => n.file) });
    } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }
  if (req.method === "GET" && p === "/vault/read") {
    try {
      const rel = url.searchParams.get("file") || "";
      if (!/\.md$/i.test(rel)) throw new Error("only .md notes can be read");
      const full = vaultResolve(rel, true);
      let text = fs.readFileSync(full, "utf8");
      const trimmed = text.length > 60000;
      if (trimmed) text = text.slice(0, 60000);
      return send(res, 200, { ok: true, file: path.relative(vaultRoot(), full).split(path.sep).join("/"), content: text, trimmed });
    } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }
  if (req.method === "POST" && p === "/vault/write") {
    try { return send(res, 200, Object.assign({ ok: true }, writeNote(await readBody(req)))); }
    catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }

  return send(res, 404, { ok: false, error: "not found" });
}

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, "http://" + HOST);
  if (!tokenOk(req, url)) return send(res, 401, { ok: false, error: "bad or missing token" });
  try { await route(req, res, url); }
  catch (e) { send(res, 400, { ok: false, error: e.message }); }
});

server.on("error", e => {
  if (e.code === "EADDRINUSE") { log("port " + PORT + " already in use, another bridge is running; exiting"); process.exit(0); }
  log("server error: " + e.message);
  process.exit(1);
});

installPlugin();
server.listen(PORT, HOST, () => log("bridge listening on http://" + HOST + ":" + PORT));
