// the Compute Bar (W3): rolling 3-hour window math, tier fallbacks at 100%, the launch beta, the safety caps,
// estimate-then-settle, and parallel requests that race for the last of the budget. a fake clock throughout.
"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const K = require("../web/server/compute.js");
const { handleChat, handleCompute } = require("../web/server/chat.js");

const T0 = Date.parse("2026-12-01T10:00:00Z"), H = K.HOUR, D = K.DAY;
const ENV = { COMPUTE_BUDGET: "120000", LIGHT_DAILY_CAP: "50000", GLOBAL_DAILY_CAP: "10000000" };
function setup(env, start) {
  let t = start || T0;
  const store = K.memoryStore();
  const c = K.createCompute(Object.assign({}, ENV, env), store, () => t);
  return { c, store, at: x => { t = x; }, now: () => t, add: (user, at, weight, tier) => store._events.push({ id: 1e6 + store._events.length, userId: user.id, at, tier: tier || "core", weight }) };
}
const core = { id: "u_core" }, pro = { id: "u_pro", plan: "deep", planUntil: "2027-01-01T00:00:00Z" };

describe("weights and the rolling window", () => {
  test("weight = prompt + 3 × completion; the light model costs a fifth", () => {
    const cfg = K.config(ENV);
    assert.equal(K.weightOf({ prompt_tokens: 1000, completion_tokens: 200 }, "core", cfg), 1600);
    assert.equal(K.weightOf({ prompt_tokens: 1000, completion_tokens: 200 }, "light", cfg), 320);
  });
  test("usage rolls out of the window 3 hours after it happened", async () => {
    const s = setup();
    s.add(core, T0, 60000); s.add(core, T0 + H, 60000);
    s.at(T0 + H);
    let v = await s.c.status(core, "core");
    assert.equal(v.pct, 100);
    assert.equal(v.tier, "light", "at 100% NULL Core continues on the light model");
    assert.equal(v.fullAt, T0 + 3 * H, "back under the line when the oldest turn leaves the window");
    s.at(T0 + 3 * H + 1);
    v = await s.c.status(core, "core");
    assert.equal(v.pct, 50);
    assert.equal(v.tier, "core");
    assert.equal(v.fullAt, null);
    assert.equal(v.resetsAt, T0 + H + 3 * H, "starts freeing up when the next turn leaves the window");
    s.at(T0 + H + 3 * H + 1);
    v = await s.c.status(core, "core");
    assert.deepEqual([v.pct, v.resetsAt], [0, null]);
  });
  test("light-model turns don't keep you out of the window (they count against the light daily ceiling instead)", async () => {
    const s = setup();
    s.add(core, T0, 120000); s.add(core, T0 + 10, 20000, "light");
    s.at(T0 + 3 * H + 1);
    assert.equal((await s.c.status(core, "core")).tier, "core");
  });
});

describe("tiers, plans and the launch beta", () => {
  test("NULL Deep has 5× the budget: past it, NULL Core's model; one base budget later, the light model", async () => {
    const s = setup();
    s.add(pro, T0, 599999);
    assert.deepEqual([(await s.c.status(pro, "deep")).tier, (await s.c.status(pro, "deep")).budget], ["deep", 600000]);
    s.add(pro, T0, 1);
    const v = await s.c.status(pro, "deep");
    assert.deepEqual([v.tier, v.pct, v.wanted, v.light], ["core", 100, "deep", false]);
    s.add(pro, T0, 120000);
    assert.equal((await s.c.status(pro, "deep")).tier, "light");
  });
  test("a NULL Core user who picks Deep runs on Core, and the card says why", async () => {
    const v = await setup().c.status(core, "deep");
    assert.deepEqual([v.tier, v.plan, v.deepLocked], ["core", "core", true]);
  });
  test("during the 14-day launch beta everyone is on NULL Deep; afterwards back to their own plan", async () => {
    const start = T0 - D;
    const s = setup({ BETA_START: new Date(start).toISOString() });
    let v = await s.c.status(core, "deep");
    assert.deepEqual([v.plan, v.tier, v.beta, v.betaEnds, v.budget], ["deep", "deep", true, start + 14 * D, 600000]);
    s.at(start + 14 * D + 1);
    v = await s.c.status(core, "deep");
    assert.deepEqual([v.plan, v.tier, v.beta], ["core", "core", false]);
    assert.equal((await s.c.status(pro, "deep")).plan, "deep", "a paid plan stays deep");
  });
  test("a paid plan counts until plan_until", async () => {
    const lapsed = { id: "u_lapsed", plan: "deep", planUntil: "2026-11-01T00:00:00Z" };
    assert.equal((await setup().c.status(lapsed, "deep")).plan, "core");
  });
});

