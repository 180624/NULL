// the mode benchmark's grading (null_bench.js), without any api call
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const B = require("../null_bench.js");

test("the planted project is valid and every built-in sample answer scores full marks", () => {
  const p = B.planted();
  assert.equal(p.state.version, 2);
  for (const sc of B.SCENARIOS) {
    const g = B.grade(p, sc, sc.sample);
    assert.ok(g.checks.every(c => c[1]), sc.id + ": " + JSON.stringify(g.checks));
  }
});
test("a bad answer loses points: no batch, the wrong mode's ops, or missing the planted problem", () => {
  const p = B.planted();
  const stress = B.SCENARIOS.find(s => s.id === "stress");
  assert.equal(B.grade(p, stress, "looks fine to me.").score, "0/4");
  const outOfLane = 'x\n[[STATE_PATCH_BATCH: {"baseVersion":2,"mode":"stress_test","ops":[{"op":"add_item","kind":"requirement","item":{"text":"Sync server"}}]}]]';
  const g = B.grade(p, stress, outOfLane);
  assert.equal(g.score, "1/4");
  assert.match(g.errors[0], /stress_test mode can't add a requirement/);
  const scope = B.SCENARIOS.find(s => s.id === "scope");
  const cutSignIn = 'x\n[[STATE_PATCH_BATCH: {"baseVersion":2,"mode":"scope_cut","ops":[{"op":"retire_item","id":"R-2","reason":"later"}]}]]';
  assert.deepEqual(B.grade(p, scope, cutSignIn).checks.map(c => c[1]), [true, true, false, false]);
});
test("the prompt is the one the app sends: persona, the mode's rules, the digest", () => {
  const p = B.planted();
  const msgs = B.prompt(p, B.SCENARIOS.find(s => s.id === "deconstruct"));
  assert.equal(msgs[0].role, "system");
  assert.match(msgs[0].content, /mode: deconstruct\./);
  assert.match(msgs[0].content, /R-3: Handle payments/);
  assert.equal(msgs.at(-1).role, "user");
});
