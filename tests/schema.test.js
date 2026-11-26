// the web edition's database rules (W4), on real postgres (pglite): two accounts can't reach each other's rows,
// an account can't change its own plan, the 13+ gate holds at sign-up, save_project never overwrites a newer
// copy, and the compute functions stay server-only. a tiny stand-in for supabase's auth schema comes first.
"use strict";
const { test, describe, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const S = require("../null_state.js");

const SQL = f => fs.readFileSync(path.join(__dirname, "..", "web", "server", f), "utf8");
// what supabase provides: auth.users, auth.uid() from the request's jwt, and the three api roles
const SUPABASE_STANDIN = `
  create schema auth;
  create table auth.users (id uuid primary key default gen_random_uuid(), email text, raw_user_meta_data jsonb not null default '{}');
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
  grant usage on schema public, auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;`;

let db, A, B;
const NOW = "2026-12-01T10:00:00.000Z";
async function as(uid, fn) {
  await db.exec(uid ? "set role authenticated; select set_config('request.jwt.claim.sub', '" + uid + "', false);" : "set role anon; select set_config('request.jwt.claim.sub', '', false);");
  try { return await fn(); } finally { await db.exec("reset role;"); }
}
const q = (sql, params) => db.query(sql, params || []);
async function signUp(email, meta) { return (await q("insert into auth.users (email, raw_user_meta_data) values ($1, $2) returning id", [email, meta])).rows[0].id; }
const project = (id, text) => { let p = S.createProject({ id, name: "Tutor app", now: NOW }); if (text) p = S.approveBatch(p, { baseVersion: p.state.version, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text } }] }, { now: NOW }).project; return p; };
const save = p => q("select public.save_project($1, $2, $3, $4) as r", [p.state.id, p.state, p.versions, p.patchLog]).then(r => r.rows[0].r);

before(async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  db = new PGlite();
  await db.exec(SUPABASE_STANDIN);
  await db.exec(SQL("schema.sql"));
  await db.exec(SQL("compute.sql"));
  A = await signUp("a@example.test", { age_13_plus: true });
  B = await signUp("b@example.test", { age_13_plus: true });
});
after(async () => { if (db) await db.close(); });

describe("sign-up and profiles", () => {
  test("an account without the 13+ confirmation is refused by the database itself", async () => {
    await assert.rejects(signUp("kid@example.test", {}), /aged 13 and over/);
    await assert.rejects(signUp("kid2@example.test", { age_13_plus: false }), /aged 13 and over/);
    assert.equal((await q("select count(*)::int as n from auth.users where email like 'kid%'")).rows[0].n, 0);
  });
  test("each account gets a profile on the core plan, and sees only its own", async () => {
    const rows = await as(A, () => q("select id, plan, age_confirmed_at is not null as aged from public.profiles"));
    assert.deepEqual(rows.rows, [{ id: A, plan: "core", aged: true }]);
  });
  test("an account can edit its custom instructions, never its plan or age confirmation", async () => {
    await as(A, () => q("update public.profiles set custom_instructions = 'i build in godot' where id = $1", [A]));
    assert.equal((await q("select custom_instructions from public.profiles where id = $1", [A])).rows[0].custom_instructions, "i build in godot");
    await assert.rejects(as(A, () => q("update public.profiles set plan = 'deep' where id = $1", [A])), /permission denied/);
    await assert.rejects(as(A, () => q("update public.profiles set plan_until = now() + interval '1 year' where id = $1", [A])), /permission denied/);
    await assert.rejects(as(A, () => q("update public.profiles set age_confirmed_at = now() where id = $1", [A])), /permission denied/);
    const r = await as(A, () => q("update public.profiles set custom_instructions = 'hijack' where id = $1", [B]));
    assert.equal(r.affectedRows, 0, "B's profile is invisible to A");
    assert.equal((await q("select custom_instructions from public.profiles where id = $1", [B])).rows[0].custom_instructions, "");
  });
});

