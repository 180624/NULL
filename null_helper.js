// ================================================================
//  NULL local helper - tiny local server that gives NULL.html access
//  to things a browser page can't reach on its own. zero dependencies.
//
//    NULL.html  --/vault/*-->           helper  -->  obsidian vault (.md only)
//    NULL.html  --/projects, /project-> helper  -->  E:\NULL\data\projects\<id>\ (project_state.json + history)
//    NULL.html  --/archive/chats-->     helper  -->  E:\NULL\archive_roblox\ (one-time chat archive)
//
//  security: listens on 127.0.0.1 only, and every request must carry the
//  secret token from bridge_token.txt in the X-Null-Token header. CORS is open
//  so NULL.html (a file:// page) can call it, but without the token any other
//  website gets 401. (phase 6 serves NULL from here and closes CORS.)
//
//  run:  node null_helper.js     (Launch_NULL.vbs does this silently)
// ================================================================
"use strict";
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const os = require("os");

const PORT = Number(process.env.NULL_HELPER_PORT) || 41932;   // env overrides exist for tests only
const HOST = "127.0.0.1";
const VERSION = 5;                     // 3 = studio relay removed, /archive/chats added · 4 = project storage · 5 = vault export
const DIR = __dirname;
const STATE = require("./null_state.js");   // the same engine NULL.html runs: files are validated before they're written
const DATA_DIR = process.env.NULL_DATA_DIR ? path.resolve(process.env.NULL_DATA_DIR) : path.join(DIR, "data", "projects");
const PROJECT_ID = /^p_[a-z0-9_]{3,40}$/;
const TOKEN_TXT = path.join(DIR, "bridge_token.txt");
const TOKEN_JS = path.join(DIR, "bridge_token.js");
const LOG_FILE = path.join(DIR, "null_helper.log");
const ARCHIVE_DIR = path.join(DIR, "archive_roblox");
const MAX_BODY = 16 * 1024 * 1024;     // a full chat archive can be several mb
// { vaultPath }. tests point this at a temp file so they never touch your real vault setting
const CONFIG_FILE = process.env.NULL_CONFIG_FILE ? path.resolve(process.env.NULL_CONFIG_FILE) : path.join(DIR, "bridge_config.json");
const MAX_NOTE_BYTES = 200 * 1024;

