// web edition build (W1): only allow-listed files ship, nothing in them names a provider or a model,
// no key, no local path, no core prompt; the page and scripts still load. the local files keep working.
"use strict";
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const B = require("../web/build.js");
const C = require("../null_core.js");

const ROOT = path.join(__dirname, "..");
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), "null-web-test-"));
const FORBIDDEN = /groq|gemini|cerebras|openrouter|qwen|llama|gpt-oss|kimi|moonshot|alibaba|openai|deepseek|mistral|ollama|google ai studio|gsk_|AIza|csk-|sk-or-|41932|bridge_token\.js|\.env\b|archive_roblox|shortcut-backup/i;
const LOCAL_PATH = /\b[A-Z]:\\\\?[A-Za-z_]{2}/;   // E:\NULL or E:\\NULL. case-sensitive, so "code:\n" isn't a path
const TEXT = ["index.html", "null_core.client.js", "null_state.js", "null_store.js", "null.webmanifest", "terms.html", "privacy.html", "sample_project.json"];
let files = [];
const walk = d => fs.readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(path.join(d, e.name)) : [path.relative(OUT, path.join(d, e.name)).split(path.sep).join("/")]);

before(() => { B.build(OUT); files = walk(OUT).sort(); });
after(() => fs.rmSync(OUT, { recursive: true, force: true }));

describe("web edition build", () => {
  test("only the allow-listed files ship", () => {
    assert.deepEqual(files, B.ALLOW.map(a => a[1]).sort());
    for (const bad of ["data", ".env", "null_helper.js", "bridge_token.txt", "bridge_config.json", "Modelfile", "desktop", "package.json"])
      assert.ok(!files.some(f => f === bad || f.startsWith(bad + "/")), bad + " must never ship");
  });
  test("no provider or model name, key pattern, local path or helper detail anywhere in the text files", () => {
    for (const f of TEXT) {
      const lines = fs.readFileSync(path.join(OUT, f), "utf8").split("\n");
      const hits = lines.map((l, i) => (FORBIDDEN.test(l) || LOCAL_PATH.test(l)) ? (i + 1) + ": " + l.trim().slice(0, 120) : null).filter(Boolean);
      assert.deepEqual(hits, [], f + " leaks:\n" + hits.slice(0, 10).join("\n"));
    }
  });
  test("the core persona is not in the page or its scripts (the server adds it)", () => {
    const all = TEXT.map(f => fs.readFileSync(path.join(OUT, f), "utf8")).join("\n");
    for (const para of C.CORE_SYSTEM_PROMPT.split("\n\n")) assert.ok(!all.includes(para.slice(0, 60)), "core paragraph leaked: " + para.slice(0, 40));
    for (const ex of C.EXAMPLES) assert.ok(!all.includes(ex.content), "persona example leaked");
  });
  test("no fence markers or local-only settings are left in the page", () => {
    const page = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
    assert.doesNotMatch(page, /@local-only|@web-only/);
    for (const id of ['id="setGroq"', 'id="setGemini"', 'id="setCerebras"', 'id="setCompatKey"', 'id="vaultChip"', 'id="vaultPath"', 'data-think="deep"', "BACKUP PROVIDERS", "<h4>OBSIDIAN</h4>"])
      assert.ok(!page.includes(id), id + " must not be in the web page");
    assert.match(page, /window\.NULL_TARGET = "web"/);
    assert.match(page, /<script src="null_core\.client\.js"><\/script>/);
    assert.ok(!page.includes('src="bridge_token.js"'));
    assert.match(page, /name: "NULL Core"/);
    assert.match(page, /name: "NULL Deep"/);
  });
  test("every inline script still compiles, and the client core works without the persona", () => {
    const page = fs.readFileSync(path.join(OUT, "index.html"), "utf8");
    const scripts = [...page.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    assert.ok(scripts.length >= 2);
    for (const s of scripts) assert.doesNotThrow(() => new Function(s));
    const sandbox = { self: {} };
    vm.runInNewContext(fs.readFileSync(path.join(OUT, "null_core.client.js"), "utf8"), sandbox);
    const core = sandbox.self.NULL_CORE;
    assert.equal(core.CORE_SYSTEM_PROMPT, "");
    assert.deepEqual(Array.from(core.EXAMPLES), []);
    assert.deepEqual(Object.keys(core.BACKUP_PROVIDERS), []);
    assert.equal(core.stripTags('ok.\n[[STATE_PATCH_BATCH: {"baseVersion":1,"mode":"architect","ops":[]}]]', false).text.trim(), "ok.");
  });
});

describe("the local files keep both views", () => {
  const count = (t, re) => (t.match(re) || []).length;
  for (const f of ["NULL.html", "null_core.js"]) {
    test(f + ": every fence is balanced, and the local view still compiles", () => {
      const t = fs.readFileSync(path.join(ROOT, f), "utf8");
      assert.equal(count(t, /@local-only:start/g), count(t, /@local-only:end/g));
      assert.equal(count(t, /@web-only:start/g), count(t, /@web-only:end/g));
      assert.ok(count(t, /@local-only:start/g) > 0);
      if (f === "NULL.html") for (const m of t.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new Function(m[1]));
    });
  }
  test("the local core still carries the persona and the provider lists the local app needs", () => {
    assert.ok(C.CORE_SYSTEM_PROMPT.startsWith("you are null, a cynical"));
    assert.ok(C.SLOT_CANDIDATES.main.length > 0);
    assert.ok(C.EXAMPLES.length === 4);
  });
});
