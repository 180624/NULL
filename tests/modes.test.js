// phase 4 tests: the four modes on one project, the thread's mode being authoritative, the mode prompts
// agreeing with the validator's allow-lists, and the soft stage readiness hints. run:  node --test tests
"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const S = require("../null_state.js");
const C = require("../null_core.js");

const NOW = "2026-11-25T12:00:00.000Z";
const ok = r => { assert.equal(r.ok, true, JSON.stringify(r.errors)); return r.project; };
const batch = (p, mode, ops) => ({ baseVersion: p.state.version, mode, ops });
// what a click on "approve all" does in a thread of that mode
const run = (p, mode, ops) => S.approveBatch(p, batch(p, mode, ops), { now: NOW, mode, sourceThreadId: "t_" + mode });
const human = (p, action) => ok(S.applyHuman(p, action, { now: NOW }));
const item = (p, id) => p.state.items.find(x => x.id === id);

// the architect builds a small project: D-1, R-1..R-3, C-1..C-3, A-1..A-2, Q-1
function built() {
  return ok(run(S.createProject({ id: "p_modes", name: "Tutor app", oneLiner: "Pairs students with tutors", now: NOW }), "architect", [
    { op: "add_item", kind: "decision", item: { text: "Ship as a web app first", rationale: "Fastest path to users" } },
    { op: "add_item", kind: "requirement", item: { text: "Students can sign in", priority: "must" } },
    { op: "add_item", kind: "requirement", item: { text: "Tutors set their availability", priority: "must" } },
    { op: "add_item", kind: "requirement", item: { text: "In-app video calls", priority: "must" } },
    { op: "add_item", kind: "component", ref: "auth", item: { name: "Auth service", role: "Issues sessions" } },
    { op: "add_item", kind: "component", ref: "api", item: { name: "API", role: "Serves the app" } },
    { op: "add_item", kind: "component", item: { name: "Video relay", role: "Streams calls" } },
    { op: "link", from: "api", rel: "depends_on", to: "auth" },
    { op: "add_item", kind: "assumption", item: { text: "Tutors will pay a monthly fee", risk: "medium" } },
    { op: "add_item", kind: "assumption", item: { text: "Students have a webcam", risk: "low" } },
    { op: "add_item", kind: "question", item: { text: "Is SSO required at launch?" } }
  ]));
}

