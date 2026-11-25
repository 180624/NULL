// ================================================================
//  NULL web edition: accounts (step W4)
//  - verifyToken: checks the session token (a jwt) on every request. HS256 with SUPABASE_JWT_SECRET
//    (or DEV_JWT_SECRET for the dev server), or ES256/RS256 against the project's published keys
//  - supabaseAuth: sign up / sign in / refresh / sign out through supabase auth's http api. sign-up always
//    carries { age_13_plus: true }; the database refuses an account without it (schema.sql)
//  - devAuth: the same four calls, in memory, for the dev server and tests (no supabase needed)
//  web crypto only, no dependencies: runs on cloudflare, vercel's edge runtime and node.
// ================================================================
"use strict";
const subtle = globalThis.crypto.subtle;
const enc = new TextEncoder();

// base64url with btoa/atob only (web standard: no node Buffer, so this file runs on any edge runtime)
const b64url = bytes => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""); };
const unb64url = s => { const t = String(s).replace(/-/g, "+").replace(/_/g, "/"); const bin = atob(t + "===".slice((t.length + 3) % 4)); return Uint8Array.from(bin, c => c.charCodeAt(0)); };
const json64 = obj => b64url(enc.encode(JSON.stringify(obj)));
const parse64 = s => { try { return JSON.parse(new TextDecoder().decode(unb64url(s))); } catch (e) { return null; } };

async function hmacKey(secret, usage) { return subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, [usage]); }
async function signHS256(payload, secret) {
  const data = json64({ alg: "HS256", typ: "JWT" }) + "." + json64(payload);
  const sig = await subtle.sign("HMAC", await hmacKey(secret, "sign"), enc.encode(data));
  return data + "." + b64url(new Uint8Array(sig));
}

// published keys (asymmetric jwt signing), cached for 10 minutes
const jwksCache = new Map();
async function jwkFor(kid, env, fetchFn) {
  const url = String(env.SUPABASE_URL || "").replace(/\/+$/, "") + "/auth/v1/.well-known/jwks.json";
  let entry = jwksCache.get(url);
  if (!entry || Date.now() - entry.at > 600000) {
    const r = await fetchFn(url);
    if (!r.ok) return null;
    entry = { at: Date.now(), keys: ((await r.json()).keys || []) };
    jwksCache.set(url, entry);
  }
  return entry.keys.find(k => k.kid === kid) || null;
}

// -> { id, email } or null. never throws
async function verifyToken(token, env, fetchFn) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const head = parse64(parts[0]), body = parse64(parts[1]);
    if (!head || !body) return null;
    const data = enc.encode(parts[0] + "." + parts[1]), sig = unb64url(parts[2]);
    let ok = false;
    if (head.alg === "HS256") {
      const secret = env.SUPABASE_JWT_SECRET || env.DEV_JWT_SECRET;
      if (!secret) return null;
      ok = await subtle.verify("HMAC", await hmacKey(secret, "verify"), sig, data);
    } else if (head.alg === "ES256" || head.alg === "RS256") {
      const jwk = env.SUPABASE_URL && head.kid ? await jwkFor(head.kid, env, fetchFn || fetch) : null;
      if (!jwk) return null;
      const algo = head.alg === "ES256" ? { name: "ECDSA", namedCurve: "P-256" } : { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
      const key = await subtle.importKey("jwk", jwk, algo, false, ["verify"]);
      ok = await subtle.verify(head.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : "RSASSA-PKCS1-v1_5", key, sig, data);
    } else return null;   // "none" and anything else: refused
    if (!ok) return null;
    const now = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(body.exp) || body.exp <= now) return null;
    if (Number.isFinite(body.nbf) && body.nbf > now + 30) return null;
    if (body.role !== "authenticated") return null;
    if (body.aud !== undefined && body.aud !== "authenticated" && !(Array.isArray(body.aud) && body.aud.includes("authenticated"))) return null;
    if (typeof body.sub !== "string" || !/^[0-9a-f-]{36}$/i.test(body.sub)) return null;
    return { id: body.sub, email: typeof body.email === "string" ? body.email : "" };
  } catch (e) { return null; }
}

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,24}$/;
// what every provider returns to the page: a session, or "check your email", or a short error
const session = (s, email) => ({ access_token: s.access_token, refresh_token: s.refresh_token, expires_at: s.expires_at || Math.floor(Date.now() / 1000) + (s.expires_in || 3600), email: email || (s.user && s.user.email) || "" });
const short = m => String(m || "").replace(/[^\x20-\x7e]/g, "").slice(0, 160);

