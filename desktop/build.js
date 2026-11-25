// builds dist\NULL-win32-x64\NULL.exe. it carries only desktop\main.js and package.json: the app itself
// (null_helper.js, NULL.html, data, .env) stays in this folder, which the exe finds two levels up.
"use strict";
const path = require("path");
const { packager } = require("@electron/packager");
const ROOT = path.resolve(__dirname, "..");
const keep = p => p === "" || p === "/package.json" || p === "/desktop" || p === "/desktop/main.js";

packager({
  dir: ROOT,
  name: "NULL",
  executableName: "NULL",
  platform: "win32",
  arch: "x64",
  out: path.join(ROOT, "dist"),
  overwrite: true,
  icon: path.join(ROOT, "null_v2.ico"),
  asar: true,
  prune: true,
  ignore: p => !keep(p.replace(/\\/g, "/")),
  win32metadata: { CompanyName: "NULL", FileDescription: "NULL", ProductName: "NULL", InternalName: "NULL", OriginalFilename: "NULL.exe" }
}).then(paths => {
  // the icon beside the exe too: the taskbar and Desktop shortcuts take their icon from this file
  for (const p of paths) require("fs").copyFileSync(path.join(ROOT, "null_v2.ico"), path.join(p, "NULL_app.ico"));
  console.log("built: " + paths.map(p => path.join(p, "NULL.exe")).join(", "));
})
  .catch(e => { console.error(e.message); process.exit(1); });
