// ================================================================
//  NULL web edition: every /api route (step W4). one entry, handleApi(request, env, deps):
//    POST /api/auth/signup | signin | refresh | signout     accounts (13+ confirmed at sign-up)
//    GET  /api/me                                            email, plan, custom instructions, compute
//    GET  /api/projects · GET/POST /api/project · POST /api/project/delete
//    GET/POST /api/chats · GET/POST /api/profile
//    POST /api/chat · GET /api/compute                       (chat.js, compute.js)
//  the routes keep the shapes the local helper uses, so the page's project and chat code is the same.
//  deps: { fetch, auth (supabaseAuth | devAuth), db (supabaseDb | memoryDb), compute (createCompute) }
// ================================================================
"use strict";
const { verifyToken, EMAIL } = require("./auth.js");
const { checkProject, checkChat, PROJECT_ID, CHAT_ID } = require("./db.js");
const { handleChat, handleCompute } = require("./chat.js");

const json = (status, obj) => new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
const fail = (status, error, extra) => json(status, Object.assign({ ok: false, error }, extra || {}));
async function body(request, max) {
  const t = await request.text();
  if (t.length > (max || 16 * 1024 * 1024)) throw Object.assign(new Error("that's too much at once"), { status: 413 });
  try { return t ? JSON.parse(t) : {}; } catch (e) { throw Object.assign(new Error("bad request"), { status: 400 }); }
}

// the signed-in account, with its profile (plan, custom instructions, memories), or null
async function authenticate(request, env, deps) {
  const h = request.headers.get("authorization") || "";
  const token = /^Bearer\s+(\S+)$/i.exec(h);
  if (!token) return null;
  const who = await verifyToken(token[1], env, deps.fetch);
  if (!who) return null;
  const user = { id: who.id, email: who.email, token: token[1] };
  const profile = await deps.db.getProfile(user);
  if (!profile) return null;   // a token for an account that no longer exists
  return Object.assign(user, { plan: profile.plan, planUntil: profile.planUntil, customInstructions: profile.customInstructions, memories: profile.memories, profile });
}

async function authRoute(action, request, deps) {
  const b = await body(request, 8192);
  if (action === "signup") {
    if (b.age13 !== true) return fail(400, "NULL is for people aged 13 and over. confirm it to create an account.");
    if (!EMAIL.test(String(b.email || ""))) return fail(400, "that doesn't look like an email address");
    if (typeof b.password !== "string" || b.password.length < 8 || b.password.length > 128) return fail(400, "use a password of 8 to 128 characters");
    const r = await deps.auth.signup(String(b.email).trim().toLowerCase(), b.password);
    return r.error ? fail(r.status || 400, r.error) : json(200, Object.assign({ ok: true }, r));
  }
  if (action === "signin") {
    if (!EMAIL.test(String(b.email || "")) || typeof b.password !== "string") return fail(400, "wrong email or password");
    const r = await deps.auth.signin(String(b.email).trim().toLowerCase(), b.password);
    return r.error ? fail(r.status || 400, r.error) : json(200, Object.assign({ ok: true }, r));
  }
  if (action === "refresh") {
    const r = await deps.auth.refresh(String(b.refresh_token || ""));
    return r.error ? fail(401, "signed out") : json(200, Object.assign({ ok: true }, r));
  }
  if (action === "signout") {
    const h = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "");
    if (h) await deps.auth.signout(h[1]);
    return json(200, { ok: true });
  }
  return fail(404, "not found");
}

async function handleApi(request, env, deps) {
  env = env || {};
  deps = Object.assign({ fetch: (...a) => fetch(...a) }, deps);
  const url = new URL(request.url);
  const p = url.pathname.replace(/\/+$/, "");
  const m = request.method;
  try {
    const auth = /^\/api\/auth\/(signup|signin|refresh|signout)$/.exec(p);
    if (auth) return m === "POST" ? await authRoute(auth[1], request, deps) : fail(405, "use POST");

    // everything below needs an account
    const authed = Object.assign({}, deps, { authenticate: req => authenticate(req, env, deps) });
    if (p === "/api/chat") return await handleChat(request, env, authed);
    if (p === "/api/compute") return await handleCompute(request, env, authed);
    const user = await authenticate(request, env, deps);
    if (!user) return fail(401, "sign in first");
    const { db } = deps;

    if (p === "/api/me" && m === "GET")
      // the account answers even if the compute bar can't: a compute fault must never stop chats loading
      return json(200, { ok: true, email: user.email, plan: user.plan, customInstructions: user.customInstructions,
        compute: deps.compute ? await deps.compute.status(user, "core").catch(e => { console.error("NULL api error: " + (e && e.message)); return null; }) : null });

    if (p === "/api/projects" && m === "GET") return json(200, { ok: true, projects: await db.listProjects(user) });
    if (p === "/api/project" && m === "GET") {
      const id = url.searchParams.get("id") || "";
      if (!PROJECT_ID.test(id)) return fail(400, "bad project id");
      const project = await db.getProject(user, id);
      return project ? json(200, { ok: true, project }) : fail(404, "no such project");
    }
    if (p === "/api/project" && m === "POST") {
      const b = await body(request);
      const bad = checkProject(b.project);
      if (bad) return fail(400, bad);
      const r = await db.saveProject(user, b.project);
      return r.conflict ? fail(409, "the saved project is newer (v" + r.version + ")", { version: r.version }) : json(200, { ok: true, version: r.version });
    }
    if (p === "/api/project/delete" && m === "POST") {
      const b = await body(request, 4096);
      if (!PROJECT_ID.test(String(b.id || ""))) return fail(400, "bad project id");
      const r = await db.deleteProject(user, b.id);
      return r.ok ? json(200, { ok: true, threads: r.threads }) : fail(404, "no such project", { gone: true });
    }

    if (p === "/api/chats" && m === "GET") return json(200, { ok: true, sessions: await db.listChats(user) });
    if (p === "/api/chats" && m === "POST") {
      const b = await body(request);
      const put = Array.isArray(b.put) ? b.put : [], remove = Array.isArray(b.remove) ? b.remove : [];
      for (const c of put) { const bad = checkChat(c); if (bad) return fail(400, bad); }
      for (const id of remove) if (!CHAT_ID.test(String(id))) return fail(400, "bad chat id");
      return json(200, Object.assign({ ok: true }, await db.putChats(user, put, remove)));
    }

    if (p === "/api/profile" && m === "GET") return json(200, { ok: true, memories: user.memories || [], customInstructions: user.customInstructions || "" });
    if (p === "/api/profile" && m === "POST") {
      const b = await body(request, 256 * 1024);
      if (b.customInstructions !== undefined && typeof b.customInstructions !== "string") return fail(400, "custom instructions must be text");
      if (b.memories !== undefined && !Array.isArray(b.memories)) return fail(400, "memories must be a list");
      return json(200, await db.saveProfile(user, b));
    }
    return fail(404, "not found");
  } catch (e) {
    if (!e.status) console.error("NULL api error: " + (e && e.message));   // server log only: the page gets the plain message
    return fail(e.status || 500, e.status ? e.message : "something went wrong on null's server");
  }
}

module.exports = { handleApi, authenticate };