describe("safety caps", () => {
  test("the global daily cap pauses everyone, without calling the model", async () => {
    const s = setup({ GLOBAL_DAILY_CAP: "1000" });
    s.add({ id: "someone_else" }, T0 - H, 1000);
    const r = await s.c.reserve(core, "core", 500);
    assert.equal(r.status, 503);
    assert.match(r.error, /paused for today/);
    assert.equal(s.store._events.length, 1, "nothing reserved");
  });
  test("the light model has a daily ceiling per user", async () => {
    const s = setup();
    s.add(core, T0 - H, 120000); s.add(core, T0 - 2 * H, 50000, "light");
    const r = await s.c.reserve(core, "core", 500);
    assert.equal(r.status, 429);
    assert.match(r.error, /out of compute/);
    assert.equal(r.compute.light, true);
  });
});

describe("reserve, settle, and parallel requests", () => {
  test("a turn holds an estimate until its real usage replaces it; a stopped turn keeps the estimate", async () => {
    const s = setup();
    const r = await s.c.reserve(core, "core", 1000);
    assert.equal(r.tier, "core");
    assert.equal(s.store._events[0].weight, 1000 + 3 * 700);
    const v = await s.c.record(core, "core", { prompt_tokens: 1200, completion_tokens: 100 }, r.reservation);
    assert.equal(s.store._events[0].weight, 1500);
    assert.equal(v.used, 1500);
    const stopped = await s.c.reserve(core, "core", 1000);
    await s.c.record(core, "core", null, stopped.reservation);
    assert.equal(s.store._events[1].weight, 3100);
  });
  test("two requests racing for the last of the budget: one gets the full model, the other drops a tier", async () => {
    const s = setup();
    s.add(core, T0 - H, 119999);
    const [a, b] = await Promise.all([s.c.reserve(core, "core", 100), s.c.reserve(core, "core", 100)]);
    assert.deepEqual([a.tier, b.tier].sort(), ["core", "light"]);
  });
});

describe("in /api/chat and /api/compute", () => {
  const ENVC = Object.assign({ AI_BASE_URL: "https://p.example/v1", AI_API_KEY: "k", MODEL_CORE: "model-core", MODEL_DEEP: "model-deep", MODEL_LIGHT: "model-light" }, ENV);
  const provider = () => {
    const calls = [];
    return { calls, fetch: async (url, init) => { calls.push(JSON.parse(init.body)); return new Response('data: {"model":"x","choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2000,"completion_tokens":100}}\n\ndata: [DONE]\n\n', { status: 200 }); } };
  };
  const post = body => new Request("http://x/api/chat", { method: "POST", body: JSON.stringify(body) });
  test("the reply opens and closes with the compute state; past 100% it runs on the light model", async () => {
    const s = setup(), p = provider();
    const deps = { fetch: p.fetch, authenticate: async () => core, compute: s.c };
    let text = await (await handleChat(post({ messages: [{ role: "user", content: "hi" }] }), ENVC, deps)).text();
    const events = text.split("\n\n").filter(x => x.startsWith("data: {")).map(x => JSON.parse(x.slice(6)));
    assert.equal(events[0].compute.pct, 0, "the state before the turn");
    assert.equal(events.at(-1).compute.used, 2300, "the state after, with the real usage");
    assert.equal(p.calls[0].model, "model-core");
    s.add(core, T0, 200000);
    text = await (await handleChat(post({ messages: [{ role: "user", content: "hi" }] }), ENVC, deps)).text();
    assert.equal(p.calls[1].model, "model-light");
    assert.match(text, /"light":true/);
    assert.doesNotMatch(text, /model-light|model-core|p\.example/, "the page learns the tier, never the model");
  });
  test("out of compute: a 429 with the card's state, and the model isn't called", async () => {
    const s = setup(), p = provider();
    s.add(core, T0 - H, 200000); s.add(core, T0 - H, 50000, "light");
    const res = await handleChat(post({ messages: [{ role: "user", content: "hi" }] }), ENVC, { fetch: p.fetch, authenticate: async () => core, compute: s.c });
    assert.equal(res.status, 429);
    const j = await res.json();
    assert.equal(j.compute.light, true);
    assert.equal(p.calls.length, 0);
  });
  test("GET /api/compute shows the bar before the first message, and needs an account", async () => {
    const s = setup({ BETA_START: new Date(T0 - D).toISOString() });
    const ok = await handleCompute(new Request("http://x/api/compute?tier=deep"), ENVC, { authenticate: async () => core, compute: s.c });
    const j = await ok.json();
    assert.deepEqual([j.compute.plan, j.compute.tier, j.compute.pct, j.compute.beta], ["deep", "deep", 0, true]);
    assert.equal((await handleCompute(new Request("http://x/api/compute"), ENVC, { compute: s.c })).status, 401);
  });
});
