// ================================================================
//  NULL web edition: POST /api/chat (step W2 of PUBLIC_WEB_PLAN.md)
//
//  one platform-neutral handler on web standards (Request, Response, fetch, streams), so the same code
//  runs on cloudflare, vercel's edge runtime or node 18+. the host adapter comes with step W6.
//
//  the rules this file exists for:
//  - the prompt is built HERE. CORE_SYSTEM_PROMPT always comes first; the client can't send a system
//    message, and everything it does send (custom instructions, project digest, memories, history)
//    lands after the core, through the same null_core.js buildMessages the local app uses
//  - the one hosted key and the model ids live in env. the reply is rebuilt field by field: text,
//    finish reason and token counts go back; model ids, provider headers and provider errors never do
//  - sign-in (W4) plugs in through deps.authenticate; the compute bar (W3, ./compute.js) through deps.compute
// ================================================================
"use strict";
const CORE = require("../../null_core.js");
const STATE = require("../../null_state.js");

const LIMITS = {
  bodyBytes: 256 * 1024,     // the whole request
  messages: 40,              // turns kept from the end of the conversation
  messageChars: 12000,       // one turn
  historyChars: 48000,       // all turns together (the newest always stays)
  digestChars: 6000, feedbackChars: 1500,
  memories: 100, memoryChars: 200,
  inputTokens: 12000,        // budget handed to buildMessages (older turns get lightened first)
  maxReply: 4096
};
const TIERS = ["core", "deep"];

