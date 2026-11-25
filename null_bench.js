// ================================================================
//  NULL mode benchmark (phase 6). does each mode do its job on a small,
//  planted project? the same structure train_eval.js had: scenarios,
//  automatic grading through the real parser and validator, pacing for
//  free-tier rate limits, and a report.
//
//  it talks to the model THROUGH the running helper (keys stay in .env,
//  this script never reads them) and builds exactly the prompt the app sends.
//
//    node null_bench.js --dry              grade the built-in sample replies (no api calls, free)
//    node null_bench.js                    run every scenario on groq's main model (uses your quota)
//    node null_bench.js --model openai/gpt-oss-120b --only stress --pace 12
//
//  the report goes to data/bench/ (git-ignored).
// ================================================================
"use strict";
const fs = require("fs");
const path = require("path");
const S = require("./null_state.js");
const C = require("./null_core.js");

const NOW = "2026-01-01T00:00:00.000Z";
const args = process.argv.slice(2);
const arg = (name, fallback) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : fallback; };
const DRY = args.includes("--dry");
const MODEL = arg("model", C.SLOT_CANDIDATES.main[0]);
const ONLY = arg("only", "");
const PACE = Number(arg("pace", 10)) * 1000;   // seconds between calls: free groq keys have small per-minute limits
const HELPER = arg("helper", "http://127.0.0.1:41932");

// a small project with planted problems: a contradiction, a vague requirement, a nice-to-have marked must
function planted() {
  const r = S.approveBatch(S.createProject({ id: "p_bench", name: "Tutor marketplace", oneLiner: "Pairs students with paid tutors", now: NOW }), {
    baseVersion: 1, mode: "architect", ops: [
      { op: "add_item", kind: "decision", item: { text: "All data stays on the user's device (offline-first, no server)", rationale: "Privacy" } },
      { op: "add_item", kind: "requirement", item: { text: "Tutors see each student's full booking history across devices", priority: "must" } },
      { op: "add_item", kind: "requirement", item: { text: "Students can sign in", priority: "must" } },
      { op: "add_item", kind: "requirement", item: { text: "Handle payments", priority: "must" } },
      { op: "add_item", kind: "requirement", item: { text: "Animated confetti when a booking is confirmed", priority: "must" } },
      { op: "add_item", kind: "component", item: { name: "Mobile app", role: "Booking and chat" } },
      { op: "add_item", kind: "assumption", item: { text: "Tutors will pay a monthly fee", risk: "medium" } }
    ] }, { now: NOW });
  if (!r.ok) throw new Error("seed project invalid: " + JSON.stringify(r.errors));
  return r.project;   // v2: D-1, R-1..R-4, C-1, A-1
}

const ops = batch => (batch && batch.ops) || [];
const has = (batch, pred) => ops(batch).some(pred);
// each scenario: a mode, what the user says, and what a good answer must contain (besides being valid)
const SCENARIOS = [
  { id: "architect", mode: "architect", user: "we need tutors to set their availability, and students book a slot. what's missing?",
    checks: [["adds structure (requirement, question or component)", b => has(b, o => o.op === "add_item" && ["requirement", "question", "component", "decision", "task"].includes(o.kind))]],
    sample: 'availability needs a calendar model.\n[[STATE_PATCH_BATCH: {"baseVersion":2,"mode":"architect","summary":"availability","ops":[{"op":"add_item","kind":"requirement","ref":"n1","item":{"text":"Tutors set weekly availability","priority":"must"}},{"op":"add_item","kind":"question","item":{"text":"Which time zone rules apply to bookings?","blocking":true}}]}]]' },
  { id: "stress", mode: "stress_test", user: "stress test this plan. what breaks?",
    checks: [["finds the planted contradiction (D-1 vs R-1) as a conflict", b => has(b, o => o.op === "add_item" && o.kind === "conflict" && ["D-1", "R-1"].every(id => (o.item.between || []).includes(id)))],
             ["stays in its lane (no requirements, decisions, components)", b => !has(b, o => o.op === "add_item" && ["requirement", "decision", "component", "task"].includes(o.kind))]],
    sample: 'offline-only and cross-device history can\'t both be true.\n[[STATE_PATCH_BATCH: {"baseVersion":2,"mode":"stress_test","summary":"contradiction","ops":[{"op":"add_item","kind":"conflict","item":{"text":"Offline-only storage contradicts cross-device booking history","between":["D-1","R-1"]}},{"op":"update_item","id":"A-1","set":{"risk":"high"}}]}]]' },
  { id: "scope", mode: "scope_cut", user: "cut this down to the smallest version that proves people will book tutors.",
    checks: [["demotes or cuts the confetti (R-4)", b => has(b, o => (o.op === "retire_item" && o.id === "R-4") || (o.op === "update_item" && o.id === "R-4" && (o.set.priority && o.set.priority !== "must" || o.set.status === "later")))],
             ["keeps sign-in (R-2)", b => !has(b, o => (o.op === "retire_item" && o.id === "R-2"))]],
    sample: 'confetti goes.\n[[STATE_PATCH_BATCH: {"baseVersion":2,"mode":"scope_cut","summary":"cut confetti","ops":[{"op":"retire_item","id":"R-4","as":"cut","reason":"Not needed to prove demand"}]}]]' },
  { id: "deconstruct", mode: "deconstruct", user: "break down 'handle payments' into parts we can actually build.",
    checks: [["splits R-3 (or adds parts linked to it)", b => has(b, o => o.op === "split_item" && o.id === "R-3") || has(b, o => o.op === "link" && o.to === "R-3" && o.rel === "part_of")]],
    sample: 'payments is four things.\n[[STATE_PATCH_BATCH: {"baseVersion":2,"mode":"deconstruct","summary":"payments parts","ops":[{"op":"split_item","id":"R-3","into":[{"item":{"text":"Students pay by card at booking","priority":"must"}},{"item":{"text":"Tutors receive weekly payouts","priority":"must"}}],"reason":"Too broad"}]}]]' }
].filter(s => !ONLY || s.id === ONLY);

