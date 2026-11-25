// ================================================================
//  the "Load Sample Project" project (step W5): built through the real engine (null_state.js), so it is
//  valid by construction, with fixed timestamps so every build gives the same bytes.
//  a finished-looking project for newcomers: stage 03, a confirmed decision, a conflict, a blocking question,
//  a milestone with tasks, a short kickoff thread and a history to browse.
// ================================================================
"use strict";
const S = require("../null_state.js");

const SAMPLE_ID = "p_sample_tutor";
const T = n => new Date(Date.UTC(2026, 0, 12, 9, n)).toISOString();   // fixed clock: one minute per step

function sampleProject() {
  let p = S.createProject({ id: SAMPLE_ID, name: "Tutor marketplace (sample)", oneLiner: "Pairs students with vetted tutors for paid 1:1 sessions", now: T(0) });
  const step = (mode, ops, n, summary, approved) => {
    const r = S.approveBatch(p, { baseVersion: p.state.version, mode, summary, ops }, { now: T(n), approved, sourceThreadId: "sample_kickoff", sourceMessageId: "m_" + n });
    if (!r.ok) throw new Error("sample step " + n + " failed: " + JSON.stringify(r.errors));
    p = r.project;
  };
  step("architect", [
    { op: "add_item", kind: "requirement", ref: "book", item: { text: "Students can book a tutor for a time slot", priority: "must" } },
    { op: "add_item", kind: "requirement", ref: "pay", item: { text: "Students pay for a session up front", priority: "must" } },
    { op: "add_item", kind: "requirement", ref: "video", item: { text: "Sessions happen over in-app video", priority: "should" } },
    { op: "add_item", kind: "decision", ref: "web", item: { text: "Ship as a web app first", rationale: "Fastest path to real students; no app store review" } },
    { op: "add_item", kind: "assumption", item: { text: "Tutors will pay a 15% commission per session", risk: "high", howToTest: "Ask 20 tutors to sign a letter of intent" } },
    { op: "add_item", kind: "question", item: { text: "Who handles a no-show: refund, reschedule or keep the fee?", blocking: true } },
    { op: "add_item", kind: "constraint", item: { text: "Budget under 50 EUR a month until there are paying users" } },
    { op: "propose_stage", to: "02_INTERROGATION", reason: "The idea and its first requirements are captured" }
  ], 1, "kickoff: the core of the marketplace");
  step("stress_test", [
    { op: "add_item", kind: "conflict", item: { text: "In-app video at launch fights the 50 EUR budget: video infrastructure costs more than that", between: ["R-3", "K-1"] } },
    { op: "add_item", kind: "risk", item: { text: "Too few tutors at launch to fill bookings", severity: "high", mitigation: "Recruit 10 tutors by hand before opening to students" } }
  ], 2, "stress test: budget vs video, tutor supply");
  step("scope_cut", [
    { op: "update_item", id: "R-3", set: { priority: "could", status: "later" } },
    { op: "add_item", kind: "decision", item: { text: "Launch with external video links (any meeting tool)", rationale: "Removes the most expensive part until bookings prove demand" } }
  ], 3, "scope cut: video moves to later");
  step("architect", [
    { op: "add_item", kind: "component", ref: "api", item: { name: "Booking API", role: "Slots, bookings and cancellations" } },
    { op: "add_item", kind: "component", ref: "payments", item: { name: "Payments", role: "Charges students, pays tutors minus commission" } },
    { op: "link", from: "payments", rel: "depends_on", to: "api" },
    { op: "add_item", kind: "milestone", ref: "beta", item: { name: "Private beta", goal: "10 tutors, 30 paid sessions" } },
    { op: "add_item", kind: "task", ref: "t1", item: { text: "Build the booking flow (pick tutor, pick slot, confirm)" } },
    { op: "add_item", kind: "task", ref: "t2", item: { text: "Take payment at booking" } },
    { op: "add_item", kind: "task", ref: "t3", item: { text: "Recruit the first 10 tutors" } },
    { op: "link", from: "t1", rel: "part_of", to: "beta" },
    { op: "link", from: "t2", rel: "part_of", to: "beta" },
    { op: "link", from: "t3", rel: "part_of", to: "beta" },
    { op: "link", from: "t2", rel: "depends_on", to: "t1" }
  ], 4, "architecture and the beta plan");
  const h = S.applyHuman(p, { op: "set_stage", to: "03_DEFINITION" }, { now: T(5) });
  if (!h.ok) throw new Error("sample stage failed");
  return h.project;
}

// the kickoff thread that comes with it (the conversation the first proposal came from)
function sampleThread(projectId, threadId) {
  return {
    id: threadId, projectId, title: "kickoff (sample)", created: Date.parse(T(0)), updated: Date.parse(T(5)), pinned: false, mode: "architect",
    messages: [
      { role: "user", content: "i want to build a marketplace where students book paid 1:1 sessions with tutors. web first, cheap to run." },
      { role: "assistant", content: "fine. the hard part isn't booking, it's getting tutors to show up and pay you a cut. recorded the core and flagged the no-show question: it blocks payments." },
      { role: "user", content: "stress test it." },
      { role: "assistant", content: "in-app video on a 50 euro budget doesn't happen, and you have zero tutors. both are on the board now. cut video or raise the budget." }
    ]
  };
}

// a copy for one account: a new id everywhere the project names itself
function copyFor(sample, newId) {
  const c = JSON.parse(JSON.stringify(sample));
  c.state.id = newId;
  for (const v of c.versions) if (v.state) v.state.id = newId;
  return c;
}

module.exports = { sampleProject, sampleThread, copyFor, SAMPLE_ID };
