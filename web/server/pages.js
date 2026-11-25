// ================================================================
//  NULL web edition on Cloudflare Pages Functions (step W6).
//  functions/api/[[path]].js hands every /api/* request here; everything else is web/dist (static).
//
//  production only: Supabase for accounts, data and the compute bar, one hosted AI key. there is no
//  in-memory fallback here: a missing setting answers 503 and logs which NAME is missing (never a value).
//  settings live in the Pages dashboard (Settings -> Variables and Secrets), never in git:
//    SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY   (+ SUPABASE_JWT_SECRET for HS256 projects)
//    AI_BASE_URL, AI_API_KEY, MODEL_CORE                          (+ MODEL_DEEP, MODEL_LIGHT, BETA_START, budgets)
// ================================================================
"use strict";
const { handleApi } = require("./api.js");
const { supabaseAuth } = require("./auth.js");
const { supabaseDb, supabaseComputeStore } = require("./db.js");
const { createCompute } = require("./compute.js");

const REQUIRED = ["SUPABASE_URL", "SUPABASE_ANON_KEY", "SUPABASE_SERVICE_ROLE_KEY", "AI_BASE_URL", "AI_API_KEY", "MODEL_CORE"];
const json = (status, obj, extra) => new Response(JSON.stringify(obj), { status, headers: Object.assign({ "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }, extra || {}) });

const missing = env => REQUIRED.filter(k => !env || typeof env[k] !== "string" || !env[k].trim());

function productionDeps(env, fetchFn) {
  const f = fetchFn || ((...a) => fetch(...a));
  return {
    fetch: f,
    db: supabaseDb(env, f),
    auth: supabaseAuth(env, f),
    compute: createCompute(env, supabaseComputeStore(env, f))
  };
}

// best-effort brake on password guessing and sign-up floods, per visitor IP, per running instance.
// Supabase Auth has its own limits behind this; a Cloudflare rate-limiting rule is the stronger option.
const AUTH_LIMIT = 20, AUTH_WINDOW_MS = 10 * 60 * 1000, attempts = new Map();
function authAllowed(ip, now) {
  if (!ip) return true;
  if (attempts.size > 5000) attempts.clear();
  const hits = (attempts.get(ip) || []).filter(t => now - t < AUTH_WINDOW_MS);
  if (hits.length >= AUTH_LIMIT) { attempts.set(ip, hits); return false; }
  hits.push(now);
  attempts.set(ip, hits);
  return true;
}

// context: what Pages gives a Function ({ request, env, waitUntil, ... }). opts: { deps, now } for tests
async function handle(context, opts) {
  opts = opts || {};
  const { request } = context;
  const env = context.env || {};
  try {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/")) return json(404, { ok: false, error: "not found" });
    const gaps = missing(env);
    if (gaps.length && !opts.deps) {
      console.error("NULL is missing settings: " + gaps.join(", "));
      return json(503, { ok: false, error: "null isn't set up yet. try again soon." });
    }
    if (/^\/api\/auth\/(signin|signup)\/?$/.test(url.pathname) && !authAllowed(request.headers.get("cf-connecting-ip"), opts.now || Date.now()))
      return json(429, { ok: false, error: "too many tries. wait a few minutes." }, { "Retry-After": "600" });
    return await handleApi(request, env, opts.deps || productionDeps(env));
  } catch (e) {
    console.error("NULL api error: " + (e && e.message));
    return json(500, { ok: false, error: "something went wrong on null's server" });
  }
}

module.exports = { handle, productionDeps, missing, REQUIRED, _resetLimits: () => attempts.clear() };
