// ================================================================
//  NULL web edition: data (step W4). one interface, two stores:
//  - memoryDb: in memory, for the dev server and tests. it keeps the same owner rule the database does
//  - supabaseDb: postgrest over http WITH THE USER'S OWN TOKEN, so row-level security (schema.sql)
//    applies to every query, even if this server code had a bug
//  - supabaseComputeStore: the compute bar's store (compute.sql), with the service key: server only
// ================================================================
"use strict";
const STATE = require("../../null_state.js");

const PROJECT_ID = /^p_[a-z0-9_]{3,40}$/, CHAT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_CHAT_BYTES = 8 * 1024 * 1024;

// the shared checks every store relies on (the database repeats the important ones)
function checkProject(p) {
  if (!p || p.format !== "null-project" || !p.state) return "not a NULL project";
  if (!PROJECT_ID.test(String(p.state.id))) return "bad project id";
  const problems = STATE.validateState(p.state);
  if (problems.length) return "invalid project state: " + problems.slice(0, 3).join("; ");
  if (!Array.isArray(p.versions) || !Array.isArray(p.patchLog)) return "versions and patchLog must be lists";
  return "";
}
function checkChat(c) {
  if (!c || typeof c !== "object" || !CHAT_ID.test(String(c.id)) || !Array.isArray(c.messages)) return "bad chat";
  if (new TextEncoder().encode(JSON.stringify(c)).length > MAX_CHAT_BYTES) return "chat " + c.id + " is too large";
  return "";
}
function cleanMemories(list) {
  if (!Array.isArray(list)) return null;
  return list.slice(-100).filter(m => m && typeof m.text === "string" && m.text.trim()).map(m => ({
    id: String(m.id || "").slice(0, 40), text: m.text.trim().slice(0, 200), source: m.source === "auto" ? "auto" : "manual", created: Number(m.created) || 0 }));
}
const summary = p => ({ id: p.state.id, name: p.state.meta.name, version: p.state.version, stage: p.state.meta.stage, updatedAt: p.state.updatedAt });
// the 409 rule, the same as null_helper.js and save_project() in schema.sql
const newerOnDisk = (old, p) => old.state.version > p.state.version ||
  (old.state.version === p.state.version && STATE.serializeState(old.state) !== STATE.serializeState(p.state)) || old.patchLog.length > p.patchLog.length;

/* ---------- in memory ---------- */
function memoryDb() {
  const projects = new Map(), chats = new Map(), profiles = new Map();
  const mine = (map, user) => { if (!map.has(user.id)) map.set(user.id, new Map()); return map.get(user.id); };
  return {
    async createProfile(user) { if (!profiles.has(user.id)) profiles.set(user.id, { customInstructions: "", memories: [], plan: "core", planUntil: null, ageConfirmedAt: new Date().toISOString() }); },
    async getProfile(user) { await this.createProfile(user); return Object.assign({}, profiles.get(user.id)); },
    async saveProfile(user, b) {
      const p = await this.getProfile(user);
      if (typeof b.customInstructions === "string") p.customInstructions = b.customInstructions.slice(0, 2000);
      const mem = cleanMemories(b.memories);
      if (mem) p.memories = mem;
      profiles.set(user.id, p);
      return { ok: true };
    },
    async setPlan(user, plan, until) { const p = await this.getProfile(user); p.plan = plan; p.planUntil = until || null; profiles.set(user.id, p); },   // billing / tests only
    async listProjects(user) { return [...mine(projects, user).values()].map(summary).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1)); },
    async getProject(user, id) { const p = mine(projects, user).get(id); return p ? JSON.parse(JSON.stringify(p)) : null; },
    async saveProject(user, p) {
      const old = mine(projects, user).get(p.state.id);
      if (old && newerOnDisk(old, p)) return { ok: false, conflict: true, version: old.state.version };
      mine(projects, user).set(p.state.id, JSON.parse(JSON.stringify(p)));
      return { ok: true, version: p.state.version };
    },
    async deleteProject(user, id) {
      if (!mine(projects, user).delete(id)) return { ok: false, gone: true };
      let threads = 0;
      for (const [cid, c] of mine(chats, user)) if (c.projectId === id) { mine(chats, user).delete(cid); threads++; }
      return { ok: true, threads };
    },
    async listChats(user) { return [...mine(chats, user).values()].sort((a, b) => (b.updated || b.created || 0) - (a.updated || a.created || 0)); },
    async putChats(user, put, remove) {
      for (const c of put) mine(chats, user).set(c.id, JSON.parse(JSON.stringify(c)));
      for (const id of remove) mine(chats, user).delete(id);
      return { written: put.length, removed: remove.length };
    }
  };
}

