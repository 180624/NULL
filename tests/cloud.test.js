// NULL for Windows (desktop/cloud.js + desktop/build-release.js): a locked-down window onto the web edition.
// no helper, no keys: it signs in with a NULL account like the website does.
"use strict";
const { test, describe } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const cloud = fs.readFileSync(path.join(ROOT, "desktop", "cloud.js"), "utf8");
const R = require("../desktop/build-release.js");
const code = cloud.split("\n").filter(l => !/^\s*\/\//.test(l)).join("\n");   // without its comments

describe("the installed app (desktop/cloud.js)", () => {
  test("opens NULL's live site, https only (a local http server only for tests)", () => {
    assert.equal(R.CLOUD_URL, "https://null-web.pages.dev");
    assert.match(cloud, /SITE\.protocol !== "https:" && !\(SITE\.protocol === "http:" && SITE\.hostname === "127\.0\.0\.1"\)/);
  });
  test("no Node in the page: context isolation, sandbox, no node integration, no webview, no preload", () => {
    assert.match(cloud, /contextIsolation: true, nodeIntegration: false, sandbox: true/);
    assert.match(cloud, /webviewTag: false/);
    assert.doesNotMatch(code, /preload/);
  });
  test("only NULL's own site loads in the window; other links go to the browser, https only", () => {
    assert.match(cloud, /will-navigate", \(e, url\) => \{ if \(!sameSite\(url\)\) \{ e\.preventDefault\(\); openOutside\(url\); \} \}/);
    assert.match(cloud, /will-redirect/);
    assert.match(cloud, /setWindowOpenHandler\(\(\{ url \}\) => \{ openOutside\(url\); return \{ action: "deny" \}; \}\)/);
    assert.match(cloud, /openOutside = url => \{ if \(\/\^https:\\\/\\\/\/i\.test\(url\)\) shell\.openExternal\(url\); \}/);
  });
  test("refuses every permission except the clipboard for the copy buttons", () => {
    assert.match(cloud, /setPermissionRequestHandler\(\(w, permission, done, details\) => done\(permission === "clipboard-sanitized-write" && sameSite/);
  });
  test("tells the page it's the app (so it hides the download button), and keeps its own profile", () => {
    assert.match(cloud, /NULLDesktop\/" \+ PKG\.version/);
    assert.match(cloud, /"NULL Desktop"/);
  });
  test("holds no keys and never mentions a key setting", () => {
    assert.doesNotMatch(code, /gsk_|sb_secret|sb_publishable|AIza|API_KEY|(?<!process)\.env\b|null_helper/);
    // the only environment it reads: test overrides for the site and the profile folder
    assert.deepEqual([...new Set(code.match(/process\.env\.\w+/g))].sort(), ["process.env.NULL_CLOUD_URL", "process.env.NULL_USER_DATA"]);
  });
});

describe("the installer build", () => {
  test("ships two files only: package.json and cloud.js", () => {
    assert.deepEqual(R.FILES, ["package.json", "desktop/cloud.js"]);
  });
  test("its audit fails a packaged app that carries keys, a .env or the local helper", () => {
    const os = require("node:os");
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "null-cloud-audit-"));
    try {
      fs.mkdirSync(path.join(dir, "desktop"));
      fs.writeFileSync(path.join(dir, "desktop", "cloud.js"), "// clean");
      fs.writeFileSync(path.join(dir, "package.json"), "{}");
      assert.deepEqual(R.audit(dir), []);
      fs.writeFileSync(path.join(dir, ".env"), "X=1");
      fs.writeFileSync(path.join(dir, "null_helper.js"), "");
      fs.writeFileSync(path.join(dir, "desktop", "leak.js"), "const k = 'gsk_" + "a".repeat(40) + "';");
      const p = R.audit(dir).join("\n");
      assert.match(p, /must not ship: \.env/);
      assert.match(p, /must not ship: null_helper\.js/);
      assert.match(p, /key-shaped text in desktop[\\/]leak\.js/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