describe("the thread's mode is authoritative", () => {
  test("a batch labelled with another mode is refused before anything else", () => {
    const p = built();
    const b = batch(p, "architect", [{ op: "add_item", kind: "requirement", item: { text: "Payments" } }]);
    assert.equal(S.validateBatch(p, b, { mode: "architect" }).ok, true);
    const r = S.validateBatch(p, b, { mode: "stress_test" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.errors.map(e => [e.step, e.code]), [[3, "mode_mismatch"]]);
    assert.match(r.errors[0].message, /stress_test mode, but the batch says "architect"/);
  });
  test("approveBatch enforces it too, and logs the refusal", () => {
    const p = built();
    const r = S.approveBatch(p, batch(p, "architect", [{ op: "add_item", kind: "requirement", item: { text: "Payments" } }]), { now: NOW, mode: "scope_cut" });
    assert.equal(r.ok, false);
    assert.equal(r.project.state.version, p.state.version);
    assert.equal(r.project.patchLog.at(-1).status, "rejected");
    assert.equal(r.project.patchLog.at(-1).errors[0].code, "mode_mismatch");
    assert.equal(r.project.patchLog.at(-1).mode, "scope_cut", "the log records the thread mode, not the label the model wrote");
  });
  test("without the option, the batch's own mode still picks the allow-list (old callers keep working)", () => {
    const p = built();
    assert.equal(S.validateBatch(p, batch(p, "stress_test", [{ op: "add_item", kind: "requirement", item: { text: "x" } }])).ok, false);
  });
});

describe("all four modes work on the same project", () => {
  test("architect -> stress test -> scope cut -> deconstruct, each as a new version", () => {
    let p = built();
    assert.equal(p.state.version, 2);

    // stress test: a contradiction, a sharper assumption, a missing question
    const st = run(p, "stress_test", [
      { op: "add_item", kind: "conflict", ref: "x", item: { text: "Video calls need a native app, but D-1 ships web first", between: ["R-3", "D-1"] } },
      { op: "update_item", id: "A-1", set: { risk: "high", howToTest: "Ask 20 tutors to pre-pay" } },
      { op: "add_item", kind: "question", ref: "q", item: { text: "Who handles no-shows?", blocking: true } },
      { op: "link", from: "q", rel: "relates_to", to: "R-2" }
    ]);
    p = ok(st);
    assert.equal(p.state.version, 3);
    assert.equal(item(p, "X-1").status, "open");
    assert.equal(item(p, "A-1").risk, "high");
    assert.equal(S.health(p.state).level, "attention");

    // scope cut: video goes later, its component is cut, a scope decision is recorded
    p = ok(run(p, "scope_cut", [
      { op: "update_item", id: "R-3", set: { priority: "could", status: "later" } },
      { op: "retire_item", id: "C-3", as: "cut", reason: "Use an external video link for v1" },
      { op: "add_item", kind: "decision", item: { text: "Launch with external video links", rationale: "Removes the riskiest component" } }
    ]));
    assert.equal(p.state.version, 4);
    assert.equal(item(p, "R-3").status, "later");
    assert.equal(item(p, "C-3").status, "cut");
    assert.equal(item(p, "D-2").status, "confirmed", "approving the decision is the confirmation");

    // deconstruct: sign-in split into parts, a sub-component attached
    p = ok(run(p, "deconstruct", [
      { op: "split_item", id: "R-1", into: [{ ref: "email", item: { text: "Email and password sign-in", priority: "must" } }, { ref: "reset", item: { text: "Password reset by email", priority: "should" } }], reason: "Too broad to build in one go" },
      { op: "add_item", kind: "component", ref: "mail", item: { name: "Mailer", role: "Sends reset emails" } },
      { op: "link", from: "mail", rel: "part_of", to: "C-1" },
      { op: "link", from: "reset", rel: "depends_on", to: "email" }
    ]));
    assert.equal(p.state.version, 5);
    assert.equal(item(p, "R-1").status, "split");
    assert.deepEqual(p.state.links.filter(l => l.rel === "part_of").map(l => [l.from, l.to]), [["R-4", "R-1"], ["R-5", "R-1"], ["C-4", "C-1"]]);

    // every patch records the mode and the thread it came from
    assert.deepEqual(p.patchLog.map(e => [e.mode, e.sourceThreadId, e.status]), [
      ["architect", "t_architect", "applied"], ["stress_test", "t_stress_test", "applied"],
      ["scope_cut", "t_scope_cut", "applied"], ["deconstruct", "t_deconstruct", "applied"]
    ]);
    assert.deepEqual(S.validateState(p.state), []);
  });
  test("each mode is held to its own job", () => {
    const p = built();
    const refused = (mode, op) => { const r = S.validateBatch(p, batch(p, mode, [op]), { mode }); assert.equal(r.ok, false, mode + " allowed " + JSON.stringify(op)); return r.errors[0]; };
    assert.match(refused("stress_test", { op: "retire_item", id: "C-3", reason: "x" }).message, /stress_test mode can't retire_item/);
    assert.match(refused("stress_test", { op: "update_item", id: "R-1", set: { priority: "should" } }).message, /can't edit a requirement/);
    assert.match(refused("scope_cut", { op: "split_item", id: "R-1", into: [{ item: { text: "a" } }, { item: { text: "b" } }] }).message, /scope_cut mode can't split_item/);
    assert.match(refused("scope_cut", { op: "update_item", id: "R-1", set: { text: "Something else" } }).message, /can only change priority\/status/);
    assert.match(refused("scope_cut", { op: "add_item", kind: "question", item: { text: "Why?" } }).message, /can't add a question/);
    assert.match(refused("deconstruct", { op: "update_item", id: "R-1", set: { priority: "could" } }).message, /deconstruct mode can't update_item/);
    assert.match(refused("deconstruct", { op: "propose_stage", to: "02_INTERROGATION", reason: "x" }).message, /deconstruct mode can't propose_stage/);
    // no mode can do a human's job
    for (const mode of S.MODES) assert.equal(refused(mode, { op: "set_stage", to: "02_INTERROGATION" }).step, 3);
  });
  test("a stress test can only edit OPEN questions and assumptions", () => {
    let p = built();
    p = ok(run(p, "architect", [{ op: "update_item", id: "Q-1", set: { answer: "No", status: "answered" } }]));
    const r = S.validateBatch(p, batch(p, "stress_test", [{ op: "update_item", id: "Q-1", set: { blocking: true } }]), { mode: "stress_test" });
    assert.match(r.errors[0].message, /only edits open questions and assumptions/);
  });
});

describe("mode prompts", () => {
  // every {"op":...} example in a prompt, parsed
  const examples = text => {
    const out = [];
    for (let i = text.indexOf('{"op"'); i >= 0; i = text.indexOf('{"op"', i + 1)) {
      let depth = 0, j = i;
      for (; j < text.length; j++) { if (text[j] === "{") depth++; else if (text[j] === "}" && --depth === 0) break; }
      out.push(JSON.parse(text.slice(i, j + 1)));
    }
    return out;
  };
  test("every op a prompt shows is one its mode may use (prompt and validator agree)", () => {
    for (const mode of S.MODES) {
      const ops = examples(C.modeRules(mode));
      assert.ok(ops.length >= 2, mode + " shows examples");
      const rules = S.MODE_RULES[mode];
      for (const op of ops) {
        assert.ok(rules.ops.includes(op.op), mode + " prompt shows " + op.op);
        if (op.op === "add_item" && rules.addKinds) assert.ok(rules.addKinds.includes(op.kind), mode + " prompt adds a " + op.kind);
      }
    }
  });
  test("each prompt names its own mode in the tag, and only its own ops", () => {
    const block = C.projectBlock({ mode: "stress_test", digest: "project: x", version: 7, stage: "02_INTERROGATION" });
    assert.match(block, /mode: stress_test\./);
    assert.match(block, /\[\[STATE_PATCH_BATCH: \{"baseVersion":7,"mode":"stress_test"/);
    assert.doesNotMatch(block, /"op":"(retire_item|split_item|propose_stage|propose_rejection)"/);
    assert.match(block, /current stage 02_INTERROGATION: find what's unknown/);
    assert.match(C.projectBlock({ mode: "nonsense", digest: "", version: 1, stage: "01_INTAKE" }), /mode: architect\./, "unknown modes fall back to architect");
    assert.equal(C.ARCHITECT_RULES, C.modeRules("architect"));
  });
  test("every mode prompt stays within the token budget of the phase 3 architect prompt", () => {
    for (const mode of S.MODES) assert.ok(C.estTokens(C.modeRules(mode)) <= 800, mode + " is " + C.estTokens(C.modeRules(mode)) + " tokens");
  });
});

describe("stage readiness hints (soft, never blocking)", () => {
  const hints = p => S.readiness(p.state).hints;
  test("intake wants a one-liner and something captured", () => {
    const p = S.createProject({ id: "p_ready", name: "Empty", now: NOW });
    assert.deepEqual(hints(p), ["no one-liner yet", "nothing captured yet: no requirements, sources or decisions"]);
    assert.equal(S.readiness(p.state).next, "02_INTERROGATION");
    assert.equal(S.readiness(built().state).ready, true);
  });
  test("each later stage asks its own question", () => {
    let p = human(built(), { op: "set_stage", to: "02_INTERROGATION" });
    assert.deepEqual(hints(p), []);
    p = ok(run(p, "stress_test", [{ op: "update_item", id: "A-1", set: { risk: "high" } }, { op: "add_item", kind: "question", item: { text: "Who pays for no-shows?", blocking: true } }]));
    assert.deepEqual(hints(p), ["1 high-risk assumption has no way to test it (A-1)", "1 blocking question open (Q-2)"]);

    p = human(p, { op: "set_stage", to: "03_DEFINITION" });
    assert.deepEqual(hints(p), ["1 blocking question open (Q-2)"], "D-1 is confirmed and the musts are in scope");

    p = human(p, { op: "set_stage", to: "05_EXECUTION_BLUEPRINT" });
    assert.deepEqual(hints(p), ["no milestones yet", "no tasks yet", "1 blocking question open (Q-2)"]);
    p = ok(run(p, "architect", [
      { op: "add_item", kind: "milestone", ref: "m", item: { name: "Beta", goal: "10 real sessions" } },
      { op: "add_item", kind: "task", ref: "t", item: { text: "Build sign-in" } },
      { op: "add_item", kind: "task", item: { text: "Write the pricing page" } },
      { op: "link", from: "t", rel: "part_of", to: "m" },
      { op: "update_item", id: "Q-2", set: { answer: "The tutor", status: "answered", blocking: false } }
    ]));
    assert.deepEqual(hints(p), ["1 task belongs to no milestone (T-2)"]);
    assert.equal(S.readiness(p.state).ready, false);

    p = human(p, { op: "set_stage", to: "06_EVOLUTION" });
    assert.deepEqual(S.readiness(p.state), { stage: "06_EVOLUTION", next: null, ready: true, hints: [] });
  });
  test("readiness never blocks: moving forward or backward works with hints open", () => {
    const p = S.createProject({ id: "p_ready", name: "Empty", now: NOW });
    const ahead = human(p, { op: "set_stage", to: "04_ARCHITECTURE" });
    assert.deepEqual(hints(ahead), ["no components yet"]);
    assert.equal(human(ahead, { op: "set_stage", to: "01_INTAKE" }).state.meta.stage, "01_INTAKE");
  });
});

describe("phase 5: timeline diff and the hand-off export", () => {
  test("diffSummary explains a version in short lines", () => {
    const a = built();
    const b = ok(run(a, "scope_cut", [
      { op: "update_item", id: "R-3", set: { priority: "could", status: "later" } },
      { op: "retire_item", id: "C-3", as: "cut", reason: "External video links" },
      { op: "add_item", kind: "decision", item: { text: "Launch with external video links" } }
    ]));
    const c = human(b, { op: "set_stage", to: "02_INTERROGATION" });
    assert.deepEqual(S.diffSummary(a.state, b.state), [
      "+ D-2 decision: Launch with external video links",
      "~ R-3 priority must → could; status in → later",
      "~ C-3 status active → cut"
    ]);
    assert.deepEqual(S.diffSummary(b.state, c.state), ["stage 01_INTAKE → 02_INTERROGATION"]);
    const d = human(c, { op: "delete_item", id: "Q-1" });
    assert.deepEqual(S.diffSummary(c.state, d.state), ["− Q-1 question deleted: Is SSO required at launch?"]);
  });
  test("TASKS.md opens with a neutral hand-off for a coding agent, then the plan", () => {
    let p = ok(run(built(), "architect", [
      { op: "add_item", kind: "constraint", item: { text: "Budget under 50 EUR a month" } },
      { op: "update_item", id: "Q-1", set: { blocking: true } },
      { op: "add_item", kind: "milestone", ref: "m", item: { name: "Beta" } },
      { op: "add_item", kind: "task", ref: "t", item: { text: "Build sign-in" } },
      { op: "link", from: "t", rel: "part_of", to: "m" }
    ]));
    const md = S.exportMarkdown(p.state)["TASKS.md"];
    assert.match(md, /# Tasks — Tutor app\n\n## Hand-off\n\nThis is the execution plan for a coding agent\./);
    assert.match(md, /- Project: Pairs students with tutors\n- Stage: 01_INTAKE · version 3\n/);
    assert.match(md, /Confirmed decisions are fixed\. If a task would contradict one, stop and ask/);
    assert.match(md, /### Constraints\n\n- K-1 Budget under 50 EUR a month\n\n### Blocking questions\n\n- Q-1 Is SSO required at launch\?\n\n## Plan\n\n### M-1 Beta\n\n- \[ \] T-1 Build sign-in\n$/);
    assert.equal(md, S.exportMarkdown(JSON.parse(JSON.stringify(p.state)))["TASKS.md"]);
  });
});
