// tests for null_state.js. run:  node --test tests
// every test uses a fixed clock, so results never depend on when they run.
"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const S = require("../null_state.js");

const NOW = "2026-11-25T12:00:00.000Z";
const LATER = "2026-12-01T09:30:00.000Z";
const fresh = () => S.createProject({ id: "p_test", name: "Tutor app", oneLiner: "Pairs students with tutors", now: NOW });
// propose + approve everything (what a click on "approve all" does)
const ai = (project, ops, mode = "architect", opts = {}) =>
  S.approveBatch(project, Object.assign({ baseVersion: project.state.version, mode, ops }, opts.batch || {}), Object.assign({ now: NOW }, opts));
const human = (project, action) => S.applyHuman(project, action, { now: NOW });
const check = (project, ops, mode = "architect", extra = {}) => S.validateBatch(project, Object.assign({ baseVersion: project.state.version, mode, ops }, extra));
const ok = r => { assert.equal(r.ok, true, JSON.stringify(r.errors)); return r.project; };
const codes = r => r.errors.map(e => e.code);
const steps = r => [...new Set(r.errors.map(e => e.step))];
const item = (p, id) => p.state.items.find(x => x.id === id);
const addQ = (text, extra) => ({ op: "add_item", kind: "question", item: Object.assign({ text }, extra) });

// a small project used by several tests
function seeded() {
  let p = fresh();
  p = ok(ai(p, [
    { op: "add_item", kind: "decision", ref: "web", item: { text: "Ship as a web app first", rationale: "Fastest path to users" } },
    { op: "add_item", kind: "requirement", ref: "login", item: { text: "Students can sign in", priority: "must" } },
    { op: "add_item", kind: "component", ref: "auth", item: { name: "Auth service", role: "Issues sessions" } },
    { op: "add_item", kind: "component", ref: "api", item: { name: "API", role: "Serves the app" } },
    { op: "link", from: "api", rel: "depends_on", to: "auth" },
    { op: "add_item", kind: "assumption", item: { text: "Tutors will pay a monthly fee", risk: "high" } },
    addQ("Is SSO required at launch?", { blocking: true })
  ]));
  return p; // v2: D-1, R-1, C-1 (auth), C-2 (api), A-1, Q-1
}

describe("project basics", () => {
  test("createProject starts at v1 in 01_INTAKE with one snapshot", () => {
    const p = fresh();
    assert.equal(p.state.version, 1);
    assert.equal(p.state.meta.stage, "01_INTAKE");
    assert.equal(p.versions.length, 1);
    assert.deepEqual(S.validateState(p.state), []);
  });
  test("approved ops get real ids, refs are replaced, provenance is recorded", () => {
    const r = ai(fresh(), [
      { op: "add_item", kind: "component", ref: "auth", item: { name: "Auth" } },
      { op: "add_item", kind: "component", ref: "api", item: { name: "API" } },
      { op: "link", from: "api", rel: "depends_on", to: "auth" }
    ], "architect", { sourceThreadId: "t_kickoff", sourceMessageId: "m_4" });
    const p = ok(r);
    assert.deepEqual(r.ids, { auth: "C-1", api: "C-2" });
    assert.deepEqual(p.state.links, [{ from: "C-2", rel: "depends_on", to: "C-1" }]);
    assert.deepEqual(item(p, "C-1").origin, { threadId: "t_kickoff", messageId: "m_4" });
    assert.equal(p.patchLog[0].sourceThreadId, "t_kickoff");
    assert.equal(p.state.version, 2);
  });
  test("the input project is never mutated", () => {
    const p = seeded();
    const before = JSON.stringify(p);
    ai(p, [addQ("Who pays for hosting?")]);
    S.restoreVersion(p, 1, { now: NOW });
    assert.equal(JSON.stringify(p), before);
  });
  test("an AI-proposed decision lands confirmed once approved (ticking it is the confirmation)", () => {
    const p = seeded();
    assert.equal(item(p, "D-1").status, "confirmed");
    assert.equal(item(p, "D-1").confirmedIn, 2);
  });
});

