# NULL — Public Web Edition plan

**Status:** W1–W6 built 2026-11-26 (web build and leak test, `/api/chat`, Compute Bar, accounts and data, onboarding, Cloudflare Pages deploy); W7 (billing) planned. Going live needs your Supabase project and Cloudflare account: follow **Go live** under W6 as built.

**Ground rule:** the local `NULL.exe` setup stays exactly as it is. The web edition is a second build target (`web/`) made from the same engine files. It never reads `E:\NULL\data\` or `.env`, and never changes them.

---

## W1 as built

- **Fences.** `NULL.html` has 37 fences and `null_core.js` has 4. A local-only part is wrapped in `/* @local-only:start */ … /* @local-only:end */` (or `<!-- -->` in markup). Its web replacement sits right after it inside a comment, `/* @web-only:start … @web-only:end */`, so the local app never runs it.
  - Only whole lines were inserted. With the markers removed, both files are byte-identical to the version before W1, so `NULL.exe` runs exactly the same code.
- **`node web/build.js`** (`npm run build:web`) → `web/dist/`:
  - copies only the allow-listed files
  - removes local-only parts and switches on web-only parts
  - drops whole-line comments
  - renames the few identifiers that named a provider
  - loads `null_core.client.js` in place of the local core; that file has an empty `CORE_SYSTEM_PROMPT`, no persona examples and no model lists
  - `web/dist/` is git-ignored
- **What the web page has:**
  - **Model choice:** the two tiers NULL Core and NULL Deep, in the + menu, the badge and settings.
  - **Usage:** a COMPUTE card that says "shows once you're signed in" (W3 fills it).
  - **Settings:** no key, backup-provider or vault sections.
  - **Saving:** projects and chats are saved in the browser.
  - **Sending:** goes to `/api/chat` and says "null's web server isn't live yet" until W2.
- **`tests/web.test.js`** builds into a temp folder and checks:
  - the exact file list
  - no provider or model name, key pattern, local path, port, `.env` or archive mention in any shipped text file
  - no core-persona text or persona examples
  - no local-only settings
  - every script compiles, and the client core works
  - the fences are balanced
  - the local core still has everything `NULL.exe` needs

## W2 as built

- **`web/server/chat.js`: `handleChat(request, env, deps)`.** One function on web standards (Request, Response, fetch, streams), so the same file runs on Cloudflare, Vercel's edge runtime or Node 18+. Hooking it up to the chosen host is W6.
- **What the client sends:** `{ tier, messages, project, customInstructions, memories, styleLock, temperature }`.
  - Only user and assistant turns, as text. A client "system" turn, tool turns and images are dropped.
  - The last 40 turns, 48k characters in all (the newest always stays), 12k characters per turn, 256 KB per request.
  - The project fields are checked: mode and stage must be real ones, and the version a whole number.
- **The prompt is built on the server** by the same `null_core.js` `buildMessages`:
  1. `CORE_SYSTEM_PROMPT`
  2. the fenced custom instructions
  3. the mode rules and project digest
  4. memory
  5. then the persona examples and the conversation, with the style reminder

  A test proves that no client input can come before the core or add a second system message.
- **Models:** `MODEL_CORE` / `MODEL_DEEP` from env (Deep falls back to Core when unset). The hosted key `AI_API_KEY` goes only into the upstream `Authorization` header, and `AI_BASE_URL` is any OpenAI-compatible endpoint.
- **What goes back:** each upstream event is rebuilt so it carries only `delta.content`, `delta.reasoning` (counted, never shown), `finish_reason` and `usage {prompt_tokens, completion_tokens}`.
  - Model IDs, request IDs, fingerprints and provider fields are dropped, as are provider headers.
  - Provider errors become short generic messages: 429 → 503 "null is busy right now", anything else → 502.
- **Hooks for later steps:**
  - `deps.authenticate` (W4): no user = 401
  - `deps.reserve(user, tier, turn)` (W3): can move a turn down a tier, or refuse it with `{ error, status, compute }` before the provider is called
  - `deps.recordUsage(user, tier, usage)` (W3): runs after the stream ends
- **`web/dev-server.js`:** `web/dist` + `/api/chat` on 127.0.0.1, with a host check, for trying the web edition locally:

  ```
  node web/build.js
  node --env-file=web/.env.dev web/dev-server.js
  ```

  `web/.env.dev` is git-ignored; it holds `AI_BASE_URL`, `AI_API_KEY`, `MODEL_CORE` and `MODEL_DEEP`. `DEV_ALLOW_ANON=1` skips sign-in until W4.
- **The page:**
  - The web `buildApiMessages` (a new fence) sends only the conversation.
  - The web `streamModel` adds the project fields, custom instructions and memories.
  - Errors show the server's short message.
- **Tests (`tests/chat.test.js`, against a mock provider that answers like a real one):**
  - core first with only one system message; the fence holds
  - nothing about the provider or model in the stream, headers or errors
  - tier→model mapping, and the key only in the Authorization header
  - the reserve hook can downgrade or refuse a turn
  - bad requests are refused, and long chats are trimmed
  - the dev server's host check
- **Checked in a browser** through the dev server with a fake provider:
  - chat replies stream
  - a project batch became a proposal card and was approved as v2
  - a NULL Deep turn ran on the deep model
  - usage was recorded per tier

## W3 as built

- **`web/server/compute.js`:** the rules, as pure functions over a list of events, with a fake clock in the tests. Every number can be changed in env:

  | Setting | Default | Meaning |
  |---|---|---|
  | `COMPUTE_BUDGET` | 120000 | Weighted tokens per 3 hours, NULL Core |
  | `COMPUTE_WINDOW_HOURS` | 3 | The rolling window |
  | `DEEP_MULTIPLIER` | 5 | NULL Deep's budget |
  | `LIGHT_FACTOR` | 0.2 | Weight of a light-model turn |
  | `LIGHT_DAILY_CAP` | 200000 | Per user, rolling 24 h, light model only |
  | `GLOBAL_DAILY_CAP` | 20000000 | All users, rolling 24 h |
  | `BETA_START`, `BETA_DAYS` | unset, 14 | The launch beta |
  | `MODEL_LIGHT` | falls back to `MODEL_CORE` | The model used past 100% |

- **The rules:**
  - Weight = prompt tokens + 3 × reply tokens, × 0.2 on the light model.
  - The 3-hour window counts full-model turns. Light-model turns count only against the light daily ceiling, so a user always climbs back.
  - **Effective plan:** NULL Deep during the beta, or while `plan_until` is in the future; otherwise NULL Core.
  - A Core user who picks Deep runs on Core, and the card says why.
  - **At 100%:** Core moves to light. Deep moves to the Core model, then to light after one more base budget.
  - **Global cap reached:** 503, "paused for today". **Light ceiling reached:** 429, with the card's state. In both cases the model is never called.
- **Reserve, then settle:**
  - Before the model call, an estimate is reserved: prompt tokens + 700 × 3.
  - The store adds a reservation only if the window is still under the line. When a parallel request got there first, the server re-reads the window and the turn drops a tier.
  - After the reply, the real usage replaces the estimate. A stopped reply keeps its estimate.
- **Storage:** `memoryStore()` for the dev server and tests. `web/server/compute.sql` holds the Postgres version for Supabase: table `compute_events`, read-own-rows RLS, and `compute_add()` taking a per-user advisory lock with the same "only if under the limit" rule. **It isn't run yet: W4 applies and tests it on Supabase.**
- **The stream:** `/api/chat` opens with the compute state and closes with the updated one. The page learns the tier (core, deep or light), never the model.
- **`GET /api/compute?tier=`** shows the bar before the first message.
- **The page:**
  - **The ring** fills white, blue from 60%, red above 85%.
  - **The card** reads: COMPUTE · null core/deep (· launch beta), "3-hour limit", X% used (shown capped at 100%), "Resets in 1h 12m", or "Back to full speed / Back on NULL Deep in … · time".
  - **Notes** for the light model, a resting NULL Deep, the Pro-only Deep, and the beta end date.
  - **Refresh:** at load, after switching tier, and every minute.
- **Tests (`tests/compute.test.js`, 14):**
  - weights; rolling expiry with resets-in and back-at times
  - Deep's 5×, then Core, then light; a Core user asking for Deep
  - the beta window and a lapsed paid plan
  - both caps
  - estimate-then-settle and stopped turns
  - two parallel requests racing for the last of the budget (one full, one light)
  - the stream opening and closing with compute state; the light model past 100%, with no model name in the stream
  - the 429 path; `/api/compute`
- **Checked in a browser** through the dev server with a tiny budget: 0% → 46% → 92%, then the light model, with the card showing 100% and "Back to full speed in 2h 59m". After a reload, the card loaded its state from `/api/compute`.

## W4 as built

- **`web/server/schema.sql`** (apply it, then `compute.sql`, in Supabase's SQL editor):
  - **`profiles`:** custom instructions (max 2,000 characters), up to 100 memories, the age confirmation, plan and `plan_until`.
  - **`projects`:** keyed by owner + id, holding the state, version history and patch log, like the local files.
  - **`threads`:** keyed by owner + id, holding the whole thread.
  - **Row-level security** on all three: an account reaches only its own rows.
  - **Explicit grants:** accounts may update only `display_name`, `custom_instructions` and `memories`, so plan, `plan_until` and the age confirmation can't be changed from an account.
  - **The 13+ trigger** on `auth.users` refuses a sign-up without `{ "age_13_plus": true }`, even through a direct call to the auth API.
  - **`save_project()`** runs as the caller (row-level security applies) and keeps the local helper's 409 rule.
- **Tested on real Postgres** with PGlite (dev dependency `@electric-sql/pglite@0.5.16`, never shipped) in `tests/schema.test.js`. A small stand-in provides Supabase's `auth.users`, `auth.uid()` and the `anon` / `authenticated` / `service_role` roles. 10 tests:
  - two accounts can't read, overwrite or delete each other's projects, threads or profiles
  - a signed-out visitor reaches nothing
  - an account can't raise its plan or edit its age confirmation
  - sign-ups without 13+ are refused
  - `save_project` refuses older, divergent or shorter-log copies
  - the compute functions are server-only

  These tests found a real bug: `compute.sql` had a read-own policy but no grant, so its policy did nothing. Fixed with explicit grants.
- **`web/server/auth.js`:**
  - **`verifyToken`:** HS256 with `SUPABASE_JWT_SECRET`, or ES256/RS256 against `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`. It requires a valid signature, `exp`, role and audience `authenticated`, and a UUID subject; `alg: none` and everything else is refused.
  - **`supabaseAuth`:** sign up (always sends the 13+ flag; "check your email" when confirmation is on), sign in, refresh, sign out, over Supabase Auth's HTTP API.
  - **`devAuth`:** the same four calls in memory, signing real HS256 tokens, for the dev server and tests.
  - Web Crypto only, so it runs on any edge runtime.
- **`web/server/db.js`:**
  - **`supabaseDb`:** PostgREST with **the signed-in user's own token**, so row-level security applies even to the server's own queries.
  - **`memoryDb`:** in-memory, with the same owner rule and 409 rule.
  - **`supabaseComputeStore`:** uses the service key; server only.
- **`web/server/api.js`, `handleApi`:**
  - `/api/auth/signup|signin|refresh|signout`: sign-up needs `age13: true`, a real email and an 8–128 character password
  - `/api/me`
  - `/api/projects`, `/api/project` (GET/POST, validated with `null_state.js`, 409), `/api/project/delete` (also deletes that project's threads)
  - `/api/chats`, `/api/profile`
  - `/api/chat` and `/api/compute`: `/api/chat` now uses the account's **saved** custom instructions and memories, not what the page sends
  - The shapes match the local helper's, so the page's project and chat code didn't change.
- **The page** (new web-only fences; the local view is still byte-identical):
  - **The gate:** the NULL wordmark, email and password, "sign in / create account", and an **"i'm 13 or older"** checkbox to create an account. Decision 4 taken: a checkbox, not a date of birth.
  - **Session:** kept in `localStorage` and refreshed shortly before it expires. A 401 shows the gate again.
  - **Saving:** projects save to the account (the store's backend). Chats and memories sync with the same save code as the desktop app. Custom instructions go to the profile.
  - **Settings → ACCOUNT:** email, plan, **sign out**. Signing out flushes chats, then clears this browser's copies. A different email signing in clears them first too.
- **`web/dev-server.js`:** every `/api` route through `handleApi`. With `SUPABASE_URL`, `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` it uses your Supabase project; without them, accounts and data are in memory. The old "skip sign-in" switch is gone.
- **`tests/api.test.js`** (11): sign-up rules, sign-in/refresh/sign-out, forged, expired, unsigned, wrong-secret and wrong-role tokens, ES256 via published keys, two accounts isolated through every route, 401 without a token, 409 through the API, the saved profile reaching the prompt, and the exact requests both Supabase adapters send.
- **Checked in a browser** (dev server, in-memory accounts, fake provider):
  1. The gate shows, and sign-up without the tick is refused.
  2. Sign-up works; a project is approved (v2), a chat and custom instructions are saved, and all of it is back after a reload.
  3. Sign out empties this browser.
  4. A second account sees nothing of the first.

**What only you can do (before W6):**
1. Create a free Supabase project.
2. In its SQL editor, run `web/server/schema.sql`, then `web/server/compute.sql`.
3. Copy the project URL, the anon key and the service-role key into `web/.env.dev` (git-ignored). Add the JWT secret too if the project still signs tokens with HS256.

Then run the dev server against it. Not yet tried against a real Supabase project: the exact auth responses, the JWKS path, and PostgREST's upsert and `in.()` behaviour.

## W5 as built

- **`web/sample.js`:** the sample project, "Tutor marketplace (sample)", built through the real engine (`null_state.js`) with a fixed clock, so it's valid by construction and the same bytes every build.
  - Version 6, stage 03 Definition, 16 items and 5 links: requirements, two decisions, a conflict (video vs budget), a blocking question, a risk, two components, a milestone with three tasks.
  - Its history covers kickoff, stress test, scope cut and architecture, plus a 4-message kickoff thread.
- **`web/build.js`** now also writes `sample_project.json` and copies `web/pages/terms.html` and `privacy.html` (draft comments stripped). All three are in the leak scan.
- **The page** (web-only fences; local view still byte-identical to `77da961`):
  - **The gate:** the NULL logo, sign in / create account, the **"i'm 13 or older"** tick for sign-up, and links to terms and privacy.
  - **"load sample project":** shown on the empty screen only when signed in with no projects. One click copies the sample under a new id, saves it to the account with its thread, and opens it. The button then hides.
- **Terms and privacy pages are drafts.** Plain language, monochrome, the AI provider named only as a category. Every `[bracket]` (your name, contact email, region, price, governing law, the provider's data terms) is yours to fill in, and they should be reviewed before launch.
- **Visual parity:** the web page is the same `NULL.html`, so layout, grid, type, spacing and the Core/Deep pill are the same CSS. The web-only CSS only styles new elements (gate, sample button) and overrides nothing shared.
- **`tests/sample.test.js`** (8): the sample is valid, at v6 / stage 03, deterministic; a copy carries only the new id; the shipped JSON matches the engine's; the pages ship without comments; the gate links both and keeps the 13+ tick; the local page has no live sample button.
- **Checked in a browser** (dev server, in-memory accounts): the gate renders. A new account sees the button; one click opens the sample at v6 with its thread, and the button hides. After a reload, the project (new id) and thread are back from the account. The terms page renders.

## W6 as built

- **`functions/api/[[path]].js`:** the one Pages Function. Every `/api/*` route (auth, me, projects, project, chats, profile, chat, compute) goes to `web/server/pages.js` → `handleApi`. Wrangler bundles the server code into the Function at deploy time, so the core prompt and `null_core.js` are never served as files.
- **`web/server/pages.js`:**
  - **Production only:** Supabase for accounts, data and the compute bar, with the one hosted AI key. No in-memory fallback.
  - **Missing settings:** answers 503 ("null isn't set up yet") and logs only the *names* of the missing settings.
  - **Sign-in brake:** 20 sign-in or sign-up tries per visitor IP per 10 minutes, per running instance, then 429. Supabase Auth's own limits sit behind it.
  - **Crashes:** a plain 500 with no detail.
- **`web/server/db.js`:** works with both Supabase key styles. Legacy `service_role` JWTs go in both headers; new `sb_secret_…` keys go in `apikey` only.
- **`web/build.js` adds three files:**
  - `_routes.json`: only `/api/*` runs the Function. Static files are free and don't count against the 100,000-requests-a-day limit.
  - `_headers`: Content-Security-Policy (`'self'` only, no framing, no plugins), nosniff, no-referrer, HSTS, and a permissions policy with camera, microphone, location and payment off.
  - `404.html`: a monochrome error page.
- **`web/leak.js`:** one list of forbidden names and patterns, now also catching `sb_secret_` and `service_role`. It's used by the build test and by:
- **`web/check-deploy.js <url>`** (`npm run check:web -- <url>`): checks the live site like a visitor would.
  - Every served text file: no leaks and no core prompt.
  - Server files, `.env` and `package.json` are not reachable.
  - Security headers are present, and an unknown address returns 404.
  - `/api/me` and `/api/chat` answer 401 without a session; 503 means a missing setting.
- **`web/dev-server.js`** now applies `_headers` and the 404 page, so the policy is tried locally.
- **`tests/pages.test.js`** (13):
  - missing settings give 503 without naming them
  - the full API through the Function, including the 13+ refusal
  - the sign-in brake per IP and its rolling window
  - a crash gives a bare 500
  - production wiring calls only the project's Supabase
  - the Function file loads
  - routes and headers in the build, and nothing external in the page
  - the checker passes a clean site and catches a leak, an exposed file and a missing setting
- **Checked in a browser** under the real policy (dev server): sign-up with 13+, then "load sample project". No policy violations; `CSP`, `X-Frame-Options` and 404 confirmed. `check-deploy.js` against the dev server: all checks passed.
- **Not yet verified:** Wrangler's bundling of the Function, and the live Supabase and Cloudflare round trip. Both happen on your first deploy; `check:web` then confirms it.

### Go live

**Supabase** (supabase.com, free project):
1. Create a project and note its password. Pick the region closest to your users.
2. **SQL Editor → New query:** paste all of `web/server/schema.sql` → Run. Then do the same with `web/server/compute.sql`.
3. **Authentication → Sign In / Providers → Email:** keep Email on.
   - **Confirm email:** turn it **off** for the beta. Supabase's built-in mailer only delivers to your own team's addresses, a couple an hour.
   - If you want confirmation on, first set up custom SMTP under **Authentication → Emails → SMTP Settings** (Resend's free tier works).
4. **Authentication → URL Configuration:** set Site URL to `https://null-web.pages.dev`, or your custom domain.
5. **Project Settings → API Keys:** copy the **publishable** key (`sb_publishable_…`) and the **secret** key (`sb_secret_…`). The legacy anon and service_role keys work too. Copy the **Project URL** from Project Settings → Data API.
6. **Project Settings → JWT Keys:** if the current key is the **legacy JWT secret** (HS256), copy it. If it's an ECC (P-256) or RSA key, there's nothing to copy; NULL reads the public keys.
7. *(Optional, after a test)* **Authentication → Rate Limits:** if sign-ins from the site get "too many requests", raise the sign-up and sign-in limit. Every request reaches Supabase from Cloudflare's servers.

**Cloudflare** (dash.cloudflare.com, free account, no card):
1. In `E:\NULL`: `npx wrangler login` (opens your browser).
2. `npx wrangler pages project create null-web --production-branch main`. Your site will be `https://null-web.pages.dev`; use another name if that one is taken, and change it in the `deploy:web` script.
3. **Workers & Pages → null-web → Settings → Variables and Secrets → Production → Add.** Choose type **Secret** for the keys:

   | Name | Value |
   |---|---|
   | `SUPABASE_URL` | the Project URL, `https://<ref>.supabase.co` |
   | `SUPABASE_ANON_KEY` | the publishable key |
   | `SUPABASE_SERVICE_ROLE_KEY` | the secret key (**Secret**) |
   | `SUPABASE_JWT_SECRET` | only if step 6 showed a legacy HS256 secret (**Secret**) |
   | `AI_BASE_URL` | your AI provider's OpenAI-compatible base URL (ends in `/v1` or similar) |
   | `AI_API_KEY` | the one hosted key (**Secret**) |
   | `MODEL_CORE` | the NULL Core model id |
   | `MODEL_DEEP` | the NULL Deep model id (falls back to Core if unset) |
   | `MODEL_LIGHT` | the lightweight fallback model id (falls back to Core if unset) |
   | `BETA_START` | the launch moment, e.g. `2026-12-01T00:00:00Z`: NULL Deep is free for 14 days from it |

   **Models:** if a model is retired (404) or rate-limited (429), the server tries the next fast model the key serves and logs which one. A rate-limited model rests for as long as the provider asks. `MODEL_FALLBACKS` (comma-separated ids) replaces the built-in order. NULL Core uses light reasoning; NULL Deep uses full.

   Optional, with defaults: `COMPUTE_BUDGET` (120000), `COMPUTE_WINDOW_HOURS` (3), `DEEP_MULTIPLIER` (5), `LIGHT_DAILY_CAP` (200000), `GLOBAL_DAILY_CAP` (20000000), `BETA_DAYS` (14).
4. `npm run deploy:web`: builds, runs every test, then uploads `web/dist` and the Function. Settings only apply to deployments made after they're saved, so run this after step 3.
5. `npm run check:web -- https://null-web.pages.dev`: it must print "all checks passed".
6. Open the site in a private window: create an account with the 13+ tick, load the sample project, send one message.

## 1. What the codebase gives us

| Piece | Today (local) | Web edition |
|---|---|---|
| `null_state.js` | Project engine: validator, approval, undo, health, exports. Pure UMD, no I/O | **Reused as is**, in the browser and on the server. The server re-validates every save, as `null_helper.js` does today |
| `null_core.js` | `CORE_SYSTEM_PROMPT`, mode prompts, tag parsing, `buildMessages` | Parsing and tag stripping ship to the browser. **The prompt text ships only to the server** (§4) |
| `null_store.js` | `StorageAdapter`: helper disk + IndexedDB cache | Gets a third backend, `api`: `/api/projects` with the Supabase session. The interface stays the same |
| `NULL.html` | One-file UI: 4,498 lines, 143 provider mentions, 126 vault mentions | Same file, built with `TARGET = "web"`. Local-only blocks are stripped (§3) |
| `null_helper.js` | Serves the page, keys in `.env`, AI proxy, chats/projects on disk, vault | **Not shipped.** Its jobs move to serverless routes plus Supabase |
| `desktop/`, `Launch_NULL.vbs`, `dist/` | The Electron app | Not shipped, not touched |

---

## 2. What never leaves this PC

The build copies an **allow-list** into `web/dist/`, not "everything minus a block-list". So a file nobody thought of can't leak.

- **Ships:** the built `index.html`, `null_core.client.js`, `null_state.js`, `null_store.js` (all three with whole-line comments removed), `icons/`, `null_v2.ico`, `logo.png`, `null.webmanifest`. From W5 on, also `sample_project.json`, `terms.html` and `privacy.html`. That's all (the list lives in `web/build.js`).
- **Never ships:**
  - `data/`, `archive_roblox/`, `.env`, `shortcut-backup/`
  - `bridge_token.*`, `bridge_config.json`, `null_helper.*`
  - `Modelfile*`, `blobs/`, `*.bak.*`, `*.lnk`
  - `node_modules/`, `dist/`, `desktop/`, `tests/`
- **A build test fails the deploy** if `web/dist/` contains:
  - any key pattern (`gsk_`, `AIza`, `csk-`, `sk-or-`)
  - the text of `CORE_SYSTEM_PROMPT`
  - any provider or model name (`groq`, `gemini`, `cerebras`, `openrouter`, `qwen`, `llama`, `gpt-oss`, `kimi`)
  - any `E:\` path

---

## 3. The web UI: same NULL, fewer controls

`web/build.js` reads `NULL.html` and removes code fenced with `/* @local-only:start */ … /* @local-only:end */`. It also sets `window.NULL_TARGET = "web"`. Fencing the existing code is a one-time, mechanical change, and the local app keeps every line of it.

| Removed in the web build | Replaced with |
|---|---|
| Groq key field, backup providers (Gemini, Cerebras, custom), model switcher, model badge (`27B · deep`), Groq rate-limit usage card | A **Compute Bar** ring and card (§5). The think toggle stays as plain **deep / fast** |
| Obsidian vault toggle, vault export, vault actions | Nothing: Markdown downloads stay |
| Helper status, `E:\NULL\data` paths, the one-time migration, the Roblox archive step | Nothing |
| The streaming code for each provider | One `streamApi()` that calls `/api/chat` |

**Kept:**
- projects, threads, the four modes and six stages
- proposal cards, health, conflicts, history and restore
- exports, memory suggestions
- **Custom Instructions:** the same box and rules as local, saved to the user's profile

---

## 4. Backend: the prompt and the key stay on the server

**Hosting:**
- **Recommended: Cloudflare Pages + Pages Functions.** The free tier needs no card. Streaming works, and the time spent waiting on the AI doesn't count against the CPU limit.
- **Vercel works too,** but its free Hobby plan is for non-commercial use only. Keep that in mind if NULL ever earns money.

**Data: Supabase free tier** (Auth + Postgres with row-level security). A free project pauses after a week without activity: fine for a launch, worth knowing.

**`POST /api/chat`** — the only route that talks to a model.
1. **Check the user:** verify the Supabase session; no session gets 401.
2. **Build the prompt on the server, in a fixed order:**
   1. `CORE_SYSTEM_PROMPT` (server-only copy of `null_core.js`)
   2. the user's Custom Instructions from their profile, fenced with `customInstructionsBlock` (capped at 2,000 characters)
   3. the mode rules and project digest
   4. memory

   The same order as local today; nothing the client sends can come before the core.
3. **Limit what the client sends:** last N messages, 24k characters of history, one digest, max 8k tokens. Images off at launch.
4. **Ask the compute bar (§5)** which tier this request gets: full model, or the lightweight fallback.
5. **Call the provider** with the one hosted key from the Function's encrypted environment.
6. **Stream back only the text.** No provider headers, no model IDs. The response carries `compute: { pct, resetsAt, tier }`.
7. **Record the real token usage afterwards.**

**`/api/projects`, `/api/threads`, `/api/profile`:**
- CRUD on Supabase. Every project save runs `null_state.validateState` and the same `baseVersion`/409 guard as the helper.
- Row-level security, `owner = auth.uid()`, on every table, so one user can never read another's rows, even through a bug in our own route.

**Tables:**
- `profiles`: id, display name, custom instructions, `age_confirmed_at`
- `projects`: id, owner, `state` jsonb, version, updated_at
- `project_versions`, `patch_log`
- `threads`: id, owner, project_id, title, `messages` jsonb, updated_at
- `memories`
- `compute_events` (§5)

---

## 5. Compute Bar: a rolling 3-hour token budget, not a message count

- **Every call costs weighted tokens:** `weight = prompt_tokens × 1 + completion_tokens × 3`, times a tier factor (full model 1.0, lightweight 0.2). Long replies cost more than long questions, and a cheap model costs little.
- **One budget per user, per rolling 3 hours.** The starting value is a tunable env var, e.g. 120k weighted tokens.
  - `used% = sum(weight over the last 3 h) ÷ budget`.
  - **"resets in …"** = when the oldest event that keeps usage over the line drops out of the window.
- **The UI:** a ring next to send, plus a card: **`X% used · resets in 1h 12m`**. Bars go white, then blue from 60%, then red above 85%, like the local usage card. No provider or model names anywhere.
- **At 100%,** replies continue on the **lightweight model** (the card says "running on the light model until it frees up"). Two safety caps sit above that, to protect the key:
  - a per-user daily ceiling on the light tier
  - a **global daily spend cap** across all users. Past it, new chats pause with a clear message instead of a surprise bill.
- **Storage:**
  - `compute_events(user_id, at, weight, tier)`, indexed on `(user_id, at)`
  - a Postgres function `reserve_compute(user, estimate)`. It picks the tier atomically, so parallel requests can't both slip under the line.
  - The estimate is corrected with real usage after the stream ends.
- **A real constraint:** one hosted key means every user shares that key's own provider limits. Free tiers cap requests per day and tokens per minute **per key**. A public launch needs a paid tier, or a budget small enough that `users × budget` fits the key's limits. The spend cap above is the safety net either way.

---

## 5b. Tiers: NULL Core and NULL Deep

These two names are all the UI ever shows. The model behind each tier is chosen on the server; no vendor or model name reaches a page, a response or an error message.

| | **NULL Core** · free, permanent | **NULL Deep** · NULL Pro, $5/month |
|---|---|---|
| **For** | Fast everyday architect work and task breakdowns | Heavy multi-step reasoning: stress tests, scope cuts, architecture |
| **Model (server only)** | The fast main model (env `MODEL_CORE`) | A 120B-class model, or the 235B class for the heaviest turns (env `MODEL_DEEP`, `MODEL_DEEP_MAX`) |
| **3-hour Compute Bar** | The base budget (§5) | **5× the base budget** |
| **Saved projects** | Limited (proposed: 3; your call, §8) | Unlimited |
| **At 100% of the bar** | Continues on the lightweight model | Continues on the NULL Core model, then the lightweight model |

**Launch Beta.** For the first 14 days after launch, NULL Deep is unlocked for every account at no cost.
- `BETA_START` and `BETA_DAYS = 14` live in the server env, so the window can't be changed from a page.
- The card says "NULL Deep · free during the launch beta · ends <date>".

**How the server enforces it:**
- **Plan stored:** `profiles.plan` is `core` or `deep`, plus `plan_until`, set only by the billing webhook. It's never writable by the user; row-level security allows reads only.
- **Effective tier, per request:** `deep` if the beta is running or `plan_until` is in the future, otherwise `core`. `/api/chat` and `reserve_compute` both use it, so the budget (1× or 5×) and the model always match the plan.
- **Mode pick:** the user's "deep / fast" toggle becomes **NULL Deep / NULL Core**. A Core user who picks Deep sees what it is, plus "unlock with NULL Pro"; the request still runs on Core.
- **Project limit:** checked on create (`/api/projects`), not hidden in the UI.

**When the beta ends,** accounts without Pro drop to NULL Core. Nothing is deleted:
- projects over the Core limit stay readable and exportable, but can't be edited until one is removed or the user upgrades
- an email and an in-app note go out 3 days before the end

**Billing** comes after the beta works (step W7). Use a merchant-of-record service (Lemon Squeezy, or Paddle; Stripe if you'd rather handle sales tax yourself): checkout page → webhook → `profiles.plan`. Card details never touch NULL's servers.

**One legal point:** the sign-up gate is 13+, but most payment providers require the buyer to be 18 or older, or to have a guardian's consent. The Pro checkout should carry its own 18+ confirmation (§8).

---

## 6. Sign up / sign in (13+) and first run

**The gate** is one monochrome screen in NULL's style: `NULL` wordmark, email and password (Supabase Auth), "sign in / create account".
- Creating an account requires a **date of birth or an explicit "I'm 13 or older"** confirmation. Under 13 is refused, and nothing is stored for that attempt.
- Links to `terms.html` and `privacy.html`. These are needed before launch: what's stored, the AI provider as a processor, how to delete an account.
- Email confirmation is on. Sign-ups are rate-limited per IP.

**"Load Sample Project":**
- **The sample:** `sample_project.json`, a finished, valid project (e.g. "Tutor marketplace" at stage 03). It has a confirmed decision, an open conflict, a blocking question, a milestone with tasks, and a short kickoff thread.
- **How it's made:** generated by a script through `null_state.approveBatch`, so it's valid by construction. A test checks it with `validateState`.
- **One click** copies it into the user's account under a new ID and opens it, so a newcomer sees cards, health, history and exports straight away. It's also offered on every empty project list.

---

## 7. Build order (each step is testable on its own)

| Step | Work | Done when |
|---|---|---|
| **W1** ✅ | Fence local-only code in `NULL.html`; `web/build.js` with the allow-list; build test for leaks | `web/dist/` builds; the leak test passes; the local app is unchanged (all local tests pass) |
| **W2** ✅ | `/api/chat` with server-side prompt assembly, streaming, a mock provider for tests | A test proves the client can't place text before the core; no provider or model names reach the client |
| **W3** ✅ | Compute Bar: `compute_events`, `reserve_compute`, fallback tier, spend cap, the ring and card | Window math tested (rolling expiry, resets-in, 100% falls back, global cap pauses) |
| **W4** ✅ | Supabase Auth, 13+ gate, tables + RLS, `null_store` `api` backend, profile with Custom Instructions | Two test users can't see each other's data; saves keep the 409 guard |
| **W5** ✅ | `sample_project.json` + onboarding button; terms and privacy pages | A new account reaches a populated project in one click |
| **W6** ✅ | Deploy to Cloudflare Pages + Supabase; secrets in the dashboard, never in git; abuse limits; error pages; the NULL Core / NULL Deep tiers with the 14-day Launch Beta (§5b) | A public URL works from a clean browser; the leak test runs on the deployed files; the beta window and the tier budgets are tested |
| **W7** | NULL Pro billing: merchant-of-record checkout, webhook to `profiles.plan`, 18+ purchase confirmation, end-of-beta notices | A test purchase unlocks NULL Deep; a cancelled one returns to NULL Core without losing data |

---

## 8. Decisions that are yours

1. **Host:** Cloudflare Pages (recommended) or Vercel.
2. **Models:**
   - the full model and the lightweight fallback
   - the budget per 3 hours and the global daily cap
   - free provider tier at launch, or paid
3. **Sign-in:** email + password only, or also Google/GitHub sign-in through Supabase.
4. **Age gate:** date of birth or a checkbox for 13+. Date of birth is stricter but means storing one more personal detail.
5. **Tiers:** the NULL Core project limit (proposed 3); whether NULL Deep's 5× budget also gets its own daily ceiling; the billing service (Lemon Squeezy, Paddle or Stripe); the Pro checkout's 18+ confirmation.
6. **Name and domain** for the public site. Whether the Obsidian export becomes a ".zip of Markdown" download on the web.
