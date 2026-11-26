// ================================================================
//  NULL local helper - serves NULL itself and does everything a browser
//  page can't (or shouldn't) do on its own. zero dependencies.
//
//    browser  --GET /-->                 helper  -->  NULL.html (+ the token, written into the page)
//    NULL     --/ai/<provider>/*-->      helper  -->  groq / gemini / cerebras / custom, key added from .env
//    NULL     --/chats, /profile-->      helper  -->  E:\NULL\data\chats\, data\profile.json
//    NULL     --/projects, /project-->   helper  -->  E:\NULL\data\projects\<id>\ (project_state.json + history)
//    NULL     --/vault/*-->              helper  -->  obsidian vault (.md only)
//
//  security (phase 6):
//  - listens on 127.0.0.1 only and answers only to the hosts 127.0.0.1:<port> / localhost:<port>
//    (a website that points its own domain at 127.0.0.1 gets nothing: dns rebinding)
//  - CORS is closed: only NULL's own page can read answers. the one exception is the old file:// page,
//    which may call /status and, until it has moved its data over once, the migration and project routes.
//  - every api request carries the token in the X-Null-Token header. NULL gets it inside the page it is
//    served, so no other page can load it. API keys live in .env and never go back to the page.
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
const VERSION = 8;                     // 4 = project storage · 5 = vault export · 6 = serves NULL, keys in .env, ai proxy, chats on disk · 7 = delete project, sharp icons · 8 = desktop app (clean shutdown, settings on disk)
const DIR = __dirname;
const STATE = require("./null_state.js");   // the same engine NULL.html runs: files are validated before they're written
const CORE = require("./null_core.js");     // provider addresses (gemini, cerebras)
const envPath = (name, fallback) => process.env[name] ? path.resolve(process.env[name]) : fallback;
const DATA_ROOT = envPath("NULL_DATA_ROOT", process.env.NULL_DATA_DIR ? path.dirname(path.resolve(process.env.NULL_DATA_DIR)) : path.join(DIR, "data"));
const DATA_DIR = envPath("NULL_DATA_DIR", path.join(DATA_ROOT, "projects"));
const CHATS_DIR = path.join(DATA_ROOT, "chats");
const PROFILE_FILE = path.join(DATA_ROOT, "profile.json");
const MIGRATED_FILE = path.join(DATA_ROOT, "migrated.json");      // written once the old file:// page has moved its data over
const PREFS_FILE = path.join(DATA_ROOT, "migration_prefs.json");  // settings from the old page, picked up once by the new one
const SETTINGS_FILE = path.join(DATA_ROOT, "settings.json");      // the page's settings, kept on disk so they never depend on one browser's storage
const ENV_FILE = envPath("NULL_ENV_FILE", path.join(DIR, ".env"));
const TOKEN_DIR = envPath("NULL_TOKEN_DIR", DIR);
const CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PROJECT_ID = /^p_[a-z0-9_]{3,40}$/;
const TOKEN_TXT = path.join(TOKEN_DIR, "bridge_token.txt");
const TOKEN_JS = path.join(TOKEN_DIR, "bridge_token.js");     // only for the old file:// page, deleted after migration
const LOG_FILE = envPath("NULL_LOG_FILE", path.join(DIR, "null_helper.log"));   // the installed app logs to %APPDATA%\NULL
const ARCHIVE_DIR = envPath("NULL_ARCHIVE_DIR", path.join(DIR, "archive_roblox"));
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

/* ---------- delete a project: nothing is erased. the project folder and its thread files move to
   data/deleted/<id>-<time>/, so a mistake can be undone by moving them back. */
