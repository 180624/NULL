// ================================================================
//  NULL desktop app (Electron). one native window, no browser UI.
//
//  - starts null_helper.js itself (on the node.js built into electron), waits for it, loads
//    http://127.0.0.1:41932/ from it, and stops it again when the window closes
//  - a helper that was already running (an older one, or one started by the old launcher) is
//    replaced, so the window always talks to the helper from this folder
//  - everything NULL keeps (chats, projects, memories, keys in .env) stays in the NULL folder:
//    the packaged NULL.exe only carries this file and finds the folder two levels up
//
//  run from source:  npm start          (in E:\NULL)
//  build NULL.exe:   npm run build      (-> dist\NULL-win32-x64\NULL.exe)
// ================================================================
"use strict";
const { app, BrowserWindow, Menu, nativeTheme, shell, dialog } = require("electron");
const { fork, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");

// tests run with their own browser storage (and, installed, their own user files) instead of %APPDATA%\NULL.
// this has to come first: everything below reads userData.
if (process.env.NULL_USER_DATA) app.setPath("userData", path.resolve(process.env.NULL_USER_DATA));

// the installed app (npm run dist:win) carries null_helper.js and the page inside itself; everything that belongs
// to the person using it (keys in .env, chats, projects, settings, the log) lives in their own %APPDATA%\NULL.
// it ships with no keys: NULL asks for one in Settings on first run.
const BUNDLED = !process.env.NULL_HOME && app.isPackaged && fs.existsSync(path.join(app.getAppPath(), "null_helper.js"));

// where null_helper.js and NULL.html live
function nullHome() {
  if (process.env.NULL_HOME) return path.resolve(process.env.NULL_HOME);
  if (BUNDLED) return app.getAppPath();
  // packaged: E:\NULL\dist\NULL-win32-x64\NULL.exe -> E:\NULL. from source: E:\NULL\desktop\main.js -> E:\NULL
  return app.isPackaged ? path.resolve(path.dirname(process.execPath), "..", "..") : path.resolve(__dirname, "..");
}
const HOME = nullHome();
const USER_HOME = BUNDLED ? app.getPath("userData") : HOME;   // %APPDATA%\NULL when installed, else the NULL folder
const PORT = Number(process.env.NULL_HELPER_PORT) || 41932;
const ORIGIN = "http://127.0.0.1:" + PORT;
const BG = "#0a0a0a";
const ICON = path.join(HOME, "null_v2.ico");
const TOKEN_DIR = process.env.NULL_TOKEN_DIR ? path.resolve(process.env.NULL_TOKEN_DIR) : USER_HOME;
// the installed app's per-user files, handed to the helper (a folder setup keeps the helper's own defaults)
const USER_PATHS = BUNDLED ? {
  NULL_DATA_ROOT: path.join(USER_HOME, "data"),
  NULL_ENV_FILE: path.join(USER_HOME, ".env"),
  NULL_TOKEN_DIR: TOKEN_DIR,
  NULL_CONFIG_FILE: path.join(USER_HOME, "bridge_config.json"),
  NULL_LOG_FILE: path.join(USER_HOME, "null_helper.log"),
  NULL_ARCHIVE_DIR: path.join(USER_HOME, "archive")
} : {};

let win = null, helper = null, quitting = false;

// one NULL at a time: a second launch just brings the window forward
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function status() {
  try {
    const r = await fetch(ORIGIN + "/status", { signal: AbortSignal.timeout(800) });
    return r.ok ? await r.json() : { ok: false, up: true };   // 401 = an old helper that hides its status
  } catch (e) { return null; }
}
// stop whatever helper holds the port: politely first (v8+ has /shutdown), then by process
async function stopRunningHelper() {
  try {
    const token = fs.readFileSync(path.join(TOKEN_DIR, "bridge_token.txt"), "utf8").trim();
    await fetch(ORIGIN + "/shutdown", { method: "POST", headers: { "X-Null-Token": token }, signal: AbortSignal.timeout(1000) });
  } catch (e) { /* an older helper: no /shutdown */ }
  for (let i = 0; i < 15 && await status(); i++) await sleep(150);
  if (!(await status())) return;
  // still there: end node processes running null_helper.js (only NULL's own helper)
  await new Promise(done => execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe' AND CommandLine LIKE '%null_helper.js%'\" | Invoke-CimMethod -MethodName Terminate | Out-Null"],
    { windowsHide: true, timeout: 8000 }, () => done()));
  for (let i = 0; i < 25 && await status(); i++) await sleep(200);
}
function startHelper() {
  return new Promise((resolve, reject) => {
    const script = path.join(HOME, "null_helper.js");
    if (!fs.existsSync(script)) return reject(new Error("null_helper.js not found in " + HOME));
    // electron's own node runs the helper: no separate node.exe needed
    if (BUNDLED) fs.mkdirSync(USER_HOME, { recursive: true });
    helper = fork(script, [], { cwd: USER_HOME, env: Object.assign({}, process.env, USER_PATHS, { ELECTRON_RUN_AS_NODE: "1" }), stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
    const t = setTimeout(() => reject(new Error("the helper didn't start within 10 seconds")), 10000);
    helper.on("message", m => { if (m && m.ready) { clearTimeout(t); resolve(m); } });
    helper.on("exit", code => { clearTimeout(t); helper = null; if (!quitting) reject(new Error("the helper stopped (exit code " + code + "). see null_helper.log")); });
  });
}
function stopHelper() {
  return new Promise(resolve => {
    if (!helper) return resolve();
    const h = helper;
    const t = setTimeout(() => { try { h.kill(); } catch (e) {} resolve(); }, 3500);
    h.once("exit", () => { clearTimeout(t); resolve(); });
    try { h.send("shutdown"); } catch (e) { try { h.kill(); } catch (e2) {} }
  });
}

function errorPage(message) {
  const html = "<!doctype html><meta charset=utf-8><title>NULL</title><body style=\"margin:0;background:" + BG + ";color:#ddd;font:14px/1.6 system-ui;display:grid;place-items:center;height:100vh\">" +
    "<div style=\"max-width:520px;padding:24px\"><div style=\"font:600 12px monospace;letter-spacing:.3em;color:#666\">NULL</div><p>null couldn't start its local helper.</p><pre style=\"white-space:pre-wrap;color:#999\">" +
    String(message).replace(/[<&]/g, c => c === "<" ? "&lt;" : "&amp;") + "</pre><p style=\"color:#666\">close this window and open NULL again. if it keeps happening, check " + USER_HOME.replace(/[<&]/g, "") + "\\null_helper.log.</p></div>";
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 420, minHeight: 520,
    backgroundColor: BG, icon: ICON, title: "NULL", show: true, autoHideMenuBar: true,   // shows at once, dark, while the helper starts
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  // only NULL's own pages load in this window; web links open in your default browser
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:\/\//i.test(url) && !url.startsWith(ORIGIN)) shell.openExternal(url); return { action: "deny" }; });
  win.webContents.on("will-navigate", (e, url) => { if (!url.startsWith(ORIGIN + "/")) { e.preventDefault(); if (/^https?:\/\//i.test(url)) shell.openExternal(url); } });
  // before closing: let the page write anything still waiting (chats, memories, settings)
  win.on("close", async e => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    try { await Promise.race([win.webContents.executeJavaScript("window.NULL_FLUSH ? window.NULL_FLUSH() : true"), sleep(3000)]); } catch (err) {}
    await stopHelper();
    win.destroy();
    app.quit();
  });
  return win;
}

if (firstInstance) app.whenReady().then(async () => {
  nativeTheme.themeSource = "dark";   // dark title bar on windows 10/11
  Menu.setApplicationMenu(null);
  createWindow();
  try {
    if (await status()) await stopRunningHelper();
    if (await status()) throw new Error("port " + PORT + " is taken by something that isn't NULL's helper");
    await startHelper();
    await win.loadURL(ORIGIN + "/");
  } catch (err) {
    if (!quitting) win.loadURL(errorPage(err.message)).catch(() => {});
  }
});
app.on("window-all-closed", async () => { quitting = true; await stopHelper(); app.quit(); });
app.on("before-quit", () => { quitting = true; });
process.on("exit", () => { if (helper) try { helper.kill(); } catch (e) {} });
