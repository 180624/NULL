# NULL

**The AI that remembers every decision behind your project.**

NULL is a blunt project architect. You talk a project through with it, and it proposes structured changes: requirements, decisions, risks, conflicts, open questions, tasks. Nothing is recorded until you approve it, and every approved change is versioned, so the project's history (what was decided, when, and why) is never lost.

It comes in two editions built from the same engine:

| | **Desktop** | **Web** |
|---|---|---|
| Runs | on your PC, as `NULL.exe` (Electron) | on Cloudflare Pages + Supabase |
| Data | `data/` next to the app, on your disk | your Supabase database, one account each |
| AI keys | yours, in `.env` | one hosted key, on the server only |
| Accounts | none | email sign-up, 13+ only |

---

## NULL for Windows (installer)

Download **NULL-Setup.exe** from the [latest release](https://github.com/180624/NULL/releases/latest). It's a native window onto the web edition: sign in with your NULL account (or create one, 13+). No API key is needed, and the installer contains none. It's built with `npm run dist:win` from [`desktop/cloud.js`](desktop/cloud.js).

## Desktop from source: run it on your machine with your own keys

**Needs:** Windows 10/11 and [Node.js](https://nodejs.org) 22 or newer.

```powershell
git clone <this repository> NULL
cd NULL
npm install
copy .env.example .env      # then put at least one AI key in .env
npm start                   # opens NULL in its own window
```

- **Keys:** edit `.env`, or paste them in NULL's Settings; the helper saves them to `.env`. They never reach the page and never go into git.
- **Your data** (projects, chats, memories) is saved in `data/` in the same folder.
- **Build `NULL.exe`:** `npm run build` makes `dist\NULL-win32-x64\NULL.exe`. `Launch_NULL.vbs` starts it, or falls back to `npm start`.

How it fits together: `desktop/main.js` opens the window and starts `null_helper.js`, a small local server on `127.0.0.1` only. The helper serves `NULL.html`, keeps the keys, forwards AI requests and saves your data. The engine (`null_state.js`) validates every proposed change; `null_core.js` holds the prompts.

## Web: host your own

The web edition is the same page built for the browser (`web/build.js`), with a server (`web/server/`) that holds the AI key and builds the prompt. It costs nothing on the free tiers of Cloudflare Pages and Supabase.

**Needs:** Node.js 22+, a free [Supabase](https://supabase.com) project, a free [Cloudflare](https://dash.cloudflare.com) account, and a key for any OpenAI-compatible AI provider.

### 1. Supabase
1. Create a project.
2. **SQL Editor:** run all of `web/server/schema.sql`, then all of `web/server/compute.sql`.
3. **Authentication → Sign In / Providers → Email:** turn **Confirm email** off, or set up custom SMTP first. The built-in mailer only reaches your own team.
4. **Authentication → URL Configuration:** set the Site URL to your site's address.
5. Copy the **Project URL**, the **publishable** key and the **secret** key. If **JWT Keys** shows a legacy HS256 secret, copy that too.

### 2. Cloudflare Pages
```powershell
npx wrangler login
npx wrangler pages project create <your-project-name> --production-branch main
```
In the dashboard, open **Workers & Pages → your project → Settings → Variables and Secrets → Production** and add every setting from [`web/.env.example`](web/.env.example). Use type **Secret** for the keys.

### 3. Deploy and check
Set your project name in the `deploy:web` script in `package.json`, then:
```powershell
npm run deploy:web                                   # build, run every test, upload
npm run check:web -- https://<your-project>.pages.dev
```
`check:web` checks the live site like a visitor would. It fails if any served file contains a key, a provider or model name, a local path or the core prompt; if server files are reachable; or if the security headers are missing.

### Try it locally first
```powershell
copy web\.env.example web\.env.dev      # fill in the AI lines; leave SUPABASE_* empty for in-memory accounts
node web/build.js
node --env-file=web/.env.dev web/dev-server.js
```
Then open `http://127.0.0.1:8790`.

## Tests

```powershell
npm test
```
The tests cover the engine, the prompts, the desktop helper, the web build and its leak scan, the API, row-level security on a real Postgres (PGlite), the compute bar and the chat server.

## Security

- **Keys:** never in the repository. The desktop app keeps them in `.env`; the web edition keeps them in the host's encrypted settings. `.gitignore` excludes `.env*` (except the examples), key and text files, data, logs and build output.
- **The web page** gets no keys, no provider or model names, and no core prompt. `web/build.js` ships an allow-list of files only, and the tests scan every one.
- **Accounts** reach only their own rows, enforced by Postgres row-level security, not just by the server code.

More detail: [`PUBLIC_WEB_PLAN.md`](PUBLIC_WEB_PLAN.md) (the web edition, step by step) and [`NULL_MASTER_SPEC.md`](NULL_MASTER_SPEC.md) (the whole design).

## License

[MIT](LICENSE): use it, change it, ship it, keep the copyright notice.
