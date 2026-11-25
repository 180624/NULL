// ================================================================
//  NULL web edition build (step W1 of PUBLIC_WEB_PLAN.md)
//
//  makes web/dist/ from the same files the local app runs:
//  - copies an ALLOW-LIST only: anything not named here never ships (data/, .env, keys, backups, logs...)
//  - removes code fenced /* @local-only:start */ ... /* @local-only:end */ (and <!-- --> in markup)
//  - switches on code fenced /* @web-only:start ... @web-only:end */ (inert comments in the local app)
//  - drops whole-line comments, renames a few local identifiers, marks the page as the web target
//  the local app (NULL.exe, the helper) is never touched by this.
//
//  run:  node web/build.js            -> web/dist/
//        node web/build.js <outdir>   (tests build into a temp folder)
// ================================================================
"use strict";
const fs = require("fs");
const path = require("path");

const ROOT = path.resolve(__dirname, "..");

// what ships, and nothing else. [source, destination]
const ALLOW = [
  ["NULL.html", "index.html", "page"],
  ["null_core.js", "null_core.client.js", "script"],
  ["null_state.js", "null_state.js", "script"],
  ["null_store.js", "null_store.js", "script"],
  ["null.webmanifest", "null.webmanifest", "copy"],
  ["null_v2.ico", "null_v2.ico", "copy"],
  ["logo.png", "logo.png", "copy"],
  ["icons/null-32.png", "icons/null-32.png", "copy"],
  ["icons/null-192.png", "icons/null-192.png", "copy"],
  ["icons/null-256.png", "icons/null-256.png", "copy"],
  ["icons/null-512.png", "icons/null-512.png", "copy"],
  ["web/pages/terms.html", "terms.html", "static"],
  ["web/pages/privacy.html", "privacy.html", "static"],
  [null, "sample_project.json", "sample"],
  ["web/pages/404.html", "404.html", "static"],
  [null, "_routes.json", "routes"],
  [null, "_headers", "headers"]
];

// Cloudflare Pages (W6): only /api/* runs the Function; every other path is a static file (free, unmetered)
const ROUTES = { version: 1, include: ["/api/*"], exclude: [] };
// security headers for every static file. the page uses inline scripts and styles, and talks only to its own /api
const HEADERS = [
  "/*",
  "  X-Content-Type-Options: nosniff",
  "  X-Frame-Options: DENY",
  "  Referrer-Policy: no-referrer",
  "  Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()",
  "  Strict-Transport-Security: max-age=31536000",
  "  Cross-Origin-Opener-Policy: same-origin",
  "  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
  "/index.html",
  "  Cache-Control: no-cache",
  "/",
  "  Cache-Control: no-cache",
  ""
].join("\n");

// the "load sample project" file (W5): made by the real engine, same bytes every build
function buildSample() {
  const { sampleProject, sampleThread } = require("./sample.js");
  return JSON.stringify({ project: sampleProject(), thread: sampleThread("SAMPLE", "SAMPLE") });
}

// local names that would only tell a visitor which provider the local app uses
const RENAMES = [
  ["LS_GROQ_SLOTS", "LS_SLOTS"], ["LS_GROQ", "LS_KEY"], ["readGroqError", "readApiError"], ["streamGroq", "streamModel"],
  ["renderGroqKey", "renderKeyField"], ["initGroqKey", "initKeyField"], ["groqKey", "aiKey"], ["pmGroq", "pmBrain"]
];

function stripFences(text) {
  const before = text;
  text = text
    .replace(/^[ \t]*\/\* @local-only:start \*\/\n[\s\S]*?^[ \t]*\/\* @local-only:end \*\/\n/gm, "")
    .replace(/^[ \t]*<!-- @local-only:start -->\n[\s\S]*?^[ \t]*<!-- @local-only:end -->\n/gm, "")
    .replace(/^[ \t]*\/\* @web-only:start\n([\s\S]*?)\n[ \t]*@web-only:end \*\/\n/gm, "$1\n")
    .replace(/^[ \t]*<!-- @web-only:start\n([\s\S]*?)\n[ \t]*@web-only:end -->\n/gm, "$1\n");
  if (/@local-only|@web-only/.test(text)) throw new Error("an unbalanced fence is left (check the markers)");
  return { text, changed: text !== before };
}
// whole-line comments only (// ..., /* ... */ blocks that start a line, <!-- --> lines): code is never touched
function stripLineComments(text) {
  const out = [];
  let inBlock = false;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (inBlock) { if (t.includes("*/")) inBlock = false; continue; }
    if (t.startsWith("/*")) { if (!t.includes("*/")) inBlock = true; else if (t.endsWith("*/")) continue; else { out.push(line); continue; } continue; }
    if (t.startsWith("//")) continue;
    if (t.startsWith("<!--") && t.endsWith("-->")) continue;
    out.push(line);
  }
  return out.join("\n");
}
function rename(text) {
  for (const [from, to] of RENAMES) text = text.replace(new RegExp("\\b" + from + "\\b", "g"), to);
  return text;
}

function buildPage(src) {
  let t = stripFences(src).text;
  t = t.replace('<script src="bridge_token.js"></script>\n', "");
  t = t.replace('<script src="null_core.js"></script>', '<script>window.NULL_TARGET = "web";</script>\n<script src="null_core.client.js"></script>');
  return rename(stripLineComments(t));
}
function buildScript(src) {
  return rename(stripLineComments(stripFences(src).text));
}

function build(outDir) {
  outDir = path.resolve(outDir || path.join(__dirname, "dist"));
  if (outDir === ROOT || !outDir.startsWith(path.join(ROOT, "web")) && !outDir.startsWith(require("os").tmpdir())) throw new Error("refusing to build into " + outDir);
  fs.rmSync(outDir, { recursive: true, force: true });
  for (const [src, dest, how] of ALLOW) {
    const from = src && path.join(ROOT, src), to = path.join(outDir, dest);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    if (how === "copy") fs.copyFileSync(from, to);
    else if (how === "sample") fs.writeFileSync(to, buildSample());
    else if (how === "routes") fs.writeFileSync(to, JSON.stringify(ROUTES, null, 2) + "\n");
    else if (how === "headers") fs.writeFileSync(to, HEADERS);
    else if (how === "static") fs.writeFileSync(to, stripLineComments(fs.readFileSync(from, "utf8")));
    else fs.writeFileSync(to, (how === "page" ? buildPage : buildScript)(fs.readFileSync(from, "utf8")));
  }
  return { outDir, files: ALLOW.map(a => a[1]) };
}

if (require.main === module) {
  const r = build(process.argv[2]);
  console.log("built " + r.files.length + " files into " + path.relative(ROOT, r.outDir));
}
module.exports = { build, ALLOW, RENAMES, ROUTES, HEADERS, stripFences, stripLineComments };
