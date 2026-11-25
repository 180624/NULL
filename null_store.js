// ================================================================
//  null_store.js - where projects live (spec A8, Q7)
//
//    disk     E:\NULL\data\projects\<id>\  through the local helper (primary)
//    browser  IndexedDB "null_projects"     (always written: a cache, and the
//                                            fallback when the helper is off)
//
//  one interface for both, so the app never cares which is active:
//    list() · load(id, { preferDisk }) · save(project) · where()
//  when both hold a copy, the newer version wins and a browser-only change
//  is pushed to disk the next time the helper is up.
// ================================================================
(function (root) {
  "use strict";
  const DB = "null_projects", STORE = "projects";
  let dbPromise = null;
  function db() {
    if (!dbPromise) dbPromise = new Promise((resolve, reject) => {
      if (!root.indexedDB) return reject(new Error("IndexedDB isn't available"));
      const r = root.indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "id" });
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
    return dbPromise;
  }
  const done = r => new Promise((resolve, reject) => { r.onsuccess = () => resolve(r.result); r.onerror = () => reject(r.error); });
  async function idbGet(id) { return done((await db()).transaction(STORE).objectStore(STORE).get(id)); }
  async function idbAll() { return done((await db()).transaction(STORE).objectStore(STORE).getAll()); }
  async function idbPut(rec) {
    const t = (await db()).transaction(STORE, "readwrite");
    t.objectStore(STORE).put(rec);
    return new Promise((resolve, reject) => { t.oncomplete = () => resolve(true); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error); });
  }
  async function idbDelete(id) {
    const t = (await db()).transaction(STORE, "readwrite");
    t.objectStore(STORE).delete(id);
    return new Promise((resolve, reject) => { t.oncomplete = () => resolve(true); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error); });
  }
  const safe = async (fn, fallback) => { try { return await fn(); } catch (e) { return fallback; } };
  // newer version wins; same version: the longer patch log (a declined batch only grows the log)
  const newer = (a, b) => !b || a.state.version > b.state.version || (a.state.version === b.state.version && a.patchLog.length > b.patchLog.length);

  /* call(route, opts) -> json (the app's helper fetch); ready() -> true when a helper with project storage is up */
  function createStore(call, ready) {
    const summary = p => ({ id: p.state.id, name: p.state.meta.name, version: p.state.version, stage: p.state.meta.stage, updatedAt: p.state.updatedAt });
    return {
      where: () => (ready() ? "disk" : "browser"),

      async list() {
        const byId = {};
        for (const rec of await safe(idbAll, [])) if (rec && rec.project) byId[rec.id] = summary(rec.project);
        if (ready()) {
          const r = await call("/projects", { timeout: 15000 });
          for (const s of (r.ok && r.projects) || []) if (!byId[s.id] || s.version >= byId[s.id].version) byId[s.id] = s;
        }
        return Object.values(byId).sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
      },

      async load(id, opts) {
        const local = await safe(() => idbGet(id), null);
        let disk = null;
        if (ready()) { const r = await call("/project?id=" + encodeURIComponent(id), { timeout: 15000 }); if (r.ok) disk = r.project; }
        const lp = local && local.project;
        if (disk && (opts && opts.preferDisk || !lp || !newer(lp, disk))) {
          await safe(() => idbPut({ id, project: disk, savedAt: Date.now() }), false);
          return { project: disk, from: "disk" };
        }
        if (!lp) return { project: null, from: null };
        // changed while the helper was off: catch the disk copy up
        if (ready()) {
          const r = await call("/project", { method: "POST", body: JSON.stringify({ project: lp }), timeout: 15000 });
          return { project: lp, from: "browser", pushed: !!r.ok, conflict: r.status === 409 };
        }
        return { project: lp, from: "browser" };
      },

      // -> { ok, where: "disk" | "browser", conflict?, error? }
      async save(project) {
        const cached = await safe(() => idbPut({ id: project.state.id, project, savedAt: Date.now() }).then(() => true), false);
        if (ready()) {
          const r = await call("/project", { method: "POST", body: JSON.stringify({ project }), timeout: 15000 });
          if (r.ok) return { ok: true, where: "disk", file: r.file };
          if (r.status === 409) return { ok: false, conflict: true, error: r.error };
          if (cached) return { ok: true, where: "browser", error: r.error };
          return { ok: false, error: r.error || "couldn't save" };
        }
        return cached ? { ok: true, where: "browser" } : { ok: false, error: "no helper and no IndexedDB: nothing could be saved" };
      },

      // removes a project from NULL. on disk the helper moves it (and its threads) to data/deleted/, so it can be recovered by hand.
      // -> { ok, moved?, threads?, error? }
      async remove(id) {
        let r = { ok: true };
        if (ready()) {
          r = await call("/project/delete", { method: "POST", body: JSON.stringify({ id }), timeout: 15000 });
          // only "this project isn't on disk" counts as done. a helper without the route also answers 404,
          // and then nothing was deleted: say so instead of pretending
          if (!r.ok && !r.gone) return { ok: false, error: r.status === 404 ? "the helper running is older than this page: close NULL and open it from the shortcut" : r.error || "couldn't delete" };
          if (!r.ok) r = { ok: true };
        }
        await safe(() => idbDelete(id), false);
        return { ok: true, moved: r.moved, threads: r.threads || 0 };
      }
    };
  }

  root.NULL_STORE = { createStore };
})(typeof self !== "undefined" ? self : this);