/* ---------- supabase auth over http ---------- */
function supabaseAuth(env, fetchFn) {
  const base = String(env.SUPABASE_URL).replace(/\/+$/, "") + "/auth/v1";
  const call = async (path, body, token) => {
    const r = await fetchFn(base + path, { method: "POST", headers: Object.assign({ "Content-Type": "application/json", apikey: env.SUPABASE_ANON_KEY }, token ? { Authorization: "Bearer " + token } : {}), body: JSON.stringify(body || {}) });
    let j = {};
    try { j = await r.json(); } catch (e) {}
    return { ok: r.ok, status: r.status, j };
  };
  const err = (r, fallback) => ({ error: short(r.j.msg || r.j.error_description || r.j.message || fallback), status: r.status >= 500 ? 502 : 400 });
  return {
    async signup(email, password) {
      const r = await call("/signup", { email, password, data: { age_13_plus: true } });
      if (!r.ok) return err(r, "couldn't create the account");
      if (r.j.access_token) return { session: session(r.j, email) };
      return { confirm: true };   // email confirmation is on: the account exists, the link is in the inbox
    },
    async signin(email, password) {
      const r = await call("/token?grant_type=password", { email, password });
      return r.ok ? { session: session(r.j, email) } : err(r, "wrong email or password");
    },
    async refresh(refreshToken) {
      const r = await call("/token?grant_type=refresh_token", { refresh_token: refreshToken });
      return r.ok ? { session: session(r.j) } : err(r, "signed out");
    },
    async signout(token) { await call("/logout", {}, token); return { ok: true }; }
  };
}

/* ---------- dev accounts in memory (dev server, tests). same tokens the real check verifies ---------- */
function devAuth(env, db) {
  const secret = env.DEV_JWT_SECRET;
  if (!secret) throw new Error("devAuth needs DEV_JWT_SECRET");
  const users = new Map(), refresh = new Map();
  const hash = async (pw, salt) => b64url(new Uint8Array(await subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: enc.encode(salt), iterations: 100000 }, await subtle.importKey("raw", enc.encode(pw), "PBKDF2", false, ["deriveBits"]), 256)));
  const issue = async u => {
    const exp = Math.floor(Date.now() / 1000) + Number(env.DEV_TOKEN_SECONDS || 3600);
    const rt = b64url(globalThis.crypto.getRandomValues(new Uint8Array(24)));
    refresh.set(rt, u.email);
    return { session: { access_token: await signHS256({ sub: u.id, email: u.email, role: "authenticated", aud: "authenticated", exp }, secret), refresh_token: rt, expires_at: exp, email: u.email } };
  };
  return {
    async signup(email, password) {
      if (users.has(email)) return { error: "that email already has an account", status: 400 };
      const id = globalThis.crypto.randomUUID(), salt = b64url(globalThis.crypto.getRandomValues(new Uint8Array(12)));
      users.set(email, { id, email, salt, pw: await hash(password, salt) });
      if (db && db.createProfile) await db.createProfile({ id });
      return issue(users.get(email));
    },
    async signin(email, password) {
      const u = users.get(email);
      if (!u || u.pw !== await hash(password, u.salt)) return { error: "wrong email or password", status: 400 };
      return issue(u);
    },
    async refresh(rt) {
      const email = refresh.get(rt);
      if (!email) return { error: "signed out", status: 400 };
      refresh.delete(rt);
      return issue(users.get(email));
    },
    async signout() { return { ok: true }; }
  };
}

module.exports = { verifyToken, supabaseAuth, devAuth, signHS256, EMAIL };
