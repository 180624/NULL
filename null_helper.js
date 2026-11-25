// ================================================================
//  NULL local helper - tiny local server that gives NULL.html access
//  to things a browser page can't reach on its own. zero dependencies.
//
//    NULL.html  --/vault/*-->           helper  -->  obsidian vault (.md only)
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

const PORT = 41932;
const HOST = "127.0.0.1";
const VERSION = 3;                     // 3 = studio relay removed, /archive/chats added
const DIR = __dirname;
const TOKEN_TXT = path.join(DIR, "bridge_token.txt");
const TOKEN_JS = path.join(DIR, "bridge_token.js");
const LOG_FILE = path.join(DIR, "null_helper.log");
const ARCHIVE_DIR = path.join(DIR, "archive_roblox");
const MAX_BODY = 16 * 1024 * 1024;     // a full chat archive can be several mb
const CONFIG_FILE = path.join(DIR, "bridge_config.json");   // { vaultPath }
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