/* ---------- config (vault path persists) ---------- */
let config = {};
try { config = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8")) || {}; } catch (e) { config = {}; }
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

/* ---------- one-time chat archive (phase 1): old roblox-era chats leave the app, nothing is lost ---------- */
function archiveChats(b) {
  if (!b || !Array.isArray(b.sessions)) throw new Error("missing sessions");
  fs.mkdirSync(ARCHIVE_DIR, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const name = "chats-" + stamp + ".json";
  const full = path.join(ARCHIVE_DIR, name);
  const body = JSON.stringify({ app: "NULL", kind: "roblox-era chat archive", archived: new Date().toISOString(),
    sessions: b.sessions, memories: Array.isArray(b.memories) ? b.memories : [] }, null, 2);
  // write to a temp file, read it back, then rename: the app only clears its copy after a verified write
  const tmp = full + ".tmp";
  fs.writeFileSync(tmp, body);
  const check = JSON.parse(fs.readFileSync(tmp, "utf8"));
  if (!Array.isArray(check.sessions) || check.sessions.length !== b.sessions.length) throw new Error("archive verify failed");
  fs.renameSync(tmp, full);
  log("archived " + b.sessions.length + " chats -> " + full);
  return { file: "archive_roblox/" + name, count: b.sessions.length, bytes: Buffer.byteLength(body) };
}

/* ---------- project storage: data/projects/<id>/{project_state.json, versions.json, patch_log.json} ----------
   project_state.json is the authoritative document (written last, so it's the commit point).
   a save never overwrites a newer version: two NULL windows can't silently clobber each other. */
function projectDir(id) {
  if (typeof id !== "string" || !PROJECT_ID.test(id)) throw new Error("bad project id");
  return path.join(DATA_DIR, id);
}
function readJson(file, fallback) { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch (e) { return fallback; } }
function writeAtomic(file, text) { const tmp = file + ".tmp"; fs.writeFileSync(tmp, text); fs.renameSync(tmp, file); }
function loadProject(id) {
  const d = projectDir(id);
  const state = readJson(path.join(d, "project_state.json"), null);
  if (!state) return null;
  return { format: "null-project", schema: state.schema, state, versions: readJson(path.join(d, "versions.json"), []), patchLog: readJson(path.join(d, "patch_log.json"), []) };
}
function listProjects() {
  if (!fs.existsSync(DATA_DIR)) return [];
  return fs.readdirSync(DATA_DIR, { withFileTypes: true })
    .filter(e => e.isDirectory() && PROJECT_ID.test(e.name))
    .map(e => {
      const s = readJson(path.join(DATA_DIR, e.name, "project_state.json"), null);
      return s && s.id === e.name && s.meta ? { id: s.id, name: s.meta.name, version: s.version, stage: s.meta.stage, updatedAt: s.updatedAt } : null;
    })
    .filter(Boolean)
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}
function saveProject(p) {
  if (!p || p.format !== "null-project" || !p.state) throw new Error("not a NULL project");
  const problems = STATE.validateState(p.state);
  if (problems.length) throw new Error("invalid project state: " + problems.slice(0, 3).join("; "));
  if (!Array.isArray(p.versions) || !Array.isArray(p.patchLog)) throw new Error("versions and patchLog must be lists");
  const d = projectDir(p.state.id);
  const onDisk = loadProject(p.state.id);
  if (onDisk) {
    const same = STATE.serializeState(onDisk.state) === STATE.serializeState(p.state);
    // older, or the same version with different content, or a shorter log = another window got there first
    if (onDisk.state.version > p.state.version || (onDisk.state.version === p.state.version && !same) || onDisk.patchLog.length > p.patchLog.length) {
      const e = new Error("the project on disk is newer (v" + onDisk.state.version + ")"); e.status = 409; e.version = onDisk.state.version; throw e;
    }
  }
  fs.mkdirSync(d, { recursive: true });
  writeAtomic(path.join(d, "versions.json"), JSON.stringify(p.versions));
  writeAtomic(path.join(d, "patch_log.json"), JSON.stringify(p.patchLog, null, 1));
  writeAtomic(path.join(d, "project_state.json"), STATE.serializeState(p.state));
  return { version: p.state.version, file: "data/projects/" + p.state.id + "/project_state.json" };
}

/* ---------- vault export (phase 5): the three generated files, in overwrite mode ----------
   the helper builds the files itself from the project on disk, so the page can't make it write anything else.
   they go only into <vault>/NULL/<project name>/, and a file there is only replaced if NULL generated it
   for this same project (the "Generated by NULL" line and its project_id). your own notes are never overwritten. */
function exportToVault(b) {
  const proj = loadProject(b && b.id);
  if (!proj) throw new Error("no such project on disk");
  if (Number.isInteger(b.version) && b.version !== proj.state.version) {
    const e = new Error("the project on disk is v" + proj.state.version + ", not v" + b.version); e.status = 409; e.version = proj.state.version; throw e;
  }
  const files = STATE.exportMarkdown(proj.state);
  const folder = "NULL/" + (safeName(proj.state.meta.name, 80) || proj.state.id);
  const plan = Object.keys(files).map(name => {
    const rel = folder + "/" + name;
    const full = vaultResolve(rel, false);
    let old = null;
    if (fs.existsSync(full)) {
      old = fs.readFileSync(full, "utf8");
      const ours = old.includes(STATE.GENERATED) && old.includes("project_id: " + JSON.stringify(proj.state.id));
      if (!ours) { const e = new Error(rel + " already exists and wasn't generated by NULL for this project. move or rename it, then export again"); e.status = 409; throw e; }
    }
    return { rel, full, text: files[name], changed: old !== files[name] };
  });
  // every check passed before anything is written
  fs.mkdirSync(path.dirname(plan[0].full), { recursive: true });
  for (const f of plan) if (f.changed) writeAtomic(f.full, f.text);
  noteCache.at = 0;
  log("vault export " + proj.state.id + " v" + proj.state.version + " -> " + folder + " (" + plan.filter(f => f.changed).length + " changed)");
  return { folder, version: proj.state.version, files: plan.map(f => ({ file: f.rel, changed: f.changed })) };
}

/* ---------- log (hidden process, so keep a small log file) ---------- */
function log(msg) {
  const line = new Date().toISOString() + "  " + msg + "\n";
  try {
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 512 * 1024) fs.writeFileSync(LOG_FILE, "");
    fs.appendFileSync(LOG_FILE, line);
  } catch (e) { /* logging must never crash the helper */ }
}

/* ---------- token ---------- */
function loadToken() {
  let t = "";
  try { t = fs.readFileSync(TOKEN_TXT, "utf8").trim(); } catch (e) {}
  if (!/^[a-f0-9]{32,}$/.test(t)) {
    t = crypto.randomBytes(24).toString("hex");
    fs.writeFileSync(TOKEN_TXT, t);
    log("generated a new token");
  }
  const js = "// written by null_helper.js - lets NULL.html talk to the local helper\nwindow.NULL_BRIDGE_TOKEN = \"" + t + "\";\n";
  let cur = null;
  try { cur = fs.readFileSync(TOKEN_JS, "utf8"); } catch (e) {}
  if (cur !== js) fs.writeFileSync(TOKEN_JS, js);
  return t;
}
const TOKEN = loadToken();
const TOKEN_BUF = Buffer.from(TOKEN);
// header only: a token in the url ends up in logs and history
function tokenOk(req) {
  const got = Buffer.from(String(req.headers["x-null-token"] || ""));
  return got.length === TOKEN_BUF.length && crypto.timingSafeEqual(got, TOKEN_BUF);
}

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

  if (req.method === "GET" && p === "/status") return send(res, 200, { ok: true, app: "null-helper", version: VERSION });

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

  /* ---------- projects ---------- */
  if (req.method === "GET" && p === "/projects") return send(res, 200, { ok: true, projects: listProjects() });
  if (req.method === "GET" && p === "/project") {
    try {
      const proj = loadProject(url.searchParams.get("id") || "");
      return proj ? send(res, 200, { ok: true, project: proj }) : send(res, 404, { ok: false, error: "no such project" });
    } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }
  if (req.method === "POST" && p === "/project") {
    try {
      const b = await readBody(req);
      return send(res, 200, Object.assign({ ok: true }, saveProject(b.project)));
    } catch (e) {
      if (e.status === 409) return send(res, 409, { ok: false, error: e.message, version: e.version });
      log("project save failed: " + e.message);
      return send(res, 400, { ok: false, error: e.message });
    }
  }

  if (req.method === "POST" && p === "/project/vault-export") {
    try { return send(res, 200, Object.assign({ ok: true }, exportToVault(await readBody(req)))); }
    catch (e) {
      if (e.status === 409) return send(res, 409, { ok: false, error: e.message, version: e.version });
      return send(res, 400, { ok: false, error: e.message });
    }
  }

  /* ---------- chat archive ---------- */
  if (req.method === "POST" && p === "/archive/chats") {
    try { return send(res, 200, Object.assign({ ok: true }, archiveChats(await readBody(req)))); }
    catch (e) { log("archive failed: " + e.message); return send(res, 400, { ok: false, error: e.message }); }
  }

  return send(res, 404, { ok: false, error: "not found" });
}

const server = http.createServer(async (req, res) => {
  cors(res);
  if (req.method === "OPTIONS") { res.writeHead(204); return res.end(); }
  const url = new URL(req.url, "http://" + HOST);
  if (!tokenOk(req)) return send(res, 401, { ok: false, error: "bad or missing token" });
  try { await route(req, res, url); }
  catch (e) { send(res, 400, { ok: false, error: e.message }); }
});

server.on("error", e => {
  if (e.code === "EADDRINUSE") { log("port " + PORT + " already in use, another helper is running; exiting"); process.exit(0); }
  log("server error: " + e.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => log("helper v" + VERSION + " listening on http://" + HOST + ":" + PORT));