describe("step 1: parse", () => {
  test("reads one tag out of a normal reply, braces inside strings included", () => {
    const reply = 'here is the plan.\n[[STATE_PATCH_BATCH: {"baseVersion":1,"mode":"architect","ops":[{"op":"add_item","kind":"question","item":{"text":"Is {curly} ok?"}}]}]]\nthat is all.';
    const { batch } = S.parseBatch(reply);
    assert.equal(batch.ops[0].item.text, "Is {curly} ok?");
  });
  test("two tags, an unclosed tag and broken json are rejected", () => {
    const one = '[[STATE_PATCH_BATCH: {"baseVersion":1,"ops":[]}]]';
    assert.match(S.parseBatch(one + one).error, /only one/);
    assert.match(S.parseBatch('[[STATE_PATCH_BATCH: {"baseVersion":1,').error, /isn't closed/);
    assert.match(S.validateBatch(fresh(), "[[STATE_PATCH_BATCH: {nope nope}]]").errors[0].message, /didn't parse/);
  });
  test("lenient json: trailing commas and unquoted keys are repaired", () => {
    const { batch } = S.parseBatch('[[STATE_PATCH_BATCH: {baseVersion: 1, mode: "architect", ops: [{op: "add_item", kind: "question", item: {text: "Why?"},},],}]]');
    assert.equal(batch.ops.length, 1);
  });
  test("batch-level problems: missing mode, unknown field, empty ops, too many ops", () => {
    assert.deepEqual(codes(S.validateBatch(fresh(), { baseVersion: 1, ops: [addQ("x?")] })), ["mode"]);
    assert.ok(codes(S.validateBatch(fresh(), { baseVersion: 1, mode: "architect", ops: [addQ("x?")], hack: 1 })).includes("unknown_field"));
    assert.ok(codes(check(fresh(), [])).includes("ops"));
    assert.ok(codes(check(fresh(), Array.from({ length: 41 }, (_, i) => addQ("Q" + i + "?")))).includes("ops"));
  });
});

describe("step 2: schema", () => {
  const p = fresh();
  const bad = (op, re) => { const r = check(p, [op]); assert.equal(r.ok, false); assert.match(r.errors.map(e => e.message).join(" | "), re); };
  test("unknown op, unknown op field, unknown kind", () => {
    bad({ op: "teleport" }, /unknown op/);
    bad({ op: "add_item", kind: "question", item: { text: "x" }, color: "red" }, /doesn't take "color"/);
    bad({ op: "add_item", kind: "vibe", item: { text: "x" } }, /unknown kind/);
  });
  test("unknown item field, missing required field, bad enum, wrong type", () => {
    bad({ op: "add_item", kind: "question", item: { text: "x", mood: "sad" } }, /unknown field "mood"/);
    bad({ op: "add_item", kind: "component", item: { role: "no name" } }, /needs name/);
    bad({ op: "add_item", kind: "requirement", item: { text: "x", priority: "urgent" } }, /priority must be one of/);
    bad({ op: "add_item", kind: "question", item: { text: "x", blocking: "yes" } }, /true or false/);
  });
  test("length caps, markdown headings and nested tags are refused", () => {
    bad(addQ("x".repeat(501)), /too long/);
    bad(addQ("fine\n## Heading"), /markdown headings/);
    bad(addQ("sneaky [[STATE_PATCH_BATCH: {}]]"), /\[\[ \]\]/);
  });
  test("bad refs and bad relations", () => {
    bad({ op: "add_item", kind: "question", ref: "Q-9", item: { text: "x" } }, /ref must be/);
    bad({ op: "link", from: "C-1", rel: "loves", to: "C-2" }, /rel must be one of/);
    bad({ op: "propose_stage", to: "07_PROFIT", reason: "x" }, /stage must be one of/);
  });
});

describe("step 3: permissions", () => {
  test("a human-only op rejects the whole batch, valid ops included", () => {
    const p = seeded();
    for (const name of ["confirm_decision", "resolve_conflict", "set_stage", "delete_item", "restore_version", "edit_item"]) {
      const r = ai(p, [addQ("Fine question?"), { op: name, id: "D-1", to: "03_DEFINITION", resolution: "x", set: {} }]);
      assert.equal(r.ok, false, name);
      assert.ok(codes(r).includes("human_only"), name);
      assert.equal(r.project.state.version, p.state.version, name + " applied something");
    }
  });
  test("the AI can't set status on a new item or touch human-only statuses", () => {
    const p = seeded();
    assert.equal(check(p, [{ op: "add_item", kind: "question", item: { text: "x?", status: "answered" } }]).ok, false);
    const r = check(p, [{ op: "update_item", id: "D-1", set: { text: "Ship as a desktop app" } }]);
    assert.match(r.errors[0].message, /confirmed decision: propose a new decision that supersedes it/);
    const withConflict = ok(ai(p, [{ op: "add_item", kind: "conflict", item: { text: "Web-first clashes with offline tutoring", between: ["D-1", "R-1"] } }]));
    assert.equal(check(withConflict, [{ op: "update_item", id: "X-1", set: { status: "resolved" } }]).ok, false);
    assert.equal(check(withConflict, [{ op: "retire_item", id: "D-1", reason: "x" }]).ok, false);
  });
  test("the AI can't use update_item to retire something", () => {
    const r = check(seeded(), [{ op: "update_item", id: "R-1", set: { status: "cut" } }]);
    assert.match(r.errors[0].message, /use retire_item/);
  });
  test("mode allow-lists are enforced in code", () => {
    const p = seeded();
    const no = (ops, mode) => { const r = check(p, ops, mode); assert.equal(r.ok, false, mode + " " + JSON.stringify(ops)); assert.ok(steps(r).includes(3)); };
    const yes = (ops, mode) => assert.equal(check(p, ops, mode).ok, true, mode + " " + JSON.stringify(check(p, ops, mode).errors));
    // stress test: questions, assumptions, conflicts, risks, links; edits only open questions/assumptions
    yes([addQ("What if tutors churn?"), { op: "add_item", kind: "risk", item: { text: "Low tutor supply", severity: "high" } }], "stress_test");
    no([{ op: "add_item", kind: "requirement", item: { text: "x" } }], "stress_test");
    no([{ op: "update_item", id: "R-1", set: { priority: "should" } }], "stress_test");
    no([{ op: "propose_rejection", id: "D-1", reason: "x" }], "stress_test");
    yes([{ op: "update_item", id: "A-1", set: { risk: "medium" } }], "stress_test");
    // scope cut: retire, priority/status edits, proposed decisions
    yes([{ op: "update_item", id: "R-1", set: { priority: "should" } }, { op: "retire_item", id: "C-1", reason: "Use a hosted provider" }], "scope_cut");
    no([{ op: "update_item", id: "R-1", set: { text: "Something else" } }], "scope_cut");
    no([{ op: "add_item", kind: "component", item: { name: "Billing" } }], "scope_cut");
    // deconstruct: add, link, split only
    yes([{ op: "split_item", id: "R-1", into: [{ item: { text: "Email sign-in" } }, { item: { text: "Password reset" } }] }], "deconstruct");
    no([{ op: "retire_item", id: "R-1", reason: "x" }], "deconstruct");
  });
});

describe("step 4: references", () => {
  const p = seeded();
  test("unknown ids and refs used before they are defined", () => {
    assert.match(check(p, [{ op: "link", from: "C-1", rel: "depends_on", to: "C-99" }]).errors[0].message, /C-99 doesn't exist/);
    const r = check(p, [{ op: "link", from: "x", rel: "depends_on", to: "C-1" }, { op: "add_item", kind: "component", ref: "x", item: { name: "Cache" } }]);
    assert.match(r.errors[0].message, /isn't defined earlier/);
  });
  test("links follow kind rules and can't point at retired items", () => {
    assert.match(check(p, [{ op: "link", from: "R-1", rel: "supersedes", to: "D-1" }]).errors[0].message, /one decision to another/);
    assert.match(check(p, [{ op: "link", from: "C-1", rel: "part_of", to: "R-1" }]).errors[0].message, /same kind/);
    const retired = ok(ai(p, [{ op: "retire_item", id: "C-1", reason: "Hosted auth" }]));
    assert.match(check(retired, [{ op: "link", from: "C-2", rel: "relates_to", to: "C-1" }]).errors[0].message, /retired/);
  });
  test("decision actions check the current status", () => {
    const rejected = ok(ai(p, [{ op: "propose_rejection", id: "D-1", reason: "Mobile first instead" }]));
    assert.equal(item(rejected, "D-1").status, "rejected");
    assert.match(check(rejected, [{ op: "propose_rejection", id: "D-1", reason: "again" }]).errors[0].message, /is rejected/);
  });
});

describe("step 5: duplicates", () => {
  const p = seeded();
  test("the exact same op twice", () => {
    const r = check(p, [addQ("Who pays?"), addQ("Who pays?")]);
    assert.ok(codes(r).includes("duplicate_op"));
  });
  test("an item that already exists (normalized text)", () => {
    const r = check(p, [addQ("is SSO required at launch")]);
    assert.match(r.errors[0].message, /already exists: Q-1/);
    // retired items don't count as duplicates
    const retired = ok(ai(p, [{ op: "retire_item", id: "Q-1", reason: "Answered elsewhere" }]));
    assert.equal(check(retired, [addQ("Is SSO required at launch?")]).ok, true);
  });
  test("two ops changing the same field of the same item", () => {
    const r = check(p, [{ op: "update_item", id: "A-1", set: { risk: "low" } }, { op: "update_item", id: "A-1", set: { risk: "medium" } }]);
    assert.ok(codes(r).includes("same_field"));
    const r2 = check(p, [{ op: "update_item", id: "Q-1", set: { status: "answered" } }, { op: "retire_item", id: "Q-1", reason: "x" }]);
    assert.ok(codes(r2).includes("same_field"));
  });
  test("refs defined twice and links that already exist", () => {
    assert.ok(codes(check(p, [addQ("A?", {}), { op: "add_item", kind: "question", ref: "q", item: { text: "B?" } }, { op: "add_item", kind: "question", ref: "q", item: { text: "C?" } }])).includes("dup_ref"));
    assert.ok(codes(check(p, [{ op: "link", from: "C-2", rel: "depends_on", to: "C-1" }])).includes("duplicate"));
  });
});

describe("step 6: circular dependencies", () => {
  test("a loop inside one batch", () => {
    const r = check(fresh(), [
      { op: "add_item", kind: "component", ref: "a", item: { name: "A" } },
      { op: "add_item", kind: "component", ref: "b", item: { name: "B" } },
      { op: "link", from: "a", rel: "depends_on", to: "b" },
      { op: "link", from: "b", rel: "depends_on", to: "a" }
    ]);
    assert.equal(r.ok, false);
    assert.match(r.errors[0].message, /depends_on would form a loop: (a -> b -> a|b -> a -> b)/);
  });
  test("a loop closed against existing links (3 items)", () => {
    let p = ok(ai(fresh(), [
      { op: "add_item", kind: "task", ref: "a", item: { text: "Design schema" } },
      { op: "add_item", kind: "task", ref: "b", item: { text: "Build API" } },
      { op: "add_item", kind: "task", ref: "c", item: { text: "Build UI" } },
      { op: "link", from: "b", rel: "depends_on", to: "a" },
      { op: "link", from: "c", rel: "depends_on", to: "b" }
    ]));
    const r = check(p, [{ op: "link", from: "T-1", rel: "depends_on", to: "T-3" }]);
    assert.equal(r.ok, false);
    assert.deepEqual(steps(r), [6]);
  });
  test("part_of loops are caught too, a diamond is fine", () => {
    let p = ok(ai(fresh(), [
      { op: "add_item", kind: "milestone", ref: "m1", item: { name: "MVP" } },
      { op: "add_item", kind: "milestone", ref: "m2", item: { name: "Beta" } },
      { op: "link", from: "m2", rel: "part_of", to: "m1" }
    ]));
    assert.equal(check(p, [{ op: "link", from: "M-1", rel: "part_of", to: "M-2" }]).ok, false);
    const diamond = check(fresh(), ["a", "b", "c", "d"].map(r => ({ op: "add_item", kind: "task", ref: r, item: { text: "Task " + r } })).concat([
      { op: "link", from: "b", rel: "depends_on", to: "a" }, { op: "link", from: "c", rel: "depends_on", to: "a" },
      { op: "link", from: "d", rel: "depends_on", to: "b" }, { op: "link", from: "d", rel: "depends_on", to: "c" }]));
    assert.equal(diamond.ok, true, JSON.stringify(diamond.errors));
  });
});

describe("step 7: baseVersion concurrency guard", () => {
  test("a batch from the future is rejected", () => {
    const r = S.validateBatch(seeded(), { baseVersion: 9, mode: "architect", ops: [addQ("x?")] });
    assert.equal(r.status, "rejected");
    assert.deepEqual(steps(r), [7]);
  });
  test("stale when an item it touches changed since baseVersion", () => {
    const p = seeded();                                                     // v2
    const moved = ok(ai(p, [{ op: "update_item", id: "A-1", set: { risk: "medium" } }]));   // v3 changes A-1
    const r = S.approveBatch(moved, { baseVersion: 2, mode: "architect", ops: [{ op: "update_item", id: "A-1", set: { howToTest: "Survey 20 tutors" } }] }, { now: NOW });
    assert.equal(r.status, "stale");
    assert.match(r.errors[0].message, /changed since v2: A-1/);
    assert.equal(r.project.state.version, 3);
    assert.equal(r.project.patchLog[r.project.patchLog.length - 1].status, "stale");
  });
  test("rebased when it touches nothing that changed", () => {
    const moved = ok(ai(seeded(), [{ op: "update_item", id: "A-1", set: { risk: "medium" } }]));
    const r = S.approveBatch(moved, { baseVersion: 2, mode: "architect", ops: [{ op: "update_item", id: "Q-1", set: { answer: "Not at launch" } }] }, { now: NOW });
    assert.equal(r.ok, true);
    assert.equal(r.rebased, true);
    assert.equal(r.project.state.version, 4);
  });
  test("stage changes are tracked for rebase too", () => {
    const moved = ok(human(seeded(), { op: "set_stage", to: "02_INTERROGATION" }));
    const r = S.validateBatch(moved, { baseVersion: 2, mode: "architect", ops: [{ op: "propose_stage", to: "03_DEFINITION", reason: "Questions answered" }] });
    assert.equal(r.status, "stale");
  });
  test("stale when baseVersion is older than the kept history", () => {
    let p = fresh();
    for (let i = 0; i < 31; i++) p = ok(ai(p, [addQ("Question number " + i + "?")]));
    const r = S.validateBatch(p, { baseVersion: 1, mode: "architect", ops: [addQ("Late question?")] });
    assert.equal(r.status, "stale");
    assert.match(r.errors[0].message, /older than the kept history/);
  });
});

describe("step 8 + approval card", () => {
  test("Q2: low-risk additive ops are pre-ticked, consequential ones are not", () => {
    const p = seeded();
    const r = check(p, [
      addQ("Who pays?"),
      { op: "add_item", kind: "assumption", item: { text: "Parents book sessions" } },
      { op: "add_item", kind: "task", item: { text: "Draft onboarding" } },
      { op: "add_item", kind: "decision", ref: "d2", item: { text: "Ship as a mobile app first" } },
      { op: "link", from: "d2", rel: "supersedes", to: "D-1" },
      { op: "add_item", kind: "constraint", item: { text: "Budget under $50 a month" } },
      { op: "add_item", kind: "conflict", item: { text: "Mobile-first contradicts R-1 web login", between: ["d2", "R-1"] } },
      { op: "propose_rejection", id: "D-1", reason: "x" },
      { op: "propose_stage", to: "02_INTERROGATION", reason: "Enough intake" }
    ]);
    // propose_rejection + supersedes both change D-1's status: the batch is refused (D-1 is already superseded by then)
    assert.equal(r.ok, false);
    assert.match(r.errors[0].message, /D-1 is superseded: can't reject it/);
    const okBatch = check(p, [
      addQ("Who pays?"),
      { op: "add_item", kind: "assumption", item: { text: "Parents book sessions" } },
      { op: "add_item", kind: "task", item: { text: "Draft onboarding" } },
      { op: "add_item", kind: "decision", ref: "d2", item: { text: "Ship as a mobile app first" } },
      { op: "link", from: "d2", rel: "supersedes", to: "D-1" },
      { op: "add_item", kind: "constraint", item: { text: "Budget under $50 a month" } },
      { op: "add_item", kind: "conflict", item: { text: "Mobile-first contradicts R-1 web login", between: ["d2", "R-1"] } },
      { op: "propose_stage", to: "02_INTERROGATION", reason: "Enough intake" }
    ]);
    assert.equal(okBatch.ok, true, JSON.stringify(okBatch.errors));
    assert.deepEqual(okBatch.ops.map(o => [o.label, o.preTicked]), [
      ["add_question", true], ["add_assumption", true], ["upsert_task", true], ["confirm_decision", false],
      ["supersede_decision", false], ["add_constraint", false], ["record_conflict", false], ["propose_stage", false]
    ]);
    assert.deepEqual(okBatch.ops[4].describe, { before: "—", after: "new decision (d2) supersedes D-1 “Ship as a web app first”" });
  });
  test("partial approval: ops that need an unticked op are unticked automatically", () => {
    const p = seeded();
    const batch = { baseVersion: 2, mode: "architect", ops: [
      { op: "add_item", kind: "component", ref: "cache", item: { name: "Cache" } },   // 0: left unticked
      { op: "link", from: "C-2", rel: "depends_on", to: "cache" },                      // 1: needs 0
      addQ("How long do sessions last?")                                               // 2
    ] };
    const r = S.approveBatch(p, batch, { now: NOW, approved: [1, 2] });
    assert.equal(r.status, "partial");
    assert.deepEqual(r.unticked.map(u => u.index), [1]);
    assert.match(r.unticked[0].reason, /needs op 1 \(cache\)/);
    assert.equal(r.project.state.items.filter(x => x.kind === "component").length, 2);
    assert.ok(item(r.project, "Q-2"));
  });
  test("atomic: if the approved subset is invalid on its own, nothing is applied", () => {
    const p = seeded();   // has C-2 depends_on C-1
    const batch = { baseVersion: 2, mode: "architect", ops: [
      { op: "unlink", from: "C-2", rel: "depends_on", to: "C-1" },
      { op: "link", from: "C-2", rel: "depends_on", to: "C-1" },
      addQ("Does this apply?")
    ] };
    assert.equal(S.validateBatch(p, batch).ok, true);
    const r = S.approveBatch(p, batch, { now: NOW, approved: [1, 2] });
    assert.equal(r.ok, false);
    assert.equal(r.status, "rejected");
    assert.equal(r.errors[0].index, 1);
    assert.equal(r.project.state.version, 2);
    assert.equal(r.project.state.items.some(x => x.text === "Does this apply?"), false);
    assert.equal(r.project.patchLog[r.project.patchLog.length - 1].status, "rejected");
  });
  test("approving nothing declines the batch: logged, no new version", () => {
    const r = S.approveBatch(seeded(), { baseVersion: 2, mode: "architect", ops: [addQ("x?")] }, { now: NOW, approved: [] });
    assert.equal(r.status, "declined");
    assert.equal(r.project.state.version, 2);
    assert.equal(r.project.patchLog.length, 2);
  });
  test("supersedes marks the old decision superseded and keeps it in history", () => {
    const p = ok(ai(seeded(), [
      { op: "add_item", kind: "decision", ref: "mob", item: { text: "Ship as a mobile app first", rationale: "Tutors live on phones" } },
      { op: "link", from: "mob", rel: "supersedes", to: "D-1" }
    ]));
    assert.equal(item(p, "D-1").status, "superseded");
    assert.equal(item(p, "D-1").statusNote, "superseded by D-2");
    assert.equal(item(p, "D-2").status, "confirmed");
  });
});

describe("human actions", () => {
  test("confirm, reopen and reject a manually added decision", () => {
    let p = ok(human(seeded(), { op: "add_item", kind: "decision", item: { text: "Use Postgres", status: "proposed" } }));
    assert.equal(item(p, "D-2").status, "proposed");
    p = ok(human(p, { op: "confirm_decision", id: "D-2" }));
    assert.equal(item(p, "D-2").confirmedIn, p.state.version);
    p = ok(human(p, { op: "reopen_decision", id: "D-2", reason: "Cost unclear" }));
    assert.equal(item(p, "D-2").status, "proposed");
    assert.equal(human(p, { op: "reopen_decision", id: "D-2" }).ok, false);
  });
  test("resolve a conflict, set the stage, delete an item with its links", () => {
    let p = ok(ai(seeded(), [{ op: "add_item", kind: "conflict", item: { text: "Clash", between: ["D-1", "R-1"] } }]));
    p = ok(human(p, { op: "resolve_conflict", id: "X-1", resolution: "Web app keeps login" }));
    assert.equal(item(p, "X-1").status, "resolved");
    p = ok(human(p, { op: "set_stage", to: "03_DEFINITION" }));
    assert.equal(p.state.meta.stage, "03_DEFINITION");
    p = ok(human(p, { op: "delete_item", id: "C-1" }));
    assert.equal(item(p, "C-1"), undefined);
    assert.deepEqual(p.state.links, []);
    assert.deepEqual(S.validateState(p.state), []);
  });
  test("a human may edit a confirmed decision's text but not its status by edit", () => {
    const p = seeded();
    assert.equal(human(p, { op: "edit_item", id: "D-1", set: { text: "Ship as a web app first (PWA)" } }).ok, true);
    assert.equal(human(p, { op: "edit_item", id: "D-1", set: { status: "rejected" } }).ok, false);
  });
});

describe("forward-only undo", () => {
  function tenVersions() {
    let p = fresh();
    for (let i = 2; i <= 10; i++) p = ok(ai(p, [addQ("Question for v" + i + "?")]));
    return p;
  }
  test("restoring v7 at v10 creates v11 equal to v7; v8-v10 stay in history", () => {
    const p = tenVersions();
    assert.equal(p.state.version, 10);
    const v7 = p.versions.find(v => v.version === 7).state;
    const r = S.restoreVersion(p, 7, { now: LATER });
    assert.equal(r.ok, true);
    assert.equal(r.version, 11);
    const s = r.project.state;
    assert.deepEqual(s.items, v7.items);
    assert.deepEqual(s.links, v7.links);
    assert.deepEqual(s.meta, v7.meta);
    assert.deepEqual(r.project.versions.map(v => v.version).slice(-4), [8, 9, 10, 11]);
    assert.equal(r.project.versions[r.project.versions.length - 1].note, "restored from v7");
    assert.deepEqual(r.project.versions[r.project.versions.length - 1].changed, ["Q-7", "Q-8", "Q-9"]);
  });
  test("ids are never reused after a restore", () => {
    const r = S.restoreVersion(tenVersions(), 7, { now: LATER });
    const p = ok(ai(r.project, [addQ("A brand new question?")]));
    assert.ok(item(p, "Q-10"), "next question should be Q-10, not Q-7");
  });
  test("undo restores the previous version, and you can undo the undo", () => {
    const p = tenVersions();
    const u = S.undo(p, { now: NOW });
    assert.equal(u.version, 11);
    assert.equal(u.project.state.items.length, 8);
    const back = S.undo(u.project, { now: NOW });
    assert.equal(back.project.state.items.length, 9);
    assert.equal(back.version, 12);
  });
  test("only the last 30 versions are kept; older ones can't be restored", () => {
    let p = fresh();
    for (let i = 0; i < 34; i++) p = ok(ai(p, [addQ("Question " + i + "?")]));
    assert.equal(p.state.version, 35);
    assert.equal(p.versions.length, 30);
    assert.equal(p.versions[0].version, 6);
    assert.match(S.restoreVersion(p, 5, { now: NOW }).error, /no longer kept/);
    assert.equal(S.restoreVersion(p, 6, { now: NOW }).ok, true);
    assert.equal(S.restoreVersion(p, 35, { now: NOW }).ok, false);
  });
});

describe("structural conflicts and health", () => {
  test("an empty project is healthy", () => {
    assert.equal(S.health(fresh().state).level, "healthy");
  });
  test("a blocking question or high-risk assumption means attention", () => {
    const h = S.health(seeded().state);
    assert.equal(h.level, "attention");
    assert.deepEqual(h.counts, { openConflicts: 0, structural: 0, blockingQuestions: 1, highRiskAssumptions: 1 });
    assert.equal(h.symbol, "◐");
  });
  test("structural conflicts are found by code", () => {
    let p = ok(ai(seeded(), [
      { op: "update_item", id: "Q-1", set: { status: "answered", answer: "No" } },
      { op: "add_item", kind: "milestone", ref: "m", item: { name: "Beta" } },
      { op: "add_item", kind: "task", ref: "t", item: { text: "Invite testers" } },
      { op: "link", from: "t", rel: "part_of", to: "m" }
    ]));
    p = ok(ai(p, [{ op: "retire_item", id: "M-1", reason: "No beta" }, { op: "retire_item", id: "C-1", reason: "Hosted auth" }], "scope_cut"));
    p = ok(human(p, { op: "edit_item", id: "R-1", set: { status: "cut" } }));
    const c = S.findConflicts(p.state).map(x => x.code).sort();
    assert.deepEqual(c, ["answered_but_blocking", "depends_on_retired", "must_but_cut", "task_in_cut_milestone"]);
  });
  test("a confirmed decision depending on a retired item puts the project at risk", () => {
    let p = ok(ai(seeded(), [{ op: "link", from: "D-1", rel: "depends_on", to: "C-1" }]));
    p = ok(ai(p, [{ op: "retire_item", id: "C-1", reason: "Hosted auth" }], "scope_cut"));
    const h = S.health(p.state);
    assert.equal(h.level, "at_risk");
    assert.match(h.reasons.join(" "), /D-1 depends on C-1, which is cut/);
  });
  test("3 open conflicts, or 5 blocking questions from 03_DEFINITION on, mean at risk", () => {
    const three = ok(ai(seeded(), [1, 2, 3].map(n => ({ op: "add_item", kind: "conflict", item: { text: "Clash " + n, between: ["D-1", "R-1"] } }))));
    assert.equal(S.health(three.state).level, "at_risk");
    let p = ok(ai(fresh(), [1, 2, 3, 4, 5].map(n => addQ("Blocker " + n + "?", { blocking: true }))));
    assert.equal(S.health(p.state).level, "attention");
    p = ok(human(p, { op: "set_stage", to: "03_DEFINITION" }));
    assert.equal(S.health(p.state).level, "at_risk");
  });
});

describe("deterministic exports", () => {
  function rich() {
    let p = seeded();
    p = ok(ai(p, [
      { op: "add_item", kind: "milestone", ref: "mvp", item: { name: "MVP", goal: "First paying tutor" } },
      { op: "add_item", kind: "task", ref: "t1", item: { text: "Set up auth provider" } },
      { op: "add_item", kind: "task", ref: "t2", item: { text: "Build booking API" } },
      { op: "add_item", kind: "task", ref: "t0", item: { text: "Write landing page" } },
      { op: "link", from: "t1", rel: "part_of", to: "mvp" },
      { op: "link", from: "t2", rel: "part_of", to: "mvp" },
      { op: "link", from: "t0", rel: "part_of", to: "mvp" },
      { op: "link", from: "t0", rel: "depends_on", to: "t2" },
      { op: "add_item", kind: "decision", ref: "mob", item: { text: "Ship as a PWA", rationale: "One codebase" } },
      { op: "link", from: "mob", rel: "supersedes", to: "D-1" }
    ], "architect", { sourceThreadId: "t_plan" }));
    return p;
  }
  test("the same state always gives byte-identical files", () => {
    const p = rich();
    const a = S.exportMarkdown(p.state), b = S.exportMarkdown(JSON.parse(JSON.stringify(p.state)));
    assert.deepEqual(Object.keys(a), ["PROJECT_BLUEPRINT.md", "TASKS.md", "DECISION_LOG.md"]);
    for (const f of Object.keys(a)) assert.equal(a[f], b[f], f);
  });
  test("item order, key order and the clock don't change the bytes", () => {
    const p = rich();
    const shuffled = JSON.parse(JSON.stringify(p.state));
    shuffled.items.reverse(); shuffled.links.reverse();
    shuffled.items = shuffled.items.map(it => Object.fromEntries(Object.entries(it).reverse()));
    shuffled.updatedAt = LATER;
    const a = S.exportMarkdown(p.state), b = S.exportMarkdown(shuffled);
    for (const f of Object.keys(a)) assert.equal(a[f], b[f], f);
    assert.equal(S.serializeState(p.state), S.serializeState(Object.assign({}, p.state, { items: p.state.items })));
    assert.ok(!/2026-/.test(Object.values(a).join("")), "no timestamps in exports");
  });
  test("front-matter, generated note and the documents' content", () => {
    const md = S.exportMarkdown(rich().state);
    assert.match(md["PROJECT_BLUEPRINT.md"], /^---\nproject: "Tutor app"\nproject_id: "p_test"\ndocument: PROJECT_BLUEPRINT\nversion: 3\nstage: 01_INTAKE\n---\n\n> Generated by NULL/);
    assert.match(md["PROJECT_BLUEPRINT.md"], /- R-1 \[must\] Students can sign in/);
    assert.match(md["PROJECT_BLUEPRINT.md"], /- Q-1 \*\*\(blocking\)\*\* Is SSO required at launch\?/);
    // tasks in dependency order: T-3 (landing page) depends on T-2, ties by id
    assert.match(md["TASKS.md"], /\n### M-1 MVP\n\nFirst paying tutor\n\n- \[ \] T-1 Set up auth provider\n- \[ \] T-2 Build booking API\n- \[ \] T-3 Write landing page \(depends on T-2\)\n/);
    assert.match(md["DECISION_LOG.md"], /## D-1 — Ship as a web app first\n\n- Status: superseded\n- Confirmed in: v2\n- Rationale: Fastest path to users\n- Superseded by: D-2\n- Note: superseded by D-2\n- Recorded in: v2 · manual/);
    assert.match(md["DECISION_LOG.md"], /## D-2 — Ship as a PWA\n\n- Status: confirmed\n- Confirmed in: v3\n- Rationale: One codebase\n- Supersedes: D-1\n- Recorded in: v3 · thread t_plan/);
    for (const f of Object.values(md)) assert.ok(f.endsWith("\n") && !f.endsWith("\n\n"));
  });
});

describe("digest and state checks", () => {
  test("the digest lists urgent things first and respects its budget", () => {
    const p = seeded();
    const d = S.digest(p.state);
    assert.match(d, /^project: Tutor app - Pairs students with tutors\nversion: 2 · stage: 01_INTAKE · health: attention\n/);
    assert.ok(d.indexOf("blocking questions:") < d.indexOf("confirmed decisions:"));
    assert.match(d, /- C-2: API \(depends_on C-1\)/);
    let big = fresh();
    big = ok(ai(big, Array.from({ length: 40 }, (_, i) => addQ("Question number " + i + " about the pricing model and the refund flow?"))));
    const small = S.digest(big.state, { maxTokens: 200 });
    assert.ok(small.length <= 200 * 3.3 + 80);
    assert.match(small, /\(\+\d+ more items not shown; ask for them by id\)$/);
  });
  test("validateState flags a corrupted file", () => {
    const s = JSON.parse(JSON.stringify(seeded().state));
    s.items.push(Object.assign({}, s.items[0]));
    s.links.push({ from: "C-2", rel: "depends_on", to: "C-404" });
    s.links.push({ from: "C-1", rel: "depends_on", to: "C-2" });
    const problems = S.validateState(s).join(" | ");
    assert.match(problems, /duplicate id D-1/);
    assert.match(problems, /missing item/);
    assert.match(problems, /depends_on cycle/);
  });
});
