// ================================================================
//  NULL for Windows, the installed app (npm run dist:win). one native window onto the NULL web edition:
//  the same account, 13+ sign-up, compute bar and data as https://null-web.pages.dev.
//
//  - no helper, no .env, no API keys: every AI request goes through NULL's server, which holds the one
//    hosted key. this app only ever has the person's own sign-in session (in its browser storage)
//  - only NULL's own site loads in the window; any other link opens in the default browser
//  - no Node in the page (contextIsolation, sandbox, no preload); permission requests are refused,
//    except writing to the clipboard (the copy buttons)
//
//  your own NULL.exe (npm run build) runs desktop/main.js instead: the local helper and this folder's keys.
// ================================================================
"use strict";
const { app, BrowserWindow, Menu, nativeTheme, shell, session } = require("electron");
const path = require("path");

const PKG = require(path.join(__dirname, "..", "package.json"));
// the site this app opens: the build sets it; NULL_CLOUD_URL points a test at a local dev server
const SITE = new URL(process.env.NULL_CLOUD_URL || PKG.nullCloud || "https://null-web.pages.dev");
if (SITE.protocol !== "https:" && !(SITE.protocol === "http:" && SITE.hostname === "127.0.0.1")) throw new Error("NULL only opens an https site");
const ORIGIN = SITE.origin;
const BG = "#0a0a0a";

// its own profile folder, apart from a local NULL setup on the same PC (%APPDATA%\NULL Desktop)
app.setPath("userData", process.env.NULL_USER_DATA ? path.resolve(process.env.NULL_USER_DATA) : path.join(app.getPath("appData"), "NULL Desktop"));

let win = null, quitting = false;
const firstInstance = app.requestSingleInstanceLock();
if (!firstInstance) app.quit();
app.on("second-instance", () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

const sameSite = url => { try { return new URL(url).origin === ORIGIN; } catch (e) { return false; } };
const openOutside = url => { if (/^https:\/\//i.test(url)) shell.openExternal(url); };

// shown when NULL's site can't be reached (offline, or the site is down)
function offlinePage(detail) {
  const html = "<!doctype html><meta charset=utf-8><title>NULL</title><body style=\"margin:0;background:" + BG + ";color:#bbb;font:14px/1.6 system-ui;display:grid;place-items:center;height:100vh;text-align:center\">" +
    "<div style=\"max-width:440px;padding:24px\"><div style=\"font:600 12px monospace;letter-spacing:.32em;color:#fff;margin-bottom:14px\">NULL</div>" +
    "<p>can't reach null right now. check your internet connection.</p><p style=\"color:#555;font-size:12px\">" + String(detail).replace(/[<&]/g, "") + "</p>" +
    "<a href=\"" + ORIGIN + "/\" style=\"display:inline-block;margin-top:10px;padding:8px 18px;border:1px solid #2a2a2a;border-radius:10px;color:#ddd;text-decoration:none\">try again</a></div>";
  return "data:text/html;charset=utf-8," + encodeURIComponent(html);
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280, height: 840, minWidth: 420, minHeight: 520,
    backgroundColor: BG, title: "NULL", show: true, autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false, webviewTag: false }
  });
  const wc = win.webContents;
  // the page can tell it's in the app (it hides its own "Download for Windows" button)
  wc.setUserAgent(wc.getUserAgent() + " NULLDesktop/" + PKG.version);
  wc.setWindowOpenHandler(({ url }) => { openOutside(url); return { action: "deny" }; });
  wc.on("will-navigate", (e, url) => { if (!sameSite(url)) { e.preventDefault(); openOutside(url); } });
  wc.on("will-redirect", (e, url) => { if (!sameSite(url)) { e.preventDefault(); openOutside(url); } });
  wc.on("did-fail-load", (e, code, desc, url, isMain) => {
    if (isMain && code !== -3 && !quitting && sameSite(url)) win.loadURL(offlinePage(desc + " (" + code + ")")).catch(() => {});   // -3 = aborted by a newer load
  });
  // before closing: let the page write anything still waiting (chats, memories, settings)
  win.on("close", async e => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    try { await Promise.race([wc.executeJavaScript("window.NULL_FLUSH ? window.NULL_FLUSH() : true"), new Promise(r => setTimeout(r, 3000))]); } catch (err) {}
    win.destroy();
    app.quit();
  });
  return win;
}

if (firstInstance) app.whenReady().then(() => {
  nativeTheme.themeSource = "dark";
  Menu.setApplicationMenu(null);
  // the page needs no camera, microphone, location or notifications; the copy buttons need the clipboard
  session.defaultSession.setPermissionRequestHandler((w, permission, done, details) => done(permission === "clipboard-sanitized-write" && sameSite(details.requestingUrl || "")));
  session.defaultSession.setPermissionCheckHandler((w, permission, origin) => permission === "clipboard-sanitized-write" && origin === ORIGIN);
  createWindow();
  win.loadURL(ORIGIN + "/").catch(() => {});
});
app.on("window-all-closed", () => app.quit());
app.on("before-quit", () => { quitting = true; });