/* ---------- supabase (postgrest), as the signed-in user ---------- */
function supabaseDb(env, fetchFn) {
  const base = String(env.SUPABASE_URL).replace(/\/+$/, "") + "/rest/v1";
  const req = async (user, method, path, body, prefer) => {
    const r = await fetchFn(base + path, { method, headers: Object.assign({ apikey: env.SUPABASE_ANON_KEY, Authorization: "Bearer " + user.token, "Content-Type": "application/json" }, prefer ? { Prefer: prefer } : {}), body: body === undefined ? undefined : JSON.stringify(body) });
    let j = null;
    try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw Object.assign(new Error("the database refused that (" + r.status + ")"), { status: r.status >= 500 ? 502 : 400 });
    return j;
  };
  const enc = encodeURIComponent;
  return {
    async getProfile(user) {
      const rows = await req(user, "GET", "/profiles?select=custom_instructions,memories,plan,plan_until,age_confirmed_at&id=eq." + enc(user.id));
      const p = rows && rows[0];
      return p ? { customInstructions: p.custom_instructions, memories: p.memories || [], plan: p.plan, planUntil: p.plan_until, ageConfirmedAt: p.age_confirmed_at } : null;
    },
    async saveProfile(user, b) {
      const patch = {};
      if (typeof b.customInstructions === "string") patch.custom_instructions = b.customInstructions.slice(0, 2000);
      const mem = cleanMemories(b.memories);
      if (mem) patch.memories = mem;
      await req(user, "PATCH", "/profiles?id=eq." + enc(user.id), patch, "return=minimal");
      return { ok: true };
    },
    async listProjects(user) {
      const rows = await req(user, "GET", "/projects?select=id,name,version,stage,updated_at&order=updated_at.desc");
      return (rows || []).map(r => ({ id: r.id, name: r.name, version: r.version, stage: r.stage, updatedAt: r.updated_at }));
    },
    async getProject(user, id) {
      const rows = await req(user, "GET", "/projects?select=state,versions,patch_log&id=eq." + enc(id));
      const r = rows && rows[0];
      return r ? { format: "null-project", schema: r.state.schema, state: r.state, versions: r.versions, patchLog: r.patch_log } : null;
    },
    async saveProject(user, p) {
      return req(user, "POST", "/rpc/save_project", { p_id: p.state.id, p_state: p.state, p_versions: p.versions, p_patch_log: p.patchLog });
    },
    async deleteProject(user, id) {
      const threads = await req(user, "DELETE", "/threads?project_id=eq." + enc(id), undefined, "return=representation");
      const gone = await req(user, "DELETE", "/projects?id=eq." + enc(id), undefined, "return=representation");
      return gone && gone.length ? { ok: true, threads: (threads || []).length } : { ok: false, gone: true };
    },
    async listChats(user) {
      const rows = await req(user, "GET", "/threads?select=data&order=updated_at.desc");
      return (rows || []).map(r => r.data);
    },
    async putChats(user, put, remove) {
      if (put.length) await req(user, "POST", "/threads", put.map(c => ({ id: c.id, project_id: c.projectId || null, data: c, updated_at: new Date(Number(c.updated) || Date.now()).toISOString() })), "resolution=merge-duplicates,return=minimal");
      if (remove.length) await req(user, "DELETE", "/threads?id=in.(" + remove.map(enc).join(",") + ")", undefined, "return=minimal");
      return { written: put.length, removed: remove.length };
    }
  };
}

// what kind of Supabase key a setting holds, by its shape: helps spot a publishable key pasted where the secret one goes
function keyKind(key) {
  key = String(key || "");
  if (key.startsWith("sb_secret_")) return "secret";
  if (key.startsWith("sb_publishable_")) return "publishable (wrong key: use the secret one)";
  if (/^eyJ/.test(key)) {
    try { const role = JSON.parse(atob(key.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).role; return "legacy jwt, role " + role + (role === "service_role" ? "" : " (wrong key: use service_role)"); } catch (e) { return "legacy jwt (unreadable)"; }
  }
  return key ? "unrecognised format" : "missing";
}

/* ---------- the compute bar's store on supabase: service key, server only ---------- */
function supabaseComputeStore(env, fetchFn) {
  const base = String(env.SUPABASE_URL).replace(/\/+$/, "") + "/rest/v1/rpc/";
  const rpc = async (fn, body) => {
    const key = env.SUPABASE_SERVICE_ROLE_KEY;
    // legacy service_role keys are JWTs and go in both headers; new sb_secret_ keys go in apikey only (the gateway handles the rest)
    const headers = Object.assign({ apikey: key, "Content-Type": "application/json" }, /^eyJ/.test(key) ? { Authorization: "Bearer " + key } : {});
    const r = await fetchFn(base + fn, { method: "POST", headers, body: JSON.stringify(body) });
    if (!r.ok) {   // for the server log: the database's reason and which kind of key is set (never the key)
      let why = "";
      try { const j = await r.json(); why = String((j && (j.message || j.hint)) || "").slice(0, 160); } catch (e) {}
      throw new Error("compute store " + r.status + (why ? " (" + why + ")" : "") + " [key: " + keyKind(key) + "]");
    }
    return r.json();
  };
  const iso = t => new Date(t).toISOString();
  return {
    async userEvents(userId, since) { return (await rpc("compute_user_events", { p_user: userId, p_since: iso(since) })).map(e => ({ id: e.id, userId: e.user_id, at: Date.parse(e.at), tier: e.tier, weight: e.weight })); },
    async globalWeight(since) { return Number(await rpc("compute_global_weight", { p_since: iso(since) })) || 0; },
    async add(e, windowSince, limit) { return rpc("compute_add", { p_user: e.userId, p_tier: e.tier, p_weight: e.weight, p_window_since: iso(windowSince), p_limit: Number.isFinite(limit) ? limit : null }); },
    async settle(id, weight) { await rpc("compute_settle", { p_id: id, p_weight: weight }); }
  };
}

module.exports = { memoryDb, supabaseDb, supabaseComputeStore, checkProject, checkChat, cleanMemories, PROJECT_ID, CHAT_ID, keyKind };