// errors the client may see: short, generic, never the provider's own words
function fail(status, error, extra) {
  return new Response(JSON.stringify(Object.assign({ ok: false, error }, extra || {})), {
    status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}
const str = (v, max) => typeof v === "string" ? v.slice(0, max) : "";

// the request body -> a clean turn, or an error message
function readTurn(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "bad request" };
  const tier = body.tier === undefined ? "core" : body.tier;
  if (!TIERS.includes(tier)) return { error: "unknown tier" };
  if (!Array.isArray(body.messages) || !body.messages.length) return { error: "no messages" };
  // only user and assistant turns, text only. anything else (a "system" turn, tool calls, images) is dropped
  let history = body.messages
    .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string" && m.content.trim())
    .map(m => ({ role: m.role, content: m.content.slice(0, LIMITS.messageChars) }));
  if (!history.length || history[history.length - 1].role !== "user") return { error: "the last message must be yours" };
  history = history.slice(-LIMITS.messages);
  let total = 0, keep = history.length;
  for (let i = history.length - 1; i >= 0; i--) {
    total += history[i].content.length;
    if (total > LIMITS.historyChars && i < history.length - 1) { keep = history.length - 1 - i; break; }
  }
  history = history.slice(-keep);
  while (history.length > 1 && history[0].role === "assistant") history.shift();

  let projectContext = "";
  const p = body.project;
  if (p && typeof p === "object") {
    if (!STATE.MODES.includes(p.mode)) return { error: "unknown mode" };
    if (!STATE.STAGES.includes(p.stage)) return { error: "unknown stage" };
    if (!Number.isInteger(p.version) || p.version < 1) return { error: "bad project version" };
    projectContext = CORE.projectBlock({ mode: p.mode, stage: p.stage, version: p.version,
      digest: str(p.digest, LIMITS.digestChars), feedback: str(p.feedback, LIMITS.feedbackChars) });
  }
  const memories = (Array.isArray(body.memories) ? body.memories : []).slice(-LIMITS.memories)
    .map(t => str(t, LIMITS.memoryChars).trim()).filter(Boolean).map(text => ({ text }));
  return { tier, history, projectContext, memories, customInstructions: str(body.customInstructions, CORE.MAX_CUSTOM * 2),
    styleLock: body.styleLock !== false, temperature: Math.min(1.2, Math.max(0, Number(body.temperature) || 0.6)) };
}

// the exact messages the model gets. buildMessages puts CORE_SYSTEM_PROMPT first, always
function buildPrompt(turn) {
  return CORE.buildMessages({ history: turn.history, customInstructions: turn.customInstructions, styleLock: turn.styleLock,
    projectContext: turn.projectContext, memories: turn.memories, budget: LIMITS.inputTokens }).messages;
}

// which model answers. env only: MODEL_CORE, MODEL_DEEP (falls back to core). deps.reserve (W3) may move a turn down a tier
function modelFor(tier, env) {
  if (tier === "deep" && env.MODEL_DEEP) return { model: env.MODEL_DEEP, slot: "max" };
  if (tier === "light" && env.MODEL_LIGHT) return { model: env.MODEL_LIGHT, slot: "flash" };
  return { model: env.MODEL_CORE, slot: "main" };
}

const settingFor = (tier, env) => tier === "deep" && env.MODEL_DEEP ? "MODEL_DEEP" : tier === "light" && env.MODEL_LIGHT ? "MODEL_LIGHT" : "MODEL_CORE";

// the provider's reason for a refusal, for the server log: key-shaped strings blanked (providers don't echo keys anyway)
async function providerReason(res) {
  let why = "";
  try { const t = await res.text(); let j = null; try { j = JSON.parse(t); } catch (e) {} why = String((j && j.error && (j.error.message || j.error.code)) || (j && j.message) || t || ""); } catch (e) {}
  return why.replace(/\b(gsk_|sk-|csk-|AIza|sb_secret_)[\w-]+/g, "[key]").replace(/\s+/g, " ").slice(0, 240);
}

// models this key serves (GET /models), cached 10 minutes per instance; configured id -> the replacement in use
let servedCache = { at: 0, ids: null };
const replacedModels = new Map();
async function replacementModel(env, fetchFn, slot, broken) {
  try {
    if (!servedCache.ids || Date.now() - servedCache.at > 10 * 60 * 1000) {
      const r = await fetchFn(String(env.AI_BASE_URL).replace(/\/+$/, "") + "/models", { headers: { "Authorization": "Bearer " + env.AI_API_KEY } });
      if (!r.ok) return null;
      const j = await r.json();
      servedCache = { at: Date.now(), ids: new Set(((j && j.data) || []).map(m => m && m.id).filter(Boolean)) };
    }
    const ids = new Set([...servedCache.ids].filter(id => id !== broken));
    const pick = CORE.resolveSlotIds(ids)[slot];
    return pick && pick !== broken ? pick : null;
  } catch (e) { return null; }
}

// upstream SSE -> our SSE: only content, reasoning (counted by the page, never shown), finish reason and usage
function cleanStream(upstream, onDone, first) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  let buf = "", usage = null;
  const emit = (ctl, obj) => ctl.enqueue(enc.encode("data: " + JSON.stringify(obj) + "\n\n"));
  const handle = (ctl, line) => {
    line = line.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let j;
    try { j = JSON.parse(data); } catch (e) { return; }
    if (j.error) { emit(ctl, { error: { message: "null's brain stopped mid-reply. try again." } }); return; }
    const ch = j.choices && j.choices[0], d = (ch && ch.delta) || {};
    const delta = {};
    if (typeof d.content === "string" && d.content) delta.content = d.content;
    const r = d.reasoning || d.reasoning_content;
    if (typeof r === "string" && r) delta.reasoning = r;
    const out = { choices: [{ delta }] };
    if (ch && ch.finish_reason) out.choices[0].finish_reason = String(ch.finish_reason).slice(0, 20);
    const u = (j.x_groq && j.x_groq.usage) || j.usage;
    if (u && Number.isFinite(u.prompt_tokens)) {
      usage = { prompt_tokens: u.prompt_tokens | 0, completion_tokens: u.completion_tokens | 0 };
      out.usage = usage;
    }
    if (delta.content || delta.reasoning || out.choices[0].finish_reason || out.usage) emit(ctl, out);
  };
  return upstream.pipeThrough(new TransformStream({
    start(ctl) { if (first) emit(ctl, first); },
    transform(chunk, ctl) {
      buf += dec.decode(chunk, { stream: true });
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) { handle(ctl, buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    },
    async flush(ctl) {
      handle(ctl, buf + dec.decode());
      if (onDone) {
        try { const last = await onDone(usage); if (last) emit(ctl, last); } catch (e) { /* usage bookkeeping never breaks a reply */ }
      }
      ctl.enqueue(enc.encode("data: [DONE]\n\n"));
    }
  }));
}

/* deps: { fetch, authenticate(request, env) -> user | null, reserve(user, tier, turn) -> { tier } | { error, status },
           recordUsage(user, tier, usage) }. defaults: no sign-in = 401, no compute limits yet. */
async function handleChat(request, env, deps) {
  deps = withCompute(Object.assign({ fetch: (...a) => fetch(...a), authenticate: async () => null, reserve: async (u, tier) => ({ tier }), recordUsage: async () => {} }, deps));
  env = env || {};
  if (request.method !== "POST") return fail(405, "use POST");
  const user = await deps.authenticate(request, env);
  if (!user) return fail(401, "sign in first");
  if (!env.AI_BASE_URL || !env.AI_API_KEY || !env.MODEL_CORE) return fail(503, "null's server isn't set up yet");
  const len = Number(request.headers.get("content-length") || 0);
  if (len > LIMITS.bodyBytes) return fail(413, "that's too much at once");
  let raw;
  try { raw = await request.text(); } catch (e) { return fail(400, "bad request"); }
  if (raw.length > LIMITS.bodyBytes) return fail(413, "that's too much at once");
  let body;
  try { body = JSON.parse(raw); } catch (e) { return fail(400, "bad request"); }
  const turn = readTurn(body);
  if (turn.error) return fail(400, turn.error);
  // a signed-in account: its saved custom instructions and memories count, not what the page sent
  if (user.profile) {
    turn.customInstructions = String(user.customInstructions || "");
    turn.memories = (Array.isArray(user.memories) ? user.memories : []).slice(-LIMITS.memories)
      .map(m => ({ text: String((m && m.text) || "").slice(0, LIMITS.memoryChars).trim() })).filter(m => m.text);
  }

  const messages = buildPrompt(turn);
  const promptTokens = messages.reduce((a, m) => a + CORE.estTokens(m.content) + 4, 0);
  const plan = await deps.reserve(user, turn.tier, turn, promptTokens);
  if (plan.error) return fail(plan.status || 429, plan.error, plan.compute ? { compute: plan.compute } : null);
  const { slot } = modelFor(plan.tier, env);
  let model = replacedModels.get(modelFor(plan.tier, env).model) || modelFor(plan.tier, env).model;
  const bodyFor = m => Object.assign({ model: m, messages, stream: true, temperature: turn.temperature, max_tokens: LIMITS.maxReply },
    CORE.reasoningParams(m, slot, "deep"));
  const call = m => deps.fetch(String(env.AI_BASE_URL).replace(/\/+$/, "") + "/chat/completions", {
    method: "POST", signal: request.signal,
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + env.AI_API_KEY },
    body: JSON.stringify(bodyFor(m)) });

  let res, why = "";
  try {
    res = await call(model);
    if (!res.ok || !res.body) {
      why = await providerReason(res);
      // the configured model is gone (retired, or not on this key): pick one the key serves, the way the desktop app
      // does, retry once, and keep using it in this instance. the log says which setting to change.
      if (res.status === 404 && /model/i.test(why)) {
        const pick = await replacementModel(env, deps.fetch, slot, model);
        if (pick) {
          console.error("NULL ai: model " + model + " isn't served by this key (" + settingFor(plan.tier, env) + "); using " + pick + ". set " + settingFor(plan.tier, env) + " to it.");
          replacedModels.set(modelFor(plan.tier, env).model, pick);
          model = pick;
          res = await call(model);
          why = res.ok && res.body ? "" : await providerReason(res);
        }
      }
    }
  } catch (e) {
    if (request.signal && request.signal.aborted) return fail(499, "stopped");
    return fail(502, "null's brain is unreachable right now. try again in a moment.");
  }
  if (!res.ok || !res.body) {
    // the provider's error text never reaches the page; its reason goes to the server log only
    console.error("NULL ai error: " + res.status + " on tier " + plan.tier + " (" + Object.keys(bodyFor(model)).filter(k => k !== "messages").join(",") + "): " + (why || "no detail"));
    if (res.status === 429) return fail(503, "null is busy right now. try again in a minute.", { retryAfter: 30 });
    return fail(502, "null's brain had a problem with that one. try again.");
  }
  const stream = cleanStream(res.body, async usage => {
    const view = await deps.recordUsage(user, plan.tier, usage, plan.reservation);
    return view && typeof view === "object" ? { compute: view } : null;
  }, plan.compute ? { compute: plan.compute } : null);
  return new Response(stream, { status: 200, headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" } });
}

// deps.compute (from ./compute.js createCompute) supplies reserve and recordUsage
function withCompute(deps) {
  if (!deps.compute) return deps;
  return Object.assign({}, deps, {
    reserve: (user, tier, turn, promptTokens) => deps.compute.reserve(user, tier, promptTokens),
    recordUsage: (user, tier, usage, reservation) => deps.compute.record(user, tier, usage, reservation)
  });
}

// GET /api/compute?tier=core|deep: the bar before the first message of a session
async function handleCompute(request, env, deps) {
  deps = Object.assign({ authenticate: async () => null }, deps);
  if (request.method !== "GET") return fail(405, "use GET");
  const user = await deps.authenticate(request, env || {});
  if (!user) return fail(401, "sign in first");
  if (!deps.compute) return fail(503, "null's server isn't set up yet");
  const tier = new URL(request.url).searchParams.get("tier") === "deep" ? "deep" : "core";
  return new Response(JSON.stringify({ ok: true, compute: await deps.compute.status(user, tier) }), {
    status: 200, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
}

module.exports = { handleChat, handleCompute, readTurn, buildPrompt, modelFor, cleanStream, LIMITS, _resetModels: () => { servedCache = { at: 0, ids: null }; replacedModels.clear(); } };
