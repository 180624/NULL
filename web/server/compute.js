// ================================================================
//  NULL web edition: the Compute Bar (step W3 of PUBLIC_WEB_PLAN.md, §5 and §5b)
//
//  a rolling 3-hour budget of weighted tokens per user, not a message count:
//    weight = (prompt_tokens × 1 + completion_tokens × 3) × tier factor (full models 1.0, light model 0.2)
//  NULL Core (free) gets the base budget; NULL Deep (Pro, or anyone during the launch beta) gets 5×.
//  at 100%: core -> light model. deep -> core model, then light model after one more base budget.
//  two safety caps protect the hosted key: a per-user daily ceiling on the light model, and a global daily cap.
//
//  the rules are pure functions over a list of events; the store (memory here, postgres from W4 with
//  web/server/compute.sql) only keeps events. a turn reserves an estimate first and is corrected with the
//  real usage when the reply ends, so two parallel requests can't both slip under the line.
// ================================================================
"use strict";

const HOUR = 3600 * 1000, DAY = 24 * HOUR;
// every number can be tuned in env without a code change
function config(env) {
  env = env || {};
  const num = (k, d) => { const v = Number(env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
  return {
    budget: num("COMPUTE_BUDGET", 120000),          // weighted tokens per window, NULL Core
    windowMs: num("COMPUTE_WINDOW_HOURS", 3) * HOUR,
    deepMultiplier: num("DEEP_MULTIPLIER", 5),       // NULL Deep's budget = 5 × base
    lightFactor: num("LIGHT_FACTOR", 0.2),
    lightDailyCap: num("LIGHT_DAILY_CAP", 200000),   // weighted, per user, rolling 24 h, light model only
    globalDailyCap: num("GLOBAL_DAILY_CAP", 20000000), // weighted, all users, rolling 24 h
    replyEstimate: num("REPLY_ESTIMATE_TOKENS", 700),
    betaStart: env.BETA_START ? Date.parse(env.BETA_START) : NaN,
    betaDays: num("BETA_DAYS", 14)
  };
}

const weightOf = (usage, tier, cfg) => Math.round(((usage.prompt_tokens || 0) + 3 * (usage.completion_tokens || 0)) * (tier === "light" ? cfg.lightFactor : 1));

// the plan that counts right now: deep during the launch beta, or while a paid plan runs; core otherwise
function effectivePlan(user, cfg, now) {
  const betaEnd = Number.isFinite(cfg.betaStart) ? cfg.betaStart + cfg.betaDays * DAY : NaN;
  const beta = Number.isFinite(betaEnd) && now >= cfg.betaStart && now < betaEnd;
  const paid = user && user.plan === "deep" && (!user.planUntil || Date.parse(user.planUntil) > now);
  return { plan: beta || paid ? "deep" : "core", beta, betaEnds: beta ? betaEnd : null, paid: !!paid };
}

// one user's window: how full it is, when it starts freeing up, and when it's back under the line
function windowState(events, budget, cfg, now) {
  const since = now - cfg.windowMs;
  const live = events.filter(e => e.at > since && e.tier !== "light").sort((a, b) => a.at - b.at);
  const used = live.reduce((a, e) => a + e.weight, 0);
  let fullAt = null;
  if (used >= budget) {
    // walk from the oldest: the moment enough has dropped out of the window to be under the line again
    let left = used;
    for (const e of live) { left -= e.weight; if (left < budget) { fullAt = e.at + cfg.windowMs; break; } }
  }
  return { used, pct: Math.round(used / budget * 1000) / 10, resetsAt: live.length ? live[0].at + cfg.windowMs : null, fullAt };
}

// what a user sees, and which tier their next turn may use
function status(user, events, globalWeight, requested, cfg, now) {
  const ent = effectivePlan(user, cfg, now);
  const base = cfg.budget, budget = ent.plan === "deep" ? base * cfg.deepMultiplier : base;
  const win = windowState(events, budget, cfg, now);
  const lightToday = events.filter(e => e.tier === "light" && e.at > now - DAY).reduce((a, e) => a + e.weight, 0);
  // the tier this turn gets
  const want = requested === "deep" && ent.plan === "deep" ? "deep" : "core";
  let tier = want;
  if (ent.plan === "deep" && win.used >= budget) tier = win.used >= budget + base ? "light" : "core";
  if (ent.plan === "core" && win.used >= budget) tier = "light";
  let blocked = null;
  if (globalWeight >= cfg.globalDailyCap) blocked = { status: 503, error: "null is paused for today to keep costs in check. it's back tomorrow." };
  else if (tier === "light" && lightToday >= cfg.lightDailyCap) {
    const oldest = events.filter(e => e.tier === "light" && e.at > now - DAY).sort((a, b) => a.at - b.at)[0];
    blocked = { status: 429, error: "you're out of compute for now. it frees up over the next few hours." , until: oldest ? oldest.at + DAY : null };
  }
  // the most this tier may have in the window when the turn is added (checked again, atomically, by the store)
  const limit = tier === "light" ? Infinity : ent.plan === "deep" && win.used >= budget ? budget + base : budget;
  return {
    tier, blocked, limit,
    view: { pct: win.pct, used: win.used, budget, resetsAt: win.resetsAt, fullAt: win.fullAt, tier, plan: ent.plan,
      beta: ent.beta, betaEnds: ent.betaEnds, light: tier === "light", wanted: requested === "deep" ? "deep" : "core", deepLocked: requested === "deep" && ent.plan !== "deep" }
  };
}

/* in-memory store: for the dev server and tests. the postgres store (W4) has the same three methods */
function memoryStore() {
  const events = [];
  let seq = 0;
  return {
    async userEvents(userId, since) { return events.filter(e => e.userId === userId && e.at > since); },
    async globalWeight(since) { return events.filter(e => e.at > since).reduce((a, e) => a + e.weight, 0); },
    // adds the event only if the user's window (light excluded) is still under limit: the same contract as compute_add() in sql
    async add(e, windowSince, limit) {
      if (e.tier !== "light" && Number.isFinite(limit)) {
        const used = events.filter(x => x.userId === e.userId && x.tier !== "light" && x.at > windowSince).reduce((a, x) => a + x.weight, 0);
        if (used >= limit) return null;
      }
      const row = Object.assign({ id: ++seq }, e); events.push(row); return row.id;
    },
    async settle(id, weight) { const e = events.find(x => x.id === id); if (e) { e.weight = weight; e.settled = true; } },
    _events: events
  };
}

// the compute service /api/chat and /api/compute use
function createCompute(env, store, clock) {
  const cfg = config(env);
  const now = () => (clock ? clock() : Date.now());
  async function look(user, requested) {
    const t = now();
    const events = await store.userEvents(user.id, t - DAY);
    const global = await store.globalWeight(t - DAY);
    return status(user, events, global, requested, cfg, t);
  }
  return {
    cfg,
    status: async (user, requested) => (await look(user, requested)).view,
    // before the provider is called: pick the tier and hold an estimate in the window
    async reserve(user, requested, promptTokens) {
      // a parallel request may fill the window between the look and the add: then the add is refused and we look again
      for (let attempt = 0; attempt < 4; attempt++) {
        const s = await look(user, requested);
        if (s.blocked) return { error: s.blocked.error, status: s.blocked.status, compute: s.view };
        const estimate = weightOf({ prompt_tokens: promptTokens || 0, completion_tokens: cfg.replyEstimate }, s.tier, cfg);
        const t = now();
        const id = await store.add({ userId: user.id, at: t, tier: s.tier, weight: estimate, estimate: true }, t - cfg.windowMs, s.limit);
        if (id !== null) return { tier: s.tier, reservation: id, compute: s.view };
      }
      return { error: "too many requests at once. try again.", status: 429 };
    },
    // after the reply: the real usage replaces the estimate. a stopped reply without usage keeps its estimate
    async record(user, tier, usage, reservation) {
      if (reservation && usage) await store.settle(reservation, weightOf(usage, tier, cfg));
      return (await look(user, tier === "light" ? "core" : tier)).view;
    }
  };
}

module.exports = { config, weightOf, effectivePlan, windowState, status, memoryStore, createCompute, HOUR, DAY };