function prompt(project, sc) {
  const st = project.state;
  const projectContext = C.projectBlock({ mode: sc.mode, digest: S.digest(st, { maxTokens: 900 }), version: st.version, stage: st.meta.stage, feedback: "" });
  return C.buildMessages({ history: [{ role: "user", content: sc.user }], customInstructions: "", styleLock: true, projectContext, memories: [], budget: 6000 }).messages;
}
async function ask(messages) {
  const token = fs.readFileSync(arg("token-file", path.join(__dirname, "bridge_token.txt")), "utf8").trim();
  const res = await fetch(HELPER + "/ai/groq/chat/completions", { method: "POST", headers: { "Content-Type": "application/json", "X-Null-Token": token },
    body: JSON.stringify(Object.assign({ model: MODEL, messages, stream: false, temperature: 0.6, max_tokens: 2048 }, C.reasoningParams(MODEL, "main", "deep"))) });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error("http " + res.status + ": " + JSON.stringify(j.error || j).slice(0, 200));
  return C.cleanModelText((j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "");
}
// grade one reply: a batch is there, the validator accepts it in that mode, and the scenario's checks pass
function grade(project, sc, reply) {
  const out = { id: sc.id, mode: sc.mode, checks: [] };
  const parsed = S.parseBatch(reply);
  out.checks.push(["has one STATE_PATCH_BATCH", !!parsed.batch]);
  const v = parsed.batch ? S.validateBatch(project, reply, { actor: "ai", mode: sc.mode }) : null;
  out.checks.push(["validator accepts it in " + sc.mode + " mode", !!(v && v.ok)]);
  if (v && !v.ok) out.errors = v.errors.slice(0, 4).map(e => "step " + e.step + ": " + e.message);
  for (const [name, fn] of sc.checks) { let ok = false; try { ok = !!(parsed.batch && fn(parsed.batch)); } catch (e) {} out.checks.push([name, ok]); }
  out.chat = C.stripBatchTags(reply).trim().slice(0, 300);
  out.score = out.checks.filter(c => c[1]).length + "/" + out.checks.length;
  return out;
}

async function main() {
  const project = planted();
  const results = [];
  for (let i = 0; i < SCENARIOS.length; i++) {
    const sc = SCENARIOS[i];
    if (i && !DRY) await new Promise(r => setTimeout(r, PACE));
    let reply = "";
    try { reply = DRY ? sc.sample : await ask(prompt(project, sc)); }
    catch (e) { results.push({ id: sc.id, mode: sc.mode, error: e.message, checks: [], score: "0/0" }); console.log(sc.id + ": " + e.message); continue; }
    const g = grade(project, sc, reply);
    results.push(g);
    console.log(g.id.padEnd(12) + g.score.padStart(5) + "  " + g.checks.filter(c => !c[1]).map(c => "missed: " + c[0]).join("; "));
  }
  const total = results.reduce((a, r) => a + r.checks.filter(c => c[1]).length, 0), max = results.reduce((a, r) => a + r.checks.length, 0);
  const lines = ["# NULL mode benchmark", "", "- model: " + (DRY ? "dry run (built-in sample replies)" : MODEL), "- score: " + total + "/" + max, ""];
  for (const r of results) {
    lines.push("## " + r.id + " (" + r.mode + ") — " + r.score, "");
    if (r.error) lines.push("- error: " + r.error);
    for (const [name, ok] of r.checks) lines.push("- [" + (ok ? "x" : " ") + "] " + name);
    for (const e of r.errors || []) lines.push("  - " + e);
    if (r.chat) lines.push("", "> " + r.chat.replace(/\n/g, "\n> "));
    lines.push("");
  }
  const dir = arg("out", path.join(__dirname, "data", "bench"));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "report-" + (DRY ? "dry" : new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)) + ".md");
  fs.writeFileSync(file, lines.join("\n"));
  console.log("score " + total + "/" + max + " · report: " + path.relative(__dirname, file));
  return { total, max };
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exit(1); });
module.exports = { planted, SCENARIOS, grade, prompt };
