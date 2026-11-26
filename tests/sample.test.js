// W5 onboarding: the "load sample project" file is valid, the same every build, and copies cleanly per account;
// the gate links its pages and keeps the 13+ checkbox; the sample button is web-only.
"use strict";
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const S = require("../null_state.js");
const SM = require("../web/sample.js");
const B = require("../web/build.js");

const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "null-w5-test-"));
before(() => B.build(OUT));
after(() => fs.rmSync(OUT, { recursive: true, force: true }));

describe("sample project", () => {
  test("is valid, at stage 03, with a full history", () => {
    const p = SM.sampleProject();
    assert.deepEqual(S.validateState(p.state), []);
    assert.equal(p.state.version, 6);
    assert.equal(p.state.meta.stage, "03_DEFINITION");
    assert.equal(p.versions.length, 6);
    assert.ok(p.state.items.length >= 15);
  });
  test("is byte-identical every time (fixed clock)", () => {
    assert.equal(JSON.stringify(SM.sampleProject()), JSON.stringify(SM.sampleProject()));
  });
  test("a copy names itself by the new id everywhere, and leaves the sample untouched", () => {
    const p = SM.sampleProject();
    const c = SM.copyFor(p, "p_new123");
    assert.equal(c.state.id, "p_new123");
    for (const v of c.versions) if (v.state) assert.equal(v.state.id, "p_new123");
    assert.ok(!JSON.stringify(c).includes(SM.SAMPLE_ID));
    assert.equal(p.state.id, SM.SAMPLE_ID);
  });
  test("the kickoff thread belongs to the project it's given", () => {
    const t = SM.sampleThread("p_x", "t_y");
    assert.equal(t.projectId, "p_x");
    assert.equal(t.id, "t_y");
    assert.ok(t.messages.length >= 2 && t.messages.every(m => m.role && m.content));
  });
});

describe("web build: onboarding files", () => {
  test("sample_project.json ships and matches the engine's sample", () => {
    const j = JSON.parse(fs.readFileSync(path.join(OUT, "sample_project.json"), "utf8"));
    assert.equal(JSON.stringify(j.project), JSON.stringify(SM.sampleProject()));
    assert.equal(j.thread.messages.length, 4);
  });
  test("terms and privacy pages ship without their draft comment", () => {
    for (const f of ["terms.html", "privacy.html"]) {
      const t = fs.readFileSync(path.join(OUT, f), "utf8");
      assert.match(t, /13/);
      assert.doesNotMatch(t, /<!--/);
    }
  });
  test("the gate links both pages, needs the 13+ tick, and offers the sample", () => {
    const page = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
    assert.match(page, /href="terms\.html"/);
    assert.match(page, /href="privacy\.html"/);
    assert.match(page, /13 or older/);
    assert.match(page, /id="loadSample"/);
    assert.match(page, /sample_project\.json/);
  });
  test("the local page has no live sample button (it sits in a web-only fence)", () => {
    const local = fs.readFileSync(path.join(__dirname, "..", "NULL.html"), "utf8");
    const live = local.replace(/<!-- @web-only:start\n[\s\S]*?\n[ \t]*@web-only:end -->\n/g, "").replace(/\/\* @web-only:start\n[\s\S]*?\n[ \t]*@web-only:end \*\/\n/g, "");
    assert.doesNotMatch(live, /id="loadSample"/);
    assert.doesNotMatch(live, /sample_project\.json/);
  });
});

describe("proposal cards: Yes / No quick replies (web only)", () => {
  test("ship in the web page", () => {
    const page = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
    assert.match(page, /renderPatch = function \(m, i\)/);
    assert.match(page, /function quickAnswer\(/);
    assert.match(page, /\.qa-btn\.picked/);
  });
  test("never reach the desktop page (they sit in web-only fences)", () => {
    const local = fs.readFileSync(path.join(__dirname, "..", "NULL.html"), "utf8");
    const live = local.replace(/<!-- @web-only:start\n[\s\S]*?\n[ \t]*@web-only:end -->\n/g, "").replace(/\/\* @web-only:start\n[\s\S]*?\n[ \t]*@web-only:end \*\/\n/g, "");
    assert.doesNotMatch(live, /quickAnswer|qa-btn/);
  });
});