function deleteProject(b) {
  const id = b && b.id;
  const src = projectDir(id);   // checks the id
  if (!fs.existsSync(src)) { const e = new Error("no such project on disk"); e.status = 404; e.gone = true; throw e; }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const dest = path.join(DATA_ROOT, "deleted", id + "-" + stamp);
  fs.mkdirSync(dest, { recursive: true });
  fs.renameSync(src, path.join(dest, "project"));
  let threads = 0;
  if (fs.existsSync(CHATS_DIR)) {
    for (const name of fs.readdirSync(CHATS_DIR)) {
      if (!name.endsWith(".json")) continue;
      const c = readJson(path.join(CHATS_DIR, name), null);
      if (!c || c.projectId !== id) continue;
      fs.mkdirSync(path.join(dest, "chats"), { recursive: true });
      fs.renameSync(path.join(CHATS_DIR, name), path.join(dest, "chats", name));
      threads++;
    }
  }
  log("deleted project " + id + " -> " + dest + " (" + threads + " threads)");
  return { moved: "data/deleted/" + path.basename(dest), threads };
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

/* ---------- api keys in .env (phase 6): written by the helper, never sent back to the page ---------- */
const KEY_VARS = { groq: "GROQ_API_KEY", gemini: "GEMINI_API_KEY", cerebras: "CEREBRAS_API_KEY", customKey: "CUSTOM_API_KEY", customUrl: "CUSTOM_BASE_URL", customModel: "CUSTOM_MODEL" };
const SECRET_FIELDS = ["groq", "gemini", "cerebras", "customKey"];
function readEnv() {
  const out = {};
  let text = "";
  try { text = fs.readFileSync(ENV_FILE, "utf8"); } catch (e) { return out; }
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}
// change some variables, keep every other line of the file as it was
function writeEnv(changes) {
  let lines = [];
  try { lines = fs.readFileSync(ENV_FILE, "utf8").split(/\r?\n/); } catch (e) { lines = ["# NULL api keys. written by null_helper.js; never commit this file."]; }
  const done = new Set();
  lines = lines.map(line => {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (!m || !(m[1] in changes)) return line;
    done.add(m[1]);
    return changes[m[1]] ? m[1] + "=" + changes[m[1]] : null;
  }).filter(l => l !== null);
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  for (const [k, v] of Object.entries(changes)) if (!done.has(k) && v) lines.push(k + "=" + v);
  writeAtomic(ENV_FILE, lines.join("\n") + "\n");
}
function cleanKeyInput(field, v) {
  v = String(v == null ? "" : v).trim();
  if (!v) return "";
  if (field === "customUrl") {
    const base = v.replace(/\/+$/, "").replace(/\/chat\/completions$/, "");
    if (!/^https:\/\/[^\s"'<>]+$/i.test(base)) throw new Error("the custom endpoint must be an https url");
    return base;
  }
  if (field === "customModel") { if (!/^[\x21-\x7e]{1,120}$/.test(v)) throw new Error("bad model name"); return v; }
  if (!/^[\x21-\x7e]{8,400}$/.test(v)) throw new Error("that doesn't look like an api key");
  return v;
}
// set some fields; "" clears one. onlyMissing: the migration never replaces a key you already have here
function setKeys(b, onlyMissing) {
  const env = readEnv();
  const changes = {};
  for (const [field, name] of Object.entries(KEY_VARS)) {
    if (!b || !(field in b)) continue;
    let v;
    try { v = cleanKeyInput(field, b[field]); }
    catch (e) { if (onlyMissing) continue; throw e; }   // the migration skips an odd old value instead of failing
    if (onlyMissing && (env[name] || !v)) continue;
    changes[name] = v;
  }
  if (Object.keys(changes).length) writeEnv(changes);
  return Object.keys(changes).length;
}
// what the page may know: whether a key is set and its last 4 characters. the custom url and model aren't secret
function keyStatus() {
  const env = readEnv();
  const out = {};
  for (const f of SECRET_FIELDS) { const v = env[KEY_VARS[f]] || ""; out[f] = { set: !!v, last4: v ? v.slice(-4) : "" }; }
  out.customUrl = env.CUSTOM_BASE_URL || "";
  out.customModel = env.CUSTOM_MODEL || "";
  out.envFile = ENV_FILE;   // where the keys are kept, so the page names the right place (E:\NULL\.env, or %APPDATA%\NULL\.env installed)
  return out;
}

/* ---------- ai proxy (phase 6): the page asks, the helper adds the key ----------
   only two paths per provider, and the addresses are fixed here (the custom one comes from .env),
   so the page can't use the helper to reach anything else. */
function upstream(provider) {
  const env = readEnv();
  const test = name => process.env[name] || "";   // tests point these at a fake server
  if (provider === "groq") return { base: test("NULL_UPSTREAM_GROQ") || "https://api.groq.com/openai/v1", key: env.GROQ_API_KEY, need: "groq" };
  if (provider === "gemini") return { base: test("NULL_UPSTREAM_GEMINI") || CORE.BACKUP_PROVIDERS.gemini.base, key: env.GEMINI_API_KEY, need: "gemini" };
  if (provider === "cerebras") return { base: test("NULL_UPSTREAM_CEREBRAS") || CORE.BACKUP_PROVIDERS.cerebras.base, key: env.CEREBRAS_API_KEY, need: "cerebras" };
  if (provider === "custom") return { base: env.CUSTOM_BASE_URL && /^https:\/\//i.test(env.CUSTOM_BASE_URL) ? env.CUSTOM_BASE_URL : "", key: env.CUSTOM_API_KEY, need: "custom endpoint" };
  return null;
}
const PASS_HEADERS = /^(content-type|retry-after|x-ratelimit-[a-z-]+|x-request-id|x-groq-[a-z-]+)$/i;
async function proxyAi(req, res, provider, rest) {
  const up = upstream(provider);
  if (!up) return send(res, 404, { ok: false, error: "unknown provider" });
  const isChat = rest === "chat/completions" && req.method === "POST";
  const isModels = rest === "models" && req.method === "GET";
  if (!isChat && !isModels) return send(res, 404, { ok: false, error: "not found" });
  if (!up.base) return send(res, 412, { ok: false, error: "no custom endpoint set (https url)" });
  if (!up.key) return send(res, 412, { ok: false, error: "no " + up.need + " key yet: add it in settings" });
  let body;
  if (isChat) {
    const raw = await readRaw(req);
    try { JSON.parse(raw); } catch (e) { return send(res, 400, { ok: false, error: "invalid json" }); }
    body = raw;
  }
  const ctl = new AbortController();
  res.on("close", () => { if (!res.writableFinished) ctl.abort(); });   // you pressed stop: stop the provider too
  let r;
  try {
    r = await fetch(up.base + "/" + rest, { method: req.method, body, signal: ctl.signal,
      headers: Object.assign({ "Authorization": "Bearer " + up.key }, isChat ? { "Content-Type": "application/json" } : {}) });
  } catch (e) {
    if (ctl.signal.aborted) return;
    return send(res, 502, { ok: false, error: provider + " unreachable" });
  }
  const headers = { "Cache-Control": "no-store" };
  r.headers.forEach((v, k) => { if (PASS_HEADERS.test(k)) headers[k] = v; });
  res.writeHead(r.status, headers);
  if (!r.body) return res.end();
  try { for await (const chunk of r.body) { if (!res.write(chunk)) await new Promise(ok => res.once("drain", ok)); } }
  catch (e) { /* stopped or dropped */ }
  res.end();
}

/* ---------- chats and the "about me" profile on disk (phase 6) ---------- */
const MAX_CHAT_BYTES = 8 * 1024 * 1024;
function listChats() {
  if (!fs.existsSync(CHATS_DIR)) return [];
  const out = [];
  for (const name of fs.readdirSync(CHATS_DIR)) {
    if (!name.endsWith(".json")) continue;
    const s = readJson(path.join(CHATS_DIR, name), null);
    if (s && typeof s === "object" && Array.isArray(s.messages) && CHAT_ID.test(String(s.id))) out.push(s);
  }
  const t = s => Number(s.updated || s.created || 0);
  return out.sort((a, b) => t(b) - t(a) || (a.id < b.id ? -1 : 1));
}
function checkChat(c) {
  if (!c || typeof c !== "object" || !CHAT_ID.test(String(c.id)) || !Array.isArray(c.messages)) throw new Error("bad chat");
  const text = JSON.stringify(c);
  if (Buffer.byteLength(text) > MAX_CHAT_BYTES) throw new Error("chat " + c.id + " is too large");
  return text;
}
function saveChats(b, onlyNew) {
  const put = Array.isArray(b && b.put) ? b.put : [];
  const remove = Array.isArray(b && b.remove) ? b.remove : [];
  const texts = put.map(checkChat);   // everything is checked before anything is written
  for (const id of remove) if (!CHAT_ID.test(String(id))) throw new Error("bad chat id");
  fs.mkdirSync(CHATS_DIR, { recursive: true });
  let written = 0;
  put.forEach((c, k) => {
    const file = path.join(CHATS_DIR, c.id + ".json");
    if (onlyNew && fs.existsSync(file)) return;
    writeAtomic(file, texts[k]); written++;
  });
  for (const id of remove) fs.rmSync(path.join(CHATS_DIR, id + ".json"), { force: true });
  return { written, removed: remove.length };
}
function cleanMemories(list) {
  if (!Array.isArray(list)) throw new Error("memories must be a list");
  return list.slice(-100).filter(m => m && typeof m.text === "string" && m.text.trim()).map(m => ({
    id: String(m.id || crypto.randomBytes(4).toString("hex")).slice(0, 40), text: m.text.trim().slice(0, 200),
    source: m.source === "auto" ? "auto" : "manual", created: Number(m.created) || Date.now() }));
}
function readProfile() { const p = readJson(PROFILE_FILE, null); return { memories: p && Array.isArray(p.memories) ? cleanMemories(p.memories) : [] }; }
function saveProfile(b) {
  const memories = cleanMemories(b && b.memories);
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  writeAtomic(PROFILE_FILE, JSON.stringify({ memories }, null, 1));
  return { count: memories.length };
}

/* ---------- one-time migration from the old file:// page (phase 6) ----------
   the old page sends its keys, chats, memories and settings once. keys you already have in .env win,
   chats that already exist on disk are kept. afterwards bridge_token.js is deleted and the route closes. */
const migrated = () => fs.existsSync(MIGRATED_FILE);
function migrate(b) {
  if (migrated()) { const e = new Error("already moved over"); e.status = 409; throw e; }
  if (!b || typeof b !== "object") throw new Error("missing data");
  const sessions = Array.isArray(b.sessions) ? b.sessions.filter(c => c && CHAT_ID.test(String(c.id))) : [];
  sessions.forEach(checkChat);
  const keys = setKeys(b.keys || {}, true);
  const chats = saveChats({ put: sessions }, true).written;
  let memories = 0;
  if (Array.isArray(b.memories) && b.memories.length) {
    const have = readProfile().memories;
    const known = new Set(have.map(m => m.text.toLowerCase()));
    const merged = have.concat(cleanMemories(b.memories).filter(m => !known.has(m.text.toLowerCase())));
    memories = saveProfile({ memories: merged }).count;
  }
  if (b.prefs && typeof b.prefs === "object") writeAtomic(PREFS_FILE, JSON.stringify(b.prefs));
  // verify before declaring it done: every chat we wrote reads back
  for (const c of sessions) if (!readJson(path.join(CHATS_DIR, c.id + ".json"), null)) throw new Error("chat " + c.id + " didn't save");
  writeAtomic(MIGRATED_FILE, JSON.stringify({ at: new Date().toISOString(), keys, chats, memories }, null, 1));
  try { fs.rmSync(TOKEN_JS, { force: true }); } catch (e) {}
  log("migrated from the file:// page: " + keys + " keys, " + chats + " chats, " + memories + " memories");
  return { keys, chats, memories };
}

/* ---------- serving NULL itself (phase 6) ---------- */
const STATIC = { "/null_core.js": "text/javascript", "/null_state.js": "text/javascript", "/null_store.js": "text/javascript",
  "/logo.png": "image/png", "/null_v2.ico": "image/x-icon", "/favicon.ico": "image/x-icon", "/null.webmanifest": "application/manifest+json",
  "/icons/null-32.png": "image/png", "/icons/null-192.png": "image/png", "/icons/null-256.png": "image/png", "/icons/null-512.png": "image/png" };
const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Frame-Options": "DENY", "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer", "Cross-Origin-Opener-Policy": "same-origin",
  // the page talks to its own origin only: every ai call goes through the proxy above
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'"
};
function servePage(res) {
  let html;
  try { html = fs.readFileSync(path.join(DIR, "NULL.html"), "utf8"); } catch (e) { return send(res, 500, { ok: false, error: "NULL.html missing" }); }
  const inject = "<script>window.NULL_SERVED = true; window.NULL_BRIDGE_TOKEN = " + JSON.stringify(TOKEN) + ";</script>\n<link rel=\"manifest\" href=\"null.webmanifest\">";
  html = html.replace('<script src="bridge_token.js"></script>', () => inject);
  res.writeHead(200, PAGE_HEADERS);
  res.end(html);
}
function serveStatic(res, p) {
  const file = path.join(DIR, p === "/favicon.ico" ? "null_v2.ico" : p.slice(1));
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, { ok: false, error: "not found" });
    res.writeHead(200, { "Content-Type": STATIC[p], "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(data);
  });
}

/* ---------- the page's settings on disk (desktop app): model, think mode, custom instructions, ui. no keys in here.
   the core persona is never in here: it lives in null_core.js and the page always puts it first ---------- */
const SETTINGS_KEYS = ["settings", "ui", "canvas"];
function readSettings() { const v = readJson(SETTINGS_FILE, null); return v && typeof v === "object" ? v : null; }
function saveSettings(b) {
  const out = {};
  for (const k of SETTINGS_KEYS) if (b && b[k] && typeof b[k] === "object" && !Array.isArray(b[k])) out[k] = b[k];
  const text = JSON.stringify(out, null, 1);
  if (Buffer.byteLength(text) > 512 * 1024) throw new Error("settings too large");
  if (/gsk_|AIza|csk-|sk-or-/.test(text)) throw new Error("settings must not contain api keys");
  fs.mkdirSync(DATA_ROOT, { recursive: true });
  writeAtomic(SETTINGS_FILE, text);
  return { saved: Object.keys(out) };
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
  // the old file:// page reads the token from bridge_token.js. once it has migrated, nothing should
  if (fs.existsSync(MIGRATED_FILE)) { try { fs.rmSync(TOKEN_JS, { force: true }); } catch (e) {} return t; }
  const js = "// written by null_helper.js - lets the old file:// NULL.html move its data to the helper once\nwindow.NULL_BRIDGE_TOKEN = \"" + t + "\";\n";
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
  res.setHeader("Access-Control-Allow-Origin", "null");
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

function readRaw(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", c => { size += c.length; if (size > MAX_BODY) { reject(new Error("body too large")); req.destroy(); return; } chunks.push(c); });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

/* ---------- routes ---------- */
async function route(req, res, url) {
  const p = url.pathname;

  if (req.method === "GET" && p === "/status") return send(res, 200, { ok: true, app: "null-helper", version: VERSION, migrated: migrated() });

  /* ---------- ai proxy, keys ---------- */
  const ai = /^\/ai\/(groq|gemini|cerebras|custom)\/(chat\/completions|models)$/.exec(p);
  if (ai) return proxyAi(req, res, ai[1], ai[2]);
  if (req.method === "GET" && p === "/keys") return send(res, 200, Object.assign({ ok: true }, keyStatus()));
  if (req.method === "POST" && p === "/keys") {
    try { setKeys(await readBody(req), false); return send(res, 200, Object.assign({ ok: true }, keyStatus())); }
    catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }

  /* ---------- chats, profile, migration ---------- */
  if (req.method === "GET" && p === "/chats") return send(res, 200, { ok: true, sessions: listChats() });
  if (req.method === "POST" && p === "/chats") {
    try { return send(res, 200, Object.assign({ ok: true }, saveChats(await readBody(req), false))); }
    catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }
  if (req.method === "GET" && p === "/profile") return send(res, 200, Object.assign({ ok: true }, readProfile()));
  if (req.method === "GET" && p === "/settings") return send(res, 200, { ok: true, settings: readSettings() });
  if (req.method === "POST" && p === "/settings") {
    try { return send(res, 200, Object.assign({ ok: true }, saveSettings(await readBody(req)))); }
    catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }
  // the desktop app (or anything holding the token) asks this helper to finish its requests and exit
  if (req.method === "POST" && p === "/shutdown") { send(res, 200, { ok: true }); return setTimeout(shutdown, 50); }
  if (req.method === "POST" && p === "/profile") {
    try { return send(res, 200, Object.assign({ ok: true }, saveProfile(await readBody(req)))); }
    catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  }
  if (req.method === "POST" && p === "/migrate") {
    try { return send(res, 200, Object.assign({ ok: true }, migrate(await readBody(req)))); }
    catch (e) { return send(res, e.status || 400, { ok: false, error: e.message }); }
  }
  // the old page's settings, picked up once by the served page
  if (req.method === "GET" && p === "/migrate/prefs") return send(res, 200, { ok: true, prefs: readJson(PREFS_FILE, null) });
  if (req.method === "POST" && p === "/migrate/prefs/done") { fs.rmSync(PREFS_FILE, { force: true }); return send(res, 200, { ok: true }); }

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

  if (req.method === "POST" && p === "/project/delete") {
    try { return send(res, 200, Object.assign({ ok: true }, deleteProject(await readBody(req)))); }
    catch (e) { return send(res, e.status || 400, { ok: false, error: e.message, gone: !!e.gone }); }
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

// the old file:// page (Origin: null) may still reach these. everything else answers NULL's own page only
const LEGACY_ALWAYS = new Set(["/status"]);
const LEGACY_UNTIL_MIGRATED = new Set(["/migrate", "/projects", "/project", "/archive/chats"]);
const legacyAllowed = p => LEGACY_ALWAYS.has(p) || (LEGACY_UNTIL_MIGRATED.has(p) && !migrated());
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://" + HOST);
  const p = url.pathname;
  // dns rebinding: a site that points its own name at 127.0.0.1 still sends its own name as the host
  const host = String(req.headers.host || "").toLowerCase();
  if (host !== HOST + ":" + PORT && host !== "localhost:" + PORT) return send(res, 421, { ok: false, error: "wrong host" });
  const origin = req.headers.origin;
  const self = origin === "http://" + HOST + ":" + PORT || origin === "http://localhost:" + PORT;
  if (origin !== undefined && !self) {
    if (origin !== "null" || !legacyAllowed(p)) return send(res, 403, { ok: false, error: "not allowed from " + origin });
    cors(res);   // the old file:// page, on the routes above only
  }
  if (req.method === "OPTIONS") { res.writeHead(origin === "null" ? 204 : 403); return res.end(); }
  if (req.method === "GET" && (p === "/" || p === "/NULL.html")) return servePage(res);
  if (req.method === "GET" && STATIC[p]) return serveStatic(res, p);
  // public: the launcher checks it before it opens a window. it says nothing but the version and whether the move is done
  if (req.method === "GET" && p === "/status") return send(res, 200, { ok: true, app: "null-helper", version: VERSION, migrated: migrated() });
  if (!tokenOk(req)) return send(res, 401, { ok: false, error: "bad or missing token" });
  try { await route(req, res, url); }
  catch (e) { if (!res.headersSent) send(res, 400, { ok: false, error: e.message }); }
});

server.on("error", e => {
  if (e.code === "EADDRINUSE") { log("port " + PORT + " already in use, another helper is running; exiting"); process.exit(0); }
  log("server error: " + e.message);
  process.exit(1);
});

// clean exit: stop taking new requests, let the ones in flight finish (saves are atomic anyway), then go
let stopping = false;
function shutdown(why) {
  if (stopping) return;
  stopping = true;
  log("helper v" + VERSION + " shutting down" + (why ? " (" + why + ")" : ""));
  server.close(() => process.exit(0));
  if (server.closeIdleConnections) server.closeIdleConnections();
  setTimeout(() => process.exit(0), 3000).unref();
}
// started by the desktop app: it says when to stop, and if the app itself dies the channel drops and the helper goes too
if (process.send) {
  process.on("message", m => { if (m === "shutdown") shutdown("the desktop app is closing"); });
  process.on("disconnect", () => shutdown("the desktop app went away"));
}
server.listen(PORT, HOST, () => {
  log("helper v" + VERSION + " listening on http://" + HOST + ":" + PORT);
  if (process.send) process.send({ ready: true, port: PORT, version: VERSION });
});
