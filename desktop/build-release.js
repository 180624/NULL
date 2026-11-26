// ================================================================
//  builds the NULL installer for other people: release\NULL-Setup-<version>.exe (NSIS, per-user, no admin)
//
//  unlike `npm run build` (your own NULL.exe, which uses this folder's data and .env), the installed app
//  carries the page and the helper inside itself and keeps each user's keys and data in their %APPDATA%\NULL.
//  it ships an allow-list of files only: never .env, data/, tokens or logs. a key-shaped string in the
//  packaged app fails the build.
//
//  run:  npm run dist:win
// ================================================================
"use strict";
const fs = require("fs");
const path = require("path");
const builder = require("electron-builder");

const ROOT = path.resolve(__dirname, "..");
const pkg = require(path.join(ROOT, "package.json"));
const FILES = [
  "package.json", "desktop/main.js",
  "NULL.html", "null_helper.js", "null_core.js", "null_state.js", "null_store.js",
  "null.webmanifest", "null_v2.ico", "logo.png", "icons/*.png"
];
const KEYS = /gsk_[A-Za-z0-9]{20,}|sb_secret_[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{30,}|csk-[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{32,}|eyJ[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{20,}/;
const NEVER = /(^|[\\/])(\.env(\..*)?|data|bridge_token\.(txt|js)|bridge_config\.json|null_helper\.log|node_modules)$/;

// every file in the packaged app: nothing on the never-list, nothing key-shaped
function audit(appDir) {
  const problems = [];
  const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name), rel = path.relative(appDir, p);
    if (NEVER.test(rel)) problems.push("must not ship: " + rel);
    if (e.isDirectory()) walk(p);
    else if (/\.(js|html|json|webmanifest|txt|md)$/i.test(e.name) && KEYS.test(fs.readFileSync(p, "utf8"))) problems.push("key-shaped text in " + rel);
  } };
  walk(appDir);
  return problems;
}

if (require.main === module) builder.build({
  targets: builder.Platform.WINDOWS.createTarget(["nsis"], builder.Arch.x64),
  config: {
    appId: "app.null.desktop",
    productName: "NULL",
    copyright: "Copyright (c) 2026 180624",
    directories: { output: "release" },
    files: FILES,
    asar: false,   // the helper runs as its own process and reads the page from disk
    extraMetadata: { main: "desktop/main.js" },
    win: { icon: "null_v2.ico", artifactName: "NULL-Setup-${version}.exe" },
    nsis: {
      oneClick: false, perMachine: false, allowToChangeInstallationDirectory: true,
      createDesktopShortcut: true, createStartMenuShortcut: true, shortcutName: "NULL",
      installerIcon: "null_v2.ico", uninstallerIcon: "null_v2.ico", license: "LICENSE",
      deleteAppDataOnUninstall: false   // uninstalling never deletes the user's chats, projects or keys
    },
    afterPack: ctx => {
      const appDir = path.join(ctx.appOutDir, "resources", "app");
      const problems = audit(appDir);
      if (problems.length) throw new Error("the packaged app isn't clean:\n- " + problems.join("\n- "));
      console.log("  audit: " + appDir + " is clean (no keys, no .env, no data)");
    }
  }
}).then(out => {
  const exe = out.find(f => f.endsWith(".exe"));
  // the same installer under a name that never changes, so .../releases/latest/download/NULL-Setup.exe always works
  const stable = path.join(path.dirname(exe), "NULL-Setup.exe");
  fs.copyFileSync(exe, stable);
  console.log("built: " + exe + " (" + (fs.statSync(exe).size / 1048576).toFixed(1) + " MB), version " + pkg.version + "\n  and " + stable + " (attach both to the GitHub release)");
}).catch(e => { console.error(e.message); process.exit(1); });

module.exports = { FILES, audit };