describe("two accounts can't see each other's data", () => {
  test("projects: A's project doesn't exist for B, for reading, overwriting or deleting", async () => {
    assert.deepEqual(await as(A, () => save(project("p_shared1", "Who pays?"))), { ok: true, version: 2 });
    assert.equal((await as(B, () => q("select * from public.projects"))).rows.length, 0);
    // B saving the same id creates B's own row; A's stays untouched
    assert.deepEqual(await as(B, () => save(project("p_shared1"))), { ok: true, version: 1 });
    assert.equal((await as(A, () => q("select version from public.projects where id = 'p_shared1'"))).rows[0].version, 2);
    assert.equal((await as(B, () => q("delete from public.projects where owner = $1", [A]))).affectedRows, 0);
    await assert.rejects(as(B, () => q("insert into public.projects (owner, id, version, stage, state) values ($1, 'p_planted1', 1, 'x', '{}')", [A])), /row-level security|permission denied/);
    assert.equal((await q("select count(*)::int as n from public.projects where owner = $1", [A])).rows[0].n, 1);
  });
  test("threads: the same isolation", async () => {
    await as(A, () => q("insert into public.threads (id, data) values ('t1', '{\"title\":\"a secret plan\"}')"));
    assert.equal((await as(B, () => q("select * from public.threads"))).rows.length, 0);
    assert.equal((await as(B, () => q("update public.threads set data = '{}' where id = 't1'"))).affectedRows, 0);
    assert.equal((await as(A, () => q("select data->>'title' as t from public.threads"))).rows[0].t, "a secret plan");
  });
  test("signed out (anon) reaches nothing", async () => {
    await assert.rejects(as(null, () => q("select * from public.projects")), /permission denied/);
    await assert.rejects(as(null, () => q("select * from public.profiles")), /permission denied/);
    await assert.rejects(as(null, () => q("select public.save_project('p_x1', '{}', '[]', '[]')")), /permission denied/);
  });
});

describe("save_project keeps the 409 rule", () => {
  test("an older version, the same version with other content, or a shorter log is refused", async () => {
    const v1 = project("p_guard1"), v2 = project("p_guard1", "Who pays?");
    const v3 = S.approveBatch(v2, { baseVersion: 2, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text: "When?" } }] }, { now: NOW }).project;
    const other = project("p_guard1", "Something else?");
    await as(A, async () => {
      assert.equal((await save(v3)).ok, true);
      assert.deepEqual(await save(v1), { ok: false, conflict: true, version: 3 });
      assert.deepEqual(await save(other.state.version === 2 ? v2 : other), { ok: false, conflict: true, version: 3 });
      const declined = S.approveBatch(v3, { baseVersion: 3, mode: "architect", ops: [{ op: "add_item", kind: "question", item: { text: "Nope?" } }] }, { now: NOW, approved: [] }).project;
      assert.deepEqual(await save(declined), { ok: true, version: 3 }, "a log-only update is fine");
      assert.equal((await save(v3)).conflict, true, "the shorter log is the older copy");
    });
  });
  test("the state's id must match, and a signed-out caller can't save", async () => {
    const p = project("p_guard2");
    await assert.rejects(as(A, () => q("select public.save_project('p_other2', $1, '[]', '[]')", [p.state])), /differ/);
  });
});

describe("compute functions stay server-only", () => {
  test("accounts can read their own compute rows but can't call the functions", async () => {
    await q("select compute_add($1, 'core', 500, now() - interval '3 hours', 1000)", [A]);
    assert.equal((await as(A, () => q("select weight from compute_events"))).rows[0].weight, 500);
    assert.equal((await as(B, () => q("select * from compute_events"))).rows.length, 0);
    await assert.rejects(as(A, () => q("select compute_add($1, 'core', 1, now(), 1000000)", [A])), /permission denied/);
  });
  test("the server's role (service_role) can call every compute function, without relying on default grants", async () => {
    await db.exec("set role service_role;");
    try {
      const id = (await q("select compute_add($1, 'core', 10, now() - interval '3 hours', 1000000) as id", [B])).rows[0].id;
      assert.ok(id);
      await q("select compute_settle($1, 12)", [id]);
      assert.ok((await q("select * from compute_user_events($1, now() - interval '1 day')", [B])).rows.length >= 1);
      assert.ok(Number((await q("select compute_global_weight(now() - interval '1 day') as w")).rows[0].w) >= 12);
    } finally { await db.exec("reset role;"); }
  });
  test("compute_add refuses once the window is at the limit", async () => {
    const id = (await q("select compute_add($1, 'core', 600, now() - interval '3 hours', 1000) as id", [B])).rows[0].id;
    assert.ok(id);
    assert.equal((await q("select compute_add($1, 'core', 600, now() - interval '3 hours', 600) as id", [B])).rows[0].id, null);
    assert.ok((await q("select compute_add($1, 'light', 600, now() - interval '3 hours', 600) as id", [B])).rows[0].id, "light turns skip the window check");
  });
});
