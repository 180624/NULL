// ================================================================
//  checks a deployed NULL web edition from the outside, like a visitor would (step W6):
//    node web/check-deploy.js https://your-project.pages.dev
//  - every served text file: no provider or model name, key pattern or local path; no core prompt
//  - server files, local files and secrets are not reachable
//  - security headers are on; /api answers (401 without a session; 503 means a setting is missing)
//  exits 1 on any problem.
// ================================================================
"use strict";
const { TEXT, leaks } = require("./leak.js");
const CORE = require("../null_core.js");

async function check(base, fetchFn) {
  fetchFn = fetchFn || fetch;
  base = String(base || "").replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+$/.test(base)) throw new Error("give the site's address, like https://your-project.pages.dev");
  const problems = [], ok = [];
  const get = (p, init) => fetchFn(base + p, Object.assign({ redirect: "manual" }, init));

  const corePieces = CORE.CORE_SYSTEM_PROMPT.split("\n\n").map(p => p.slice(0, 60));
  for (const f of TEXT.filter(f => !f.startsWith("_"))) {   // _headers and _routes.json are read by Pages, never served
    // Pages serves pretty URLs (/index.html -> /, /terms.html -> /terms): follow redirects, but only within the site
    const r = await get("/" + f, { redirect: "follow" });
    if (r.url && new URL(r.url).origin !== new URL(base).origin) { problems.push("/" + f + " redirects off the site, to " + r.url); continue; }
    if (r.status !== 200) { problems.push("/" + f + " is " + r.status + " (expected 200)"); continue; }
    const t = await r.text();
    const hits = leaks(t);
    if (hits.length) problems.push("/" + f + " leaks:\n    " + hits.slice(0, 5).join("\n    "));
    if (corePieces.some(p => t.includes(p))) problems.push("/" + f + " contains the core prompt");
    if (!hits.length) ok.push("/" + f);
  }
  // files that exist in the repo but must never be served (the special _ files are read by Pages, not served)
  for (const p of ["/null_core.js", "/null_helper.js", "/.env", "/web/.env.dev", "/package.json", "/functions/api/[[path]].js", "/web/server/chat.js", "/data/", "/bridge_token.txt"]) {
    const r = await get(p);
    const t = r.status === 200 ? await r.text() : "";
    if (r.status === 200 && !/<title>NULL · not found<\/title>/.test(t)) problems.push(p + " is served (status 200)");
  }
  const home = await get("/");
  for (const h of ["content-security-policy", "x-frame-options", "x-content-type-options", "referrer-policy"])
    if (!home.headers.get(h)) problems.push("the page has no " + h + " header");
  const missing = await get("/no-such-page-" + Date.now());
  if (missing.status !== 404) problems.push("an unknown address answers " + missing.status + " (expected 404)");
  const api = await get("/api/me");
  if (api.status === 503) problems.push("/api answers 503: a setting is missing in Pages (see the Function's logs for which)");
  else if (api.status !== 401) problems.push("/api/me without a session answers " + api.status + " (expected 401)");
  const chat = await get("/api/chat", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (chat.status !== 401 && chat.status !== 503) problems.push("/api/chat without a session answers " + chat.status + " (expected 401)");
  return { problems, ok };
}

if (require.main === module) {
  check(process.argv[2]).then(({ problems, ok }) => {
    console.log("clean: " + ok.length + " served text files");
    if (problems.length) { console.log("\nPROBLEMS:\n- " + problems.join("\n- ")); process.exit(1); }
    console.log("all checks passed");
  }).catch(e => { console.error(e.message); process.exit(1); });
}
module.exports = { check };
