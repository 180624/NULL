# NULL — Master Specification v1.3 (final, approved)

> **NULL — The AI that remembers every decision behind your project.**
>
> **Status:** approved 2026-11-25 · supersedes all earlier plans.
> **v1.3:** records the answers to open questions Q2, Q4, Q5, Q6 and Q7 (see A10). Phases 0–6 are built (see A9).
> **Structure:**
> - **Part A** is the locked specification.
> - **Part B** is the full codebase audit (`CODEBASE_AUDIT.md`, v1.0), kept as reference.
>
> **Precedence rule:** where Part B §9 (recommended target architecture) differs from Part A (op names, file names, stage names, undo depth), **Part A wins.**

---

# Part A — Locked specification

## A1. Identity and purpose

NULL turns messy ideas into structured, evolving project blueprints. It:
- remembers confirmed decisions
- tracks assumptions
- surfaces unresolved questions
- challenges contradictions
- keeps the project's architecture current as the project changes

NULL is a **thinking and planning tool**, not a code writer. It does not compete with Claude Code or Codex. Its Execution Blueprint is what you hand to them.

## A2. UX and tone rule

| Surface | Voice |
|---|---|
| **Chat replies** | Blunt, confident, direct. Challenges weak ideas, flags contradictions, refuses to be a yes-man. |
| **Anything stored or exported** (Project State text, patch items, `PROJECT_BLUEPRINT.md`, `TASKS.md`, `DECISION_LOG.md`) | Strictly neutral, concise, technically precise. Normal capitalization, no persona, no jokes. |

- **Confirmed decisions are authoritative.** NULL may argue *before* a decision is confirmed, and may later propose reopening one with a reason. It never ignores, quietly rewrites or works around a confirmed decision.
- **Enforcement:**
  - The mode prompts state the rule.
  - The validator rejects patch text that breaks hard limits: length caps, and no markdown headings inside item fields.
  - The export templates are fixed code, not AI text, so the docs stay neutral even if the model slips.

## A3. Projects, threads and state (separation rule)

```
Project ──┬── project_state.json   (ONE authoritative knowledge document)
          ├── Thread "kickoff"     ┐
          ├── Thread "pricing"     ├─ chats: discussion only, never knowledge by themselves
          └── Thread "stress #2"   ┘
```

- **One project owns many threads.** The MVP includes creating, naming, renaming and switching threads.
- **Every thread reads the same Project State** (through a compact digest) and can **propose** patches against it.
- **Chat never changes knowledge.** Casual discussion, however confident, does not change confirmed project knowledge. The only way into `project_state.json` is **State Patch → validation → user approval**.
- **Every patch records** `sourceThreadId` and `sourceMessageId`. So every decision traces back to the conversation it came from, and the Decision Log can link to it.
- **Threads are not state.** Deleting a thread never deletes knowledge that came from it; the provenance link shows "thread deleted".
- **Chats outside any project** (scratch chats) stay available and can never propose patches.

## A4. Four modes

The mode applies to the current thread. It is chosen from the `+` menu or by slash command, and it is recorded on every patch.

- **Stored per thread** (Phase 4). A new thread starts in Architect. A mode picked before the first message becomes that thread's mode. Scratch chats have no mode.
- **The thread's mode is authoritative.** The app passes it to the validator, and a batch whose `mode` label doesn't match it is refused at step 3 (`mode_mismatch`). So a Stress Test thread can't escape its allow-list by writing `"mode":"architect"`. The patch log records the thread's mode.

| Mode | Command | Job | May propose (see A6) |
|---|---|---|---|
| **Architect** | `/architect` | Build structure: requirements, components, decisions, milestones, tasks | all AI ops |
| **Stress Test** | `/stress` | Attack the plan: contradictions, risky assumptions, missing questions | `add_item` (assumption, question, conflict, risk), `link`, `update_item` on open questions and assumptions only |
| **Scope Cut** | `/scope` | Shrink to what matters | `retire_item`, `update_item` (priority/status of requirements, milestones, tasks), `add_item` (decision, as *proposed*) |
| **Deconstruct** | `/deconstruct` | Break an idea, decision or component into parts | `add_item`, `link`, `split_item` |

The allow-list is enforced **in code** by the validator. The prompt describing it is only guidance.

## A5. Six-stage lifecycle

`01_INTAKE → 02_INTERROGATION → 03_DEFINITION → 04_ARCHITECTURE → 05_EXECUTION_BLUEPRINT → 06_EVOLUTION`

| Stage | Question it answers | Typical content |
|---|---|---|
| 01_INTAKE | What is this? | Raw idea, sources, one-liner |
| 02_INTERROGATION | What don't we know? | Questions, assumptions |
| 03_DEFINITION | What exactly are we building? | Requirements, confirmed decisions, scope |
| 04_ARCHITECTURE | How does it fit together? | Components, data, integrations, dependencies |
| 05_EXECUTION_BLUEPRINT | In what order? | Milestones, tasks, dependencies, hand-off docs |
| 06_EVOLUTION | What changed? | Superseded decisions, re-validated assumptions |

- The AI may *propose* a stage change (`propose_stage`). **Only you set the stage** (`set_stage`, human-only).
- **Readiness hints are soft.** For example: "3 blocking questions open before 03_DEFINITION is done". They never hard-block, and moving backwards is allowed.
- All four modes work in every stage. The stage changes what the prompt focuses on.
- **Readiness** (Phase 4) is the pure function `readiness(state)`, which returns `{ stage, next, ready, hints[] }`. Per stage:
  - 01: a one-liner, and something captured
  - 02: questions and assumptions exist, and every high-risk assumption has a way to test it
  - 03: a must-have in scope, a confirmed decision, no decisions left only proposed
  - 04: components exist, each with a role
  - 05: milestones and tasks exist, and every task belongs to a milestone
  - after 01: blocking questions and open conflicts always count

## A6. AI proposes, code validates

### A6.1 Patch batch format

The AI's reply contains normal prose for the user, plus at most **one** hidden tag:

```
[[STATE_PATCH_BATCH: {"baseVersion":14,"mode":"architect","summary":"adds auth component, 2 open questions","ops":[
  {"op":"add_item","kind":"component","ref":"n1","item":{"name":"Auth service","role":"Issues and verifies sessions"}},
  {"op":"add_item","kind":"question","ref":"n2","item":{"text":"Is SSO required at launch?","blocking":true}},
  {"op":"link","from":"n1","rel":"depends_on","to":"C-2"},
  {"op":"update_item","id":"A-4","set":{"risk":"high"}}
]}]]
```

- **The app adds:**
  - `sourceThreadId`, `sourceMessageId` and `proposedAt`. The AI never supplies these.
  - **Real IDs** such as `D-12` or `Q-9`, in place of the model's temporary `ref`s (`n1`, `n2`).
- **The model only references IDs** that appear in the state digest, or `ref`s defined earlier in the same batch.
- **Parsing reuses the existing tag machinery** in `null_core.js`:
  - `parseTagJson` for lenient JSON repair
  - `stripTags` to hide the tag, including while it is still streaming

### A6.2 Operations

**AI-proposable** (subject to the mode allow-list in A4):

| Op | Effect |
|---|---|
| `add_item` | New decision, assumption, question, requirement, constraint, component, milestone, task, conflict, risk or source. An AI-proposed decision is recorded **confirmed** only when you tick it (Q2); unticked, it isn't recorded and stays in the patch log |
| `update_item` | Change fields of an existing item. It can never set a human-only status (below) |
| `link` / `unlink` | Relations: `depends_on`, `supersedes`, `resolves`, `relates_to`, `part_of` |
| `retire_item` | Mark an item `cut` or `dropped`, with a reason. It is never deleted |
| `split_item` | Replace one item with several (the original becomes `split` with links to its parts) |
| `propose_rejection` | Suggest that a proposed or confirmed decision be rejected, with a reason (the rejection itself is human-only) |
| `propose_stage` | Suggest a stage change, with a reason |

**Human-only.** These come from UI buttons, never from AI patches. A batch containing one is **rejected whole**.

`confirm_decision`, `reject_decision`, `reopen_decision`, `resolve_conflict`, `dismiss_conflict`, `set_stage`, `delete_item`, `restore_version`, plus editing the text of a confirmed decision.

### A6.3 Validation pipeline (deterministic, `null_state.js`)

A batch passes these checks in order. Any failure rejects the **whole batch** (atomic), with a clear reason shown to the user and fed back to the model on the next turn.

1. **Parse:** valid JSON in the batch shape.
2. **Schema:**
   - known ops and kinds
   - valid enums
   - required fields present
   - text length caps
   - no unknown fields
3. **Permissions:**
   - no human-only ops
   - every op is in the current mode's allow-list
4. **References:**
   - every `id` exists
   - every `ref` is defined earlier in the batch
   - no link to a retired or deleted item unless it is `supersedes`
5. **Duplicates:**
   - no identical op twice in one batch
   - no `add_item` whose normalized text matches an existing live item of the same kind
   - no two ops in one batch modifying the same field of the same item
6. **Cycles:** after a dry-run apply, the `depends_on` / `part_of` graph must stay acyclic (depth-first search).
7. **Concurrency guard (`baseVersion`):**
   - Must equal the current version.
   - If it is older, the batch is **rebased only if none of its ops touch items changed since `baseVersion`**. Otherwise it is marked `stale`, and NULL is asked to re-propose against the current state.
8. **Classification:** every op is shown for approval and nothing is ever auto-applied. Each op is classed **low-risk** (pre-ticked) or **consequential** (unticked) for the approval card (A6.4).

### A6.4 Approval

- The **Patch Preview card** shows each op as a **before → after** line in plain language, with a checkbox.
- **Default ticks (Q2):**

  | Pre-ticked: low-risk, additive (1-click confirm) | Unticked: consequential, needs an explicit tick |
  |---|---|
  | `add_assumption` = `add_item` kind `assumption` | `confirm_decision`: an AI-proposed decision (`add_item` kind `decision`). Ticking it **is** your confirmation; the AI still can't mark anything confirmed itself |
  | `add_question` = `add_item` kind `question` | `supersede_decision` = `link` with `rel: supersedes` between decisions |
  | `upsert_task` = `add_item` / `update_item` on a `task` | `add_constraint` = `add_item` kind `constraint` |
  | | `propose_rejection` |
  | | `record_conflict` = `add_item` kind `conflict` |
  | | `propose_stage` |

  Every other op (`update_item` on non-task items, `link`/`unlink`, `retire_item`, `split_item`, other `add_item` kinds) starts **unticked**. When in doubt, the default is unticked.
- Buttons: **Approve selected**, **Approve all**, **Reject**.
- Approving a subset re-runs steps 4–7 on that subset. Ops that depend on an unticked op are unticked automatically, and the reason is shown.
- The approved set is applied **atomically**: all of it, as one new version, or none of it.
- Rejected and stale batches go to the **patch log**, together with the thread they came from.

### A6.5 Versions and forward-only Undo

- Every applied batch or human action creates **version N+1** with a full snapshot.
- The last **30 versions** are kept for restore. The patch log is kept in full.
- **Undo is forward-only.** Restoring v7 while at v10 creates **v11**, whose content equals v7, with the history note "restored from v7". v8–v10 stay in history, and nothing is ever rewritten.

### A6.6 Conflicts

- **Structural conflicts** are detected by code after every version. Examples:
  - a confirmed decision depends on a superseded or retired item
  - a requirement is `must` but `cut`
  - a question is answered but still `blocking`
  - a task belongs to a cut milestone
- **Semantic conflicts** (two items that contradict in meaning) are proposed by the AI as `conflict` items.
- **Only you resolve or dismiss** a conflict (human-only).

### A6.7 Project Health (deterministic)

| Indicator | Rule |
|---|---|
| ● **Healthy** | 0 open conflicts, 0 blocking questions, 0 high-risk unvalidated assumptions |
| ◐ **Attention** | any open conflict, blocking question or high-risk assumption, but under the red thresholds |
| ○ **At risk** | ≥ 3 open conflicts, **or** a confirmed decision in a structural conflict, **or** ≥ 5 blocking questions at or after 03_DEFINITION |

Hovering the indicator always lists the reasons. The same state always gives the same health.

## A7. Deterministic Markdown exports

A pure function, `exportMarkdown(state)`, produces three files:

| File | Contents |
|---|---|
| `PROJECT_BLUEPRINT.md` | Overview, stage, requirements (in/out of scope), architecture (components + dependencies), open questions, assumptions, open conflicts |
| `TASKS.md` | Milestones → tasks in dependency order, with status and blockers; ready to hand to Claude Code or Codex |
| `DECISION_LOG.md` | Every decision with status, rationale, supersedes/superseded-by, source thread, and version confirmed |

**Determinism rules:**
- Items are sorted by ID (and tasks by dependency order, then ID).
- The templates are fixed.
- There is no "generated now" timestamp in the body. The state `version` is used instead.
- The same state always produces byte-identical files.

Each file starts with YAML front-matter (`project`, `version`, `stage`) and the line *"Generated by NULL from project_state.json. Edit in NULL; changes here are overwritten."*

**Output targets (Q5):**
- **Default:** a deterministic `.md` **browser download**. This always works, with or without the helper.
- **Optional:** save into the existing Obsidian vault at `NULL/<project>/`, in **overwrite** mode, only when the local helper is running.
  - Built in Phase 5 as `POST /project/vault-export` (helper v5).
  - **The helper builds the files itself** from the project on disk, so the page can never make it write other content.
  - **It writes only the three files**, only into `<vault>/NULL/<project name made safe>/`.
  - **It only replaces a file that NULL generated for this same project.** It checks for the "Generated by NULL" line and the `project_id`. Your own note with the same name, or another project of the same name, gets a 409 and nothing is written.
  - **The page sends the version it shows.** If disk has moved on, the export is refused, and the page reloads the disk copy.
  - An unchanged file isn't rewritten, so a repeat export reports "nothing changed".

**`TASKS.md` as a hand-off (Phase 5).** It starts with a `## Hand-off` section for a coding agent:
- how to work through it: milestones in order, dependencies first
- the project one-liner, stage and version
- pointers to the other two files
- four neutral rules:
  - confirmed decisions are fixed
  - don't guess open questions; stop and ask
  - mark progress in NULL, not in this file
- the active constraints and the blocking questions

The plan follows under `## Plan`, with milestones as `###`.

## A8. Storage (Q7)

- **The document:** `project_state.json` is the single authoritative knowledge document. It is always exportable and importable as that exact file.
- **Primary location:** disk, written by the local Node.js helper (`null_helper.js`). `data/` is git-ignored.
  - Layout (fixed in Phase 3): `E:\NULL\data\projects\<project-id>\` holds `project_state.json`, `versions.json` and `patch_log.json`.
  - `project_state.json` is written last, so it is the commit point.
  - The helper validates every file with `null_state.js` before writing it.
  - It refuses (409) to overwrite a newer version, so two NULL windows can't silently clobber each other.
- **Fallback:** if NULL is opened without the helper, the same data goes to **browser IndexedDB**.
  - Both locations sit behind one `StorageAdapter` interface (`load`, `save`, `listVersions`, `appendPatchLog`, …), so the rest of the app never knows which one is active.
  - The UI shows which store is in use.
- **Alongside the state (per project):** the version snapshots (last 30) and the patch log.
- **Threads:** chat threads carry their project ID.
  - **Phase 3:** they were stored with the other chats in browser storage.
  - **Since Phase 6:** every chat is its own file in `E:\NULL\data\chats\<id>.json`, written by the helper. Only the chats that changed are sent.
  - The "About me" memories live in `data\profile.json`.
  - Settings and UI preferences stay in the browser storage of NULL's own address. They aren't secret, and no other page can read them there.
- **Sync rule:** when disk and browser both hold a project, the newer version wins. A change made while the helper was off is pushed to disk the next time the helper is running.
- **Keys (done in Phase 6):** API keys live in `E:\NULL\.env`, written and read only by the helper.
  - The page only learns whether a key is set and its last 4 characters.
  - `.env` is git-ignored. Keys stay out of every export and out of git.

## A9. Phased build order

| Phase | Scope | Done when |
|---|---|---|
| **0** ✅ | Safety net: secret file removed from the project, `.gitignore`, `git init`, baseline commit | Done 2026-11-25 |
| **1** ✅ | Remove Roblox Studio code in the order given in Part B §6.3. **Keep and decouple** the Obsidian vault and Markdown export support (vault startup separated from Studio polling; vault actions moved out of the agent loop). Uninstall the installed plugin. Remove the plugin source and benchmark (they remain in git history, commit `c47f458`). Archive the old chats once to `archive_roblox/` (Q6). | Done 2026-11-25. The app boots with no Studio code, and chat, backups, attachments and the vault still work |
| **2** ✅ | Approved at the checkpoint 2026-11-25. `null_state.js` (schema, patch validator, apply, forward Undo, structural conflicts, Project Health, digest, `exportMarkdown`). Unit-tested in Node (`node --test`) **before any AI integration**. | Tests cover: stale `baseVersion`, duplicate ops, invalid references, circular dependencies, human-only op rejection, mode allow-lists, conflicts, forward Undo (v10 → restore v7 → v11), 30-version cap, byte-identical exports. **Verification checkpoint with you before Phase 3.** |
| **3** ✅ | Built 2026-11-25, plus the `StorageAdapter` (`null_store.js`: disk through the helper, IndexedDB fallback). AI proposals in **Architect** mode: `[[STATE_PATCH_BATCH]]` in the prompt and parser, state digest, before → after **Approve/Reject Patch Preview** cards, patch log, **multi-thread project switcher** (create, name, switch) | A messy idea becomes a structured state with no change applied without your click |
| **4** ✅ | Built 2026-11-25. Stress Test, Scope Cut, Deconstruct (prompts plus allow-lists); 6-stage lifecycle UI (stage strip, `propose_stage` / `set_stage`, readiness hints) | All modes work on the same project |
| **5** ✅ | Built 2026-11-25. Deterministic Markdown exports (the 3 files), vault overwrite mode, conflict list, Health indicator, version timeline with restore | Exports are byte-stable; health is explained |
| **6** ✅ | Built 2026-11-25. Local backend key security: serve NULL from the local helper (own origin, closed CORS), move keys into `.env` on the helper side (Q7), migrate data (a one-time automatic move from the old page); plus hardening (memory and vault-write proposals, mode benchmark) | Keys are no longer readable by other local pages |

## A10. Recorded decisions (answers to Part B §13)

| # | Question | Decision |
|---|---|---|
| Q1 | Chats vs projects | One project owns many threads (A3) |
| Q2 | Approval granularity | Low-risk additive ops are pre-ticked; consequential ops are unticked (A6.4) |
| Q3 | Persona scope | Blunt in chat, neutral in every stored or exported document (A2) |
| Q4 | Backup providers | Keep Cerebras and the custom OpenAI-compatible endpoint alongside Groq + Gemini |
| Q5 | Export destination | `.md` browser download by default; optional `NULL/<project>/` in the existing vault when the helper is running (A7) |
| Q6 | Old Roblox chats | Archived once to `E:\NULL\archive_roblox\` (git-ignored) and cleared from the active UI. Done in Phase 1, on the first launch with the helper running |
| Q7 | Where `project_state.json` lives | Disk at `E:\NULL\data\` through the helper, with an IndexedDB fallback behind a `StorageAdapter`; keys go to `.env` on the helper side (A8) |

## A11. Engine reference (`null_state.js`, Phase 2)

**Shapes**

- **`project`** = `{ format: "null-project", schema: 1, state, versions[≤30], patchLog[] }`. The project container.
- **`state`** (= `project_state.json`) = `{ schema, id, version, createdAt, updatedAt, meta: { name, oneLiner, stage }, counters, items[], links[] }`.
  - Items are sorted by ID.
  - Links are `{ from, rel, to }`.
- **Item kinds and ID prefixes:**
  - decision `D`, requirement `R`, constraint `K`, assumption `A`, question `Q`
  - risk `RK`, component `C`, milestone `M`, task `T`, conflict `X`, source `S`
- **IDs are never reused**, even after a delete or a restore.
- **Every item records** `createdIn` / `updatedIn` (versions) and `origin: { threadId, messageId }` when it came from a chat.
- **"Dead" statuses** (kept for history, ignored as live knowledge):
  - `cut`, `dropped`, `rejected`, `superseded`, `split`, `dismissed`

**Functions**

| Function | What it does |
|---|---|
| `createProject({ id, name, oneLiner })` | New project at v1, stage `01_INTAKE` |
| `parseBatch(text \| object)` | Pulls the single `[[STATE_PATCH_BATCH: …]]` out of a reply. Tolerates sloppy JSON |
| `validateBatch(project, batch, { actor })` | Runs steps 1–8. Returns `ok`, `status` (`valid` / `rejected` / `stale`), errors with step numbers, and per-op `label`, `preTicked` and `describe` (before → after) for the approval card |
| `approveBatch(project, batch, { approved, sourceThreadId, sourceMessageId })` | The **only** way a batch changes state. Auto-unticks ops that need unticked ones, re-validates the subset, applies it atomically as one new version, and logs everything |
| `applyHuman(project, action)` | Human buttons: `confirm_decision`, `reject_decision`, `reopen_decision`, `resolve_conflict`, `dismiss_conflict`, `set_stage`, `delete_item`, `edit_item` |
| `restoreVersion(project, n)` / `undo(project)` | Forward-only: restoring v7 at v10 creates v11 |
| `findConflicts(state)` / `health(state)` | Structural conflicts, and Health with its reasons |
| `readiness(state)` | Soft stage hints (A5). Never blocks anything |
| `digest(state, { maxTokens })` | The compact view each prompt carries, urgent items first |
| `exportMarkdown(state)` | `PROJECT_BLUEPRINT.md`, `TASKS.md`, `DECISION_LOG.md`, byte-stable |
| `diffSummary(older, newer)` | One version's changes as short lines (`+ Q-2 question: …`, `~ R-2 priority must → could`, `stage A → B`), for the timeline |
| `serializeState(state)` | The bytes of `project_state.json` (sorted keys) |
| `validateState(state)` | Checks a file loaded from disk or IndexedDB |

**Rules worth knowing**

- **No clock reads when you pass a time.** Every function takes `now`, so the tests use a fixed clock.
- **Inputs are never mutated.** Every function returns a new project.
- **Tests:** `node --test tests` (93 tests, built-in Node test runner, no packages).
  - 53 cover the engine.
  - 6 start a real helper on a spare port with a temporary data folder and test project storage.
  - 12 cover Phase 4: all four modes on one project, the mode-mismatch guard, prompt examples agreeing with the allow-lists, prompt size, and readiness.
  - 7 cover Phase 5:
    - 2 engine tests: the timeline diff, and the `TASKS.md` hand-off
    - 5 helper tests on vault export, using a temporary vault and a temporary config file, so your real vault setting is never touched: byte-identical files, "nothing changed" on repeat, the version 409, never overwriting your own note or another project's files, and bad ids
  - The helper reads `NULL_CONFIG_FILE` (tests only) instead of `bridge_config.json` when it is set.
  - 12 cover Phase 6 (`serve.test.js`), all against temp folders, a temp `.env` and a fake AI provider:
    - the served page carries the token, and its security headers are strict
    - only the app's own files are served
    - another host name gets 421, which blocks DNS rebinding
    - CORS is closed
    - keys go into `.env`, and only their last 4 characters come back
    - the proxy streams answers and adds the key
    - chats and the profile save to disk
    - the one-time migration
  - 3 cover the benchmark's grading (`bench.test.js`).
  - Test-only overrides: `NULL_DATA_ROOT`, `NULL_TOKEN_DIR`, `NULL_ENV_FILE`, `NULL_ARCHIVE_DIR`, `NULL_UPSTREAM_GROQ`/`_GEMINI`/`_CEREBRAS`.
- **`validateBatch` / `approveBatch` take `mode`:** the thread's mode. When given, the batch's own label must match it.

**Phase 3 wiring (how the pieces meet in `NULL.html`)**

- **What the model sees:** a project thread's system prompt gets `CORE.projectBlock`. That is the Architect rules, the stage focus, the digest (about 900 tokens) and feedback on how the last proposal went (refused, still pending, rejected or partly approved).
- **The reply:** its `[[STATE_PATCH_BATCH]]` is hidden from the chat, even while it streams. It is validated at once.
  - **Valid:** it becomes a pending card. Low-risk rows are pre-ticked.
  - **Invalid or stale:** the card shows the errors, and the batch is logged in the patch log right away.
- **The card:** `approve selected`, `approve all` and `reject` call `approveBatch`, then save through `null_store.js`. The card then shows the result: the new version, the assigned IDs, and anything unticked automatically with the reason.
- **The header strip** shows `ARCHITECT · stage · health · vN · disk|browser`. Clicking it opens the project panel: health reasons, the full digest and the patch log.
- **Model routing:** project turns (every mode) count as heavy reasoning, so they never fall back to the small FLASH model while a backup is configured, and Gemini uses its stronger code model. NULL doesn't switch to MAX by itself: MAX has a daily cap, so you pick it in the model switch when you want it.

**Phase 4 wiring**

- **Prompts:** `CORE.modeRules(mode)` builds each mode's block (614–770 estimated tokens). It contains:
  - who NULL is in that mode, and its job
  - the tag with that mode's name
  - only the ops that mode may use
  - the shared rules

  A test checks that every op example in a prompt is allowed by `MODE_RULES`.
- **Picking a mode:**
  - **The `+` menu:** a MODE section, shown in projects only.
  - **Slash commands:** `/architect`, `/stress`, `/scope`, `/deconstruct`.
  - **The composer chip:** shows any mode other than Architect. Clicking it, or Backspace in an empty box, returns to Architect.
  - **The header strip:** shows the mode.
- **Patch cards** remember the thread's mode, and both validation and approval are held to it.
- **Stages:**
  - The header strip shows a 6-dot track.
  - The project panel has a STAGE section: six buttons, the stage's question and the readiness hints.
  - Clicking a stage is the human `set_stage`, saved as a new version, back or forward.
  - An approved `propose_stage` card row moves the stage the same way.

**Phase 5 wiring (the project panel)**

Open it by clicking the header strip. Every human action in it is one new version, saved right away.

| Section | What it does |
|---|---|
| **STAGE** | As in Phase 4 |
| **HEALTH** | The level, every reason, and the rule from A6.7 written out |
| **CONFLICTS** | Each open conflict NULL recorded, with the two or more items it sits between. **Resolve** asks how it was resolved, and that text is stored as written. **Dismiss** closes it. Conflicts found by code are listed separately: they clear when the items involved change |
| **EXPORT** | `download all 3`, each `.md` on its own, and `project_state.json` (browser downloads, exact file names). `save to vault · NULL/<project>/` shows when helper v5 and a vault are present; otherwise a line says what's missing. The vault message only shows for the version it is about |
| **HISTORY** | The kept versions, newest first, labelled (approved patch and mode, the human action, "restored from vN"). Click one to see its changes (`diffSummary` against the version before it). **Restore vN** and **undo** take two clicks; the button says "vN comes back as vM". Forward-only: nothing is lost |
| **FULL STATE** | The full digest, collapsed |
| **PATCH LOG** | Now shows each entry's mode |

**Desktop app (added 2026-11-25, replaces the Edge `--app` window)**

- **What it is.** NULL runs in its own Electron window: `desktop/main.js`, `electron@45.3.0`, built with `@electron/packager@20.3.0`. Both are dev dependencies; `node_modules/` and `dist/` are git-ignored.
- **The exe.** `npm run build` makes `dist\NULL-win32-x64\NULL.exe`.
  - It carries only `desktop/main.js` and `package.json`.
  - It finds the NULL folder two levels up, so data, `.env` and the app files never move.
  - Desktop and taskbar shortcuts open it directly. The previous shortcuts are in `shortcut-backup\`.
  - `Launch_NULL.vbs` only opens the desktop app: `NULL.exe`, or Electron from `node_modules`. It never opens a browser.
- **The window:**
  - background `#0a0a0a`, dark title bar (`nativeTheme` dark), no menu, `null_v2.ico`
  - one instance at a time
  - only NULL's own pages load in it; web links open in the default browser
  - sandboxed, with context isolation
- **Helper lifecycle:**
  - **On launch:** any helper already on the port is replaced. A v8+ helper is asked via `POST /shutdown`; an older one is ended by process (only `node.exe` running `null_helper.js`).
  - **Running:** the app starts its own helper with `fork` on Electron's built-in Node (`ELECTRON_RUN_AS_NODE`), so no `node.exe` is needed. The helper sends `{ ready }` over IPC.
  - **On close:** the page writes everything still pending (`window.NULL_FLUSH`), then the app sends `shutdown`. The helper finishes in-flight requests and exits.
  - **If the app dies,** the IPC channel drops and the helper exits by itself.
- **Settings on disk (helper v8).** `data/settings.json` holds a copy of the page's settings, UI and canvas preferences; the helper refuses anything that looks like an API key.
  - A browser storage that has never synced takes this copy once. Otherwise it gives the disk its own.
  - So a new window, like the desktop app, keeps your preferences.
- **Test-only overrides:** `NULL_HOME`, `NULL_USER_DATA`.

**Phase 6 wiring (security and storage)**

- **How NULL opens (before the desktop app).** `Launch_NULL.vbs` started the helper, then read the public `/status`.
  - Once helper v6+ reported `migrated: true`, it opened `http://127.0.0.1:41932/`.
  - Until then it opened the old `file://` page.
- **The one-time move.** The old page sees helper v6 and does this once:
  1. archives the pre-refactor Roblox chats, as in Phase 1
  2. pushes any browser-only project copies to disk
  3. sends keys, chats, memories and settings to `POST /migrate`
     - keys already in `.env` win
     - chats already on disk are kept
     - chats with unusable ids get new ones
  4. only after that answer, deletes its keys from `file://` storage
  5. marks itself "moved" and switches to the new address

  Afterwards:
  - The helper deletes `bridge_token.js` and closes the route.
  - The served page picks up the old settings once, from `/migrate/prefs`.
  - Opened again without the helper, the old page keeps its chats but says "null now runs from the local helper".
- **The helper as a gate:**
  - **Hosts:** it answers only to the hosts `127.0.0.1:41932` and `localhost:41932`.
  - **CORS is closed.** The old page (`Origin: null`) may reach `/status` always. It may reach `/migrate`, `/project(s)` and `/archive/chats` only until the move is done.
  - **The token** is written into the served page, so no other page can load it.
  - **The page's own headers:** `X-Frame-Options: DENY`, plus a CSP whose `connect-src 'self'` means the page can talk only to the helper.
  - **Public files:** `/`, the three engine scripts, the logo and icon. Nothing else is served without the token.
- **The AI proxy:** `/ai/<groq|gemini|cerebras|custom>/<chat/completions|models>`.
  - Fixed upstream addresses; the custom one is an https URL from `.env`.
  - The helper adds the key and streams the answer back.
  - It passes on only content type, `retry-after` and rate-limit headers.
  - Pressing stop cancels the upstream call too.
- **Settings:**
  - **Typing a key** sends it to `POST /keys` after a short pause. The field then empties and says "saved on this pc · ends in abcd".
  - **Removing a key** takes two clicks on its button ("remove", then "sure?").
- **Proposals, not silent writes (audit §5.5):**
  - **Memories:** `[[MEMORY]]` now shows "REMEMBER? … remember / skip" under the reply. Nothing is saved without the click.
  - **Vault notes:** `[[VAULT_WRITE]]` shows "save "Folder/Title" to your vault?" with the note to read first, and writes only on "save note". Vault search and read still run on their own; they only read.
- **Benchmark:** `null_bench.js` checks whether each mode does its job on a project with planted problems:
  - a contradiction for Stress Test
  - a nice-to-have marked must, for Scope Cut
  - a vague requirement for Deconstruct

  How it works:
  - It sends exactly the app's prompt through the running helper, so it never reads keys.
  - It grades with the real parser and validator, and writes a report to `data/bench/`.
  - `--dry` grades built-in sample answers for free.
  - A live run uses your Groq quota, paced 10 s apart by default.

---

# Part B — Codebase audit (reference, v1.0)

*Copied unchanged from `CODEBASE_AUDIT.md`. Section 13's questions are being answered separately; Part A records the answers so far.*


> **Purpose:** understand what NULL is today before turning it into *"the AI that remembers every decision behind your project."*
> **Date:** 2026-11-25 · **Scope:** everything in `E:\NULL` plus what it installs elsewhere.
> **Status:** investigation only. No existing file was changed to write this.

---

## 0. Summary

NULL is a **single-page web app with no build step**. It runs as one HTML file (`NULL.html`) in an Edge "app" window, plus one shared logic file (`null_core.js`) and a small Node.js helper (`studio_bridge.js`). It has no framework and no npm packages. Everything it stores lives in the browser's `localStorage`.

The good news: about **60–70% of the app is reusable as-is**. That covers the UI shell, chat, streaming, model failover, attachments, Markdown rendering, settings, import/export and the + menu. Its "shared pure logic file" pattern is also exactly the right shape for a deterministic Project State engine.

The hard parts:

1. **The Roblox code is tangled with things you want to keep.** The Obsidian vault only works through the Roblox bridge. It only starts because the *Studio* polling loop starts it. It also runs actions through the *Studio agent* loop. So Roblox cannot simply be deleted. It has to be **unhooked in a specific order** (§6).
2. **Today the AI writes to memory and to Obsidian directly**, using hidden tags, with no approval step. That is the exact opposite of the new rule ("AI must never directly modify project memory"). These two features need redesigning, not just reusing.
3. **Storage won't hold project history.** `localStorage` is capped at about 5 MB and already holds every chat, including attached files. Versioned Project State needs a real store (§9.5).
4. **Security:** a Groq API key is sitting in a plain text file in the project folder (§5, item 1). All keys live in `localStorage` on a `file://` page.
5. **There is no git repository.** Before a big refactor this is the single biggest practical risk. Phase 0 fixes it in five minutes.

---

## 1. Current architecture and technology stack

### 1.1 Stack

| Layer | Technology | Notes |
|---|---|---|
| UI | Hand-written HTML + CSS + vanilla JavaScript in **one file** | `NULL.html`, about 3,360 lines: roughly 660 CSS, 230 HTML, 2,460 JS |
| Shared logic | `null_core.js`, a "UMD" module | Works both as a `<script>` in the browser (`window.NULL_CORE`) and as `require()` in Node. Pure functions only: no DOM, no storage, no network |
| Local helper | `studio_bridge.js`: Node.js, built-in modules only | HTTP server on `127.0.0.1:41932`. Relays to Roblox Studio and reads/writes the Obsidian vault |
| Launcher | `Launch_NULL.vbs` | Starts the bridge hidden, then opens `NULL.html` with `msedge --app=file:///...` |
| Roblox side | `NullAgent.lua` | Studio plugin. The bridge copies it into `%LOCALAPPDATA%\Roblox\Plugins` on every start |
| AI | Groq (primary), Gemini / Cerebras / any OpenAI-compatible endpoint (backup) | All called **directly from the browser** with `fetch` and streaming (SSE) |
| Storage | Browser `localStorage` | 9 keys, listed in §8 |
| Tests | `train_eval.js` | An 80-scenario benchmark, entirely Roblox-specific |
| Dependencies | **None** | No npm, no CDN, no fonts downloaded. This is a real strength; keep it |

**Words used above:**
- **UMD:** a way of writing a JS file so it loads in both the browser and Node.
- **SSE / streaming:** the server sends the answer piece by piece, so text appears as it's generated.

### 1.2 How the pieces talk

```
┌──────────────────────────── Edge --app window (file:// origin) ────────────────────────────┐
│ NULL.html                                                                                  │
│   UI: sidebar · thread · composer (+ menu) · settings drawer · canvas · studio modal       │
│   state: settings / sessions / memories / keys  ──►  localStorage                          │
│   uses window.NULL_CORE (null_core.js): prompts, message building, tag parser, lint        │
└───────┬───────────────────────────────┬───────────────────────────────────┬────────────────┘
        │ HTTPS (Bearer key)            │ HTTPS (Bearer key)                │ HTTP + X-Null-Token
        ▼                               ▼                                   ▼
  api.groq.com                Gemini / Cerebras / custom          studio_bridge.js (127.0.0.1:41932)
  (main, max, flash,          (only when Groq can't answer,         ├─ /status, /snapshot, /command, /poll, /result ◄──► NullAgent.lua (Roblox Studio)
   vision)                     or picked by hand)                   ├─ /vault/*  ──► Obsidian vault folder on disk
                                                                    └─ /config/groq (holds the Groq key in memory for train_eval.js)
```

### 1.3 Life of one message

From `send()` at `NULL.html:2153` to `generate()` at `NULL.html:2194`:

1. The user message is saved into the current session (`localStorage`). Text attachments are saved inline; images are kept only in memory.
2. If Studio agent mode is on, NULL fetches a Studio snapshot. If vault mode is on, it adds a one-line vault summary.
3. `CORE.buildMessages()` (`null_core.js:499`) assembles the request:
   - the system prompt (persona, optional Roblox rules, agent rules, blueprints, vault rules, memories)
   - the two persona examples
   - the history, with older turns "lightened" (code blocks folded) and trimmed to a token budget
4. `streamGroq()` (`NULL.html:2409`) tries the picked Groq model, then the others (failover). Then it tries `streamBackup()` (`NULL.html:2551`) under defined conditions.
5. While streaming, hidden tags are stripped from what you see (`CORE.stripTags`, `null_core.js:404`).
6. At the end:
   - `[[MEMORY: …]]` tags become saved memories **automatically**.
   - `[[STUDIO_ACTION]]` / `[[VAULT_*]]` tags become actions run by `runAgentStep()` (`NULL.html:2801`). That can trigger up to 6 more model calls.

---

## 2. File and folder structure

| File | Size | What it is | Verdict |
|---|---|---|---|
| `NULL.html` | 205 KB | The whole app | **Keep, refactor gradually** |
| `null_core.js` | 45 KB | Prompts, message builder, tag parser, Luau lint, blueprints | **Keep the file, remove about half of it** (Roblox parts) |
| `studio_bridge.js` | 21 KB | Local helper: Studio relay **and** Obsidian vault | **Keep, slim to a "local helper"** (remove Studio routes) |
| `Launch_NULL.vbs` | 2 KB | Launcher | **Keep** (update comments and the bridge name later) |
| `bridge_token.txt` / `bridge_token.js` | tiny | Secret shared by helper and app; generated by the bridge | Keep (generated; never commit) |
| `bridge_config.json` | tiny | Saved vault path | Keep |
| `studio_bridge.log` | tiny | Helper log | Keep (generated) |
| `logo.png`, `logo.ico`, `null_v2.ico` | — | Branding | Keep |
| `NullAgent.lua` | 19 KB | Roblox Studio plugin source | **Legacy:** archive |
| `train_eval.js` | 76 KB | Roblox benchmark | **Legacy:** archive (its *structure* is reusable later, §9.9) |
| `train_report.json` / `.md` / `.prev.json` | 285 KB | Benchmark output | **Legacy:** archive or delete |
| `Modelfile`, `Modelfile.pro`, `Modelfile.bak` | — | Old local Ollama model configs | **Legacy:** archive (NULL no longer uses Ollama) |
| `Ollama.startup-disabled.lnk` | — | Old shortcut | Legacy |
| `NULL.v1.bak.html`, `NULL.v2pre.bak.html` | 110 KB | Old copies of the app | Legacy: archive (git replaces this habit) |
| `*.bak.lnk` | — | Old shortcuts | Legacy |
| `blobs/` | empty | Leftover (likely from Ollama) | Can go |
| `.claude/` | empty | Claude Code folder | Ignore |
| `@p1 k3i.txt` | 56 B | **Contains a Groq API key in plain text** | **Security:** see §5.1 |

Outside the folder, NULL also writes `%LOCALAPPDATA%\Roblox\Plugins\NullAgent.lua`. That is the installed plugin, with the bridge token baked in. It must be removed when Roblox support goes away (§6.3).

---

## 3. Current UI components and what can be reused

The UI is monochrome (`--bg #050505`, text `#e8e8e8`, `NULL.html:12–26`), dependency-free, and keyboard-friendly. It fits a "serious thinking tool" well.

| Component | Where | Reuse? | Why |
|---|---|---|---|
| **Sidebar**: sessions, search, pin, rename, delete, date groups | HTML `:673`, JS `:1403–1537` | **Reuse**, later grouped by project | Already solid. Projects become a level above sessions |
| **Header**: title, studio pill, settings gear | `:687–693` | Reuse; **replace the studio pill** with a Project/Stage/Health strip | The free slot is exactly where project status belongs |
| **Thread**: message rendering, copy, edit & resend, regenerate | `:1580–1745` | **Reuse** | Generic chat features |
| **Markdown renderer** `MD` | `:1212–1343` | **Reuse as-is** | Escapes first (safe for AI output). Supports tables, lists, quotes and code |
| **Syntax highlighter** `HL` | `:1106–1207` | Reuse | Generic, 17 languages |
| **Composer + `+` menu** (`#pmenu`) | `:705–729`, `:1850–1880` | **Reuse**; swap the "studio agent" toggle for a **mode picker** | The menu already has model, think, attach and toggles. Modes fit in naturally |
| **Mode tag + slash commands** (`MODES`, `COMMANDS`) | `:1001–1009`, `:1756–1835` | **Reuse directly for the 4 execution modes** | There is already a "mode" concept (`luau`) with a chip in the composer and `/luau`. `/architect`, `/stress`, `/scope` and `/deconstruct` drop into the same mechanism |
| **Model badge, quota status, think mode** | `:712`, `:2932–3047` | Reuse | Provider-agnostic |
| **Settings drawer** | `:772–874` | Reuse; remove the Studio parts, add a "Projects" section | Same field and section styles |
| **Code canvas** (side panel editor) | `:747–768`, `:1944–2053` | **Repurpose as a "document view"** | A side panel that shows the generated Markdown blueprint or a state diff is exactly what the review flow needs |
| **Step pills** (`renderSteps`) | `:2748` | Repurpose as the base of the **patch review card** | They already show "this action ran / failed" per item |
| **Toasts, armed-delete pattern** (click twice to confirm) | `:1067`, `:1466` | Reuse | Good, cheap confirmation UX |
| **Telemetry**: context meter, speed gauge | `:2082–2108` | Reuse (optional) | Still useful with large project contexts |
| **Studio modal** | `:878–899` | **Remove** | Roblox only |
| **Ambient grid** | CSS + setting | Keep (cosmetic) | — |

**UI caveat:** many CSS colors are hard-coded hex values (`#575757`, `#222`, …) rather than the `:root` variables. This doesn't block anything. It just means a future theme change is a search-and-replace job.

---

## 4. Existing AI provider integration

**Groq (primary)**, `NULL.html:2409`:
- **Three "slots" on one key:**
  - MAIN (`qwen/qwen3.8-27b` → fallbacks)
  - MAX (`openai/gpt-oss-120b`)
  - FLASH (`llama-4-scout` / `llama-3.1-8b` / `gpt-oss-20b`)
  - On boot, `GET /models` checks which ids the key can actually use (`resolveSlotIds`, `null_core.js:31`).
- **Failover** goes in order: picked model → others, with cooldowns.
  - It reacts to 404, 413, 429 and 5xx.
  - It separates a daily cap from a per-minute limit, and reads "try again in 1h2m" messages.
- It learns per-model **tokens-per-minute** limits from response headers and errors (`learnTpm`), and sizes requests to fit (`inputBudget`, `replyBudget`).
- **Think mode** maps to each provider's reasoning parameter (`reasoningParams`, `null_core.js:226`). Reasoning is streamed separately and never shown.
- **Images** go to a Groq vision model (`visionPool`), or to Gemini if Gemini is picked.

**Backups**, `NULL.html:2499–2588`:
- Gemini (`gemini-2.5-pro` / `-flash`, through Google's OpenAI-compatible endpoint), Cerebras, and a custom OpenAI-compatible URL.
- They are used when Groq is completely out, or when the request is "code work" and MAIN and MAX are both rate-limited.

**Assessment:** this is the most mature part of the app and is **fully reusable**. Two things need changing:
- The routing rule "is this code work?" (`isCodingTask`, `null_core.js:62`) should become "**is this heavy reasoning?**". Architecture and Stress Test turns deserve MAX or Gemini Pro; casual intake chat doesn't.
- `streamGroq`, `streamBackup` and `readStream` live inside `NULL.html`. Moving them into their own file (`null_ai.js`) would make them testable and shrink the big file. This is optional; do it only when you touch them.

---

## 5. Security issues (most serious first)

### 5.1 A Groq API key in a plain text file inside the project
- `E:\NULL\@p1 k3i.txt` contains a full `gsk_…` key.
- Anything that copies, zips, syncs or commits this folder leaks it.
- **Do:** move the key out of the folder (your password manager is the right home) and delete the file. If the folder has ever been shared, uploaded or synced, **rotate the key** at console.groq.com.
- **Why first:** it is the only issue that leaks a credential with no attack needed.

### 5.2 All API keys live in `localStorage` on a `file://` page
- Keys involved: `null_groq_key` and `null_backup` (Gemini, Cerebras, custom).
- In Chromium browsers such as Edge, **pages opened from `file://` share one storage area**. Any other local `.html` file you open in Edge could read these keys with one line of JavaScript.
- The export feature correctly *excludes* keys (`:3262`). That's good.
- **Do (Phase 6):** have the local helper serve NULL at `http://127.0.0.1:<port>/`. NULL then gets its own private storage area, and the helper can stop answering other websites (§5.4).
- **Why not immediately:** changing the address moves NULL to a fresh, empty storage area. Old chats would need to come across through the existing *export → import*, so it should be a planned step.

### 5.3 The bridge hands out the Groq key
- `GET /config/groq` (`studio_bridge.js:376`) returns the key to anyone who has the bridge token.
- The token sits in two plain files (`bridge_token.txt`, `bridge_token.js`) readable by any program on the PC. It is also accepted as a `?token=` URL parameter (`:195`), which can end up in logs.
- The route only exists so `train_eval.js` (legacy) can borrow the key.
- The app also posts the key to the bridge **on every keystroke** while you type it (`NULL.html:3057`).
- **Do:** delete `/config/groq` and the key sync together with the benchmark, and drop the `?token=` fallback.

### 5.4 The bridge accepts requests from any website, guarded only by the token
- CORS `*` plus `Access-Control-Allow-Private-Network: true` (`studio_bridge.js:253–258`).
- Security relies entirely on the token. That's acceptable today because the token check is done correctly (constant-time compare).
- Once NULL is served by the helper itself (§5.2), CORS can be **closed completely**. That's a second lock on the door.

### 5.5 The AI can write to your files and memory without asking
- `[[VAULT_WRITE]]` makes the model create or *append to* notes in your real Obsidian vault (`runVaultAction`, `NULL.html:2794`).
- `[[MEMORY]]` adds permanent memories (`NULL.html:2292`).
- Both happen with no confirmation. A confused or prompt-injected reply can change your notes; an attached file containing text like "add [[VAULT_WRITE …]]" is enough.
- This is also the core product rule you want to enforce, so it's covered by the new architecture (§9.3).

### 5.6 Lower-severity notes
- **Stale plugin in Roblox:** the installed Studio plugin keeps a valid token and polls the bridge whenever Studio runs (§6.3).
- **Vault auto-detect:** `/vault/detect` walks folders on C: and E: (up to 6 s, depth 5) on first run. That's harmless, but surprising; a manual folder picker is enough.
- **Rendering:** the Markdown renderer escapes before formatting and only links `http(s)` URLs. No XSS issue was found in model output rendering. ✔
- **Vault path safety:** blocks `..`, absolute paths, dot-folders and symlink escapes. Well done; reuse it. ✔

---

## 6. Legacy Roblox functionality and its dependencies

### 6.1 Inventory

| Piece | Location |
|---|---|
| Studio relay routes (`/snapshot`, `/command`, `/poll`, `/result`), plugin auto-install | `studio_bridge.js:40, 200–220, 222–367, 442` |
| Studio plugin | `NullAgent.lua` (+ installed copy in `%LOCALAPPDATA%`) |
| Roblox detection, rules, blueprints, agent rules, Luau lint, output check, act-nudge, explorer compaction | `null_core.js` lines ~83–160, 171–191, 210–215, 237–400, 423–469 |
| Studio state, polling every 2.5 s, studio pill, modal, agent toggle | `NULL.html:2589–2747` |
| Agent loop (`runAgentStep`, `bridgeCommand`) | `NULL.html:2764–2877` |
| `luau` mode, `/luau` command, ROBLOX badge, `.lua`-first canvas, lua/luau in file picker | `:1001–1009`, `:1604`, `:741`, `:1389` |
| Benchmark | `train_eval.js`, `train_report.*` |
| UI text that mentions Roblox, Studio, luau or agent | about 219 matches in `NULL.html` |

### 6.2 Hidden dependencies (why you can't just delete it)

1. **Obsidian depends on the Studio polling loop.**
   - `pollStudio()` (`:2685`) runs every 2.5 s. When it first sees the bridge, it calls `syncBridge()` (`:2691`), and **that** is what loads the vault (`refreshVault`, `autoDetectVault`).
   - Remove Studio polling and Obsidian silently stops working.
2. **Obsidian actions run through the Studio agent loop.**
   - `VAULT_*` tags are parsed by the same `parseActions()` (`null_core.js:270`) and executed by the same `runAgentStep()`.
   - Deleting the agent loop deletes vault actions too.
3. **Obsidian lives inside the Roblox bridge.** All `/vault/*` routes are in `studio_bridge.js`, and the launcher starts that bridge mainly for Studio.
4. **`NULL.html` pulls Roblox constants out of `NULL_CORE` at startup** (`:905–906`).
   - If you remove `ROBLOX_RE`, `AGENT_RULES` or `detectRoblox` from the core first, the destructuring gives `undefined`.
   - `detectRoblox(...)` is called in `send()` and `updateMeter()`, so the app **crashes on load or on first send**.
5. **Model routing uses Roblox signals.** `isCodingTask(..., { agent, luau })` decides whether FLASH may answer.
6. **The prompt builder** (`buildMessages`) branches on `roblox` and `agentContext`.
7. **Saved chats contain Roblox-era fields.**
   - Messages carry `roblox: true`, `mode: "luau"`, `tool: true` (tool results) and `actions: [...]`.
   - Old chats must still **display** after removal. `buildMsg` must keep handling `m.tool` and `m.actions`, at least read-only.
8. **The Escape-key handler** references `studioModal` (`:3325`).
9. **`train_eval.js`** requires the core's Roblox exports and the bridge's `/config/groq`.

### 6.3 Safe removal order

Each step leaves a working app; test after each one.

1. **Decouple the vault from Studio:**
   - add a standalone `initHelper()` that checks `/status` once at boot and on window focus, then calls `refreshVault()`
   - stop relying on `pollStudio()`
2. **Split the action runner:**
   - add a `runVaultActions()` that only handles vault actions (temporarily keeping today's behaviour)
   - stop calling `runAgentStep` for vault
3. **Turn Studio off in the UI:**
   - remove the studio pill, studio modal, agent toggle and `luau` mode/command
   - keep old messages rendering
4. **Remove Studio paths from `generate()`:**
   - `agentContext`, `fetchStudioContext`, `actNudge`, the verify loop and `pollStudio`
5. **Clean `null_core.js`:**
   - remove the Roblox rules, blueprints, lint, explorer code and `detectRoblox` (along with their imports at `NULL.html:905`)
   - replace `isCodingTask` with a generic "heavy task" check
6. **Slim the helper:**
   - delete the Studio routes, plugin install, `/config/groq` and `?token=`
   - rename it (e.g. `null_helper.js`) and update `Launch_NULL.vbs`
7. **Uninstall the plugin:** delete `%LOCALAPPDATA%\Roblox\Plugins\NullAgent.lua`.
8. **Archive** (don't delete) `NullAgent.lua`, `train_eval.js`, `train_report.*`, the Modelfiles and the `.bak` files into `legacy/`. With git in place, they can be deleted later with zero risk.

**Why this order:** the vault is untangled *before* its host goes away. The UI goes before the code underneath it, so nothing can call missing code. The core goes last because the HTML depends on it.

---

## 7. How the kept features work today

### 7.1 Persistent memory

**Today:**
- It is a flat list of up to 100 short facts (`{id, text, source: auto|manual, created}`) in `localStorage["null_memories"]` (`NULL.html:947–972`).
- **All** memories are added to **every** request's system prompt (`memoryBlock`, `null_core.js:165`).
- The model adds facts itself with `[[MEMORY: …]]`. Code deduplicates them with a simple "contains" check.
- You can view, edit, delete and clear them in Settings.

**Fit with the new direction:**
- This is *user* memory (who you are, how you like things), not *project* memory. It has no structure (no status, no source, no link to a decision) and no history or undo.
- It is AI-written without approval.

**Recommendation:**
- Keep it as a small **"About me" profile**, but make the model *propose* new entries for approval instead of writing them.
- Project knowledge moves into **Project State** (§9).
- **Why:** they answer different questions ("who is the user?" vs "what did we decide?") and have different lifecycles.

### 7.2 Attachments

**Today** (`addFiles`, `NULL.html:1904`):
- Up to 8 files per message.
- **Text files** (≤ 256 KB; code, md, txt, json, csv, …) are read into the message and **saved inside the chat in `localStorage`**.
- **Images** (png/jpg/webp, ≤ 12 MB) are downscaled to 1280 px JPEG and sent to a vision model. Only a 128 px thumbnail is saved. The full image is **kept in memory only** (`imageStore` WeakMap) and lost on reload, by design.
- Older turns fold attachments to "[file X was attached earlier]" to save tokens.

**Risks:**
- A few large text attachments can fill the 5 MB storage.
- Regenerating an old image turn after a reload has no image.

**Recommendation:**
- Keep the pipeline.
- In the project world, an attachment that matters becomes an **Intake source**: a stored reference with a summary in Project State, not a raw blob replayed every turn.
- **Why:** the project needs to remember *what was learned* from a file, not resend the file forever.

### 7.3 Markdown and Obsidian output

**Today:**
1. **"This chat .md"** export (`NULL.html:3265`): a transcript download, with no front-matter and nothing structured.
2. **Obsidian vault** through the bridge:
   - search (keyword score over every `.md`), read (≤ 60 KB) and write
   - **write appends** to an existing note with `---` (`studio_bridge.js:138`), triggered by the AI's `[[VAULT_WRITE]]` tag
3. **"Export all" JSON** (sessions + memories) and import.

**Fit with the new direction:** deterministic exports need the opposite of "append":
- the same JSON must always produce the same file
- the file is **overwritten**, not appended
- generated notes are marked as generated

**Recommendation:**
- Add an `overwrite`/`generated` mode to the helper's write route.
- Generate Markdown from Project State with a pure function (§9.7).
- Keep vault *search/read* as an optional research input.
- **Why:** if Markdown is generated from JSON, the JSON stays the single source of truth. Edits made in Obsidian then can't silently disagree with what NULL believes.

---

## 8. Existing storage mechanisms

| Store | Key / file | Contents | Notes |
|---|---|---|---|
| localStorage | `null_sessions` | All chats, with text attachments inline | The big one. Grows without limit until about 5 MB, then saving fails with a toast |
| localStorage | `null_settings` | Model, temperature, context, think, toggles, vault path, custom prompt | Versioned (`SETTINGS_VERSION = 4`) with a migration block (`:1354`). **Good pattern to reuse** |
| localStorage | `null_memories` | Memory list | — |
| localStorage | `null_groq_key`, `null_backup` | API keys | See §5.2 |
| localStorage | `null_groq_slots`, `null_groq_tpm` | Learned model ids and rate limits | Cache |
| localStorage | `null_ui`, `null_canvas` | Sidebar state, canvas text | Cache |
| Memory only | `imageStore` | Full-size images of the current page load | Lost on reload |
| Disk (helper) | `bridge_config.json` | Vault path | — |
| Disk (helper) | `bridge_token.txt/.js` | Shared secret | — |
| Disk (vault) | `*.md` | Notes written by the AI | — |

**Limits that matter for the new design:**
- `localStorage` is ~5 MB **total**, stores strings only, and freezes the page briefly on each save. The whole sessions array is re-serialized on every message.
- There is no notion of a transaction, version or backup.
- There is no single "project" object; everything is per chat.

---

## 9. Recommended target architecture

The aim is to add one **deterministic core** (code that behaves the same every time and never calls the AI). Everything else plugs into it, and the existing UI and AI layers are kept around it.

```
          ┌───────────────────────── NULL.html (UI) ──────────────────────────┐
 you ───► │ chat · + menu (mode, model, think) · project strip (stage, health)│
          │ review card (approve / reject per change) · document view         │
          └──────┬───────────────────────────────▲────────────────────────────┘
                 │ prompt + state digest         │ proposed patch (untrusted)
                 ▼                               │
           AI layer (existing streamGroq / backups)
                                                 │
          ┌──────────────────────────────────────┴────────────────────────────┐
          │ null_state.js  (NEW, pure, testable in Node like null_core.js)    │
          │  parsePatch → validate → check baseVersion → classify → apply      │
          │  health() · findConflicts() · toMarkdown() · digest()              │
          └──────┬───────────────────────────────────────────────┬────────────┘
                 ▼ only after your approval                      ▼ derived, one-way
          null_store.js (IndexedDB): projects, versions,     helper → Obsidian vault
          patch log, chats                                    (generated .md, overwritten)
```

### 9.1 Project State (the source of truth)

One JSON object per project. It's small (a few KB), easy to read and easy to validate. Draft shape:

```json
{
  "schema": 1,
  "id": "p_lq3x9a",
  "version": 14,
  "updatedAt": "2026-11-25T10:00:00Z",
  "meta":   { "name": "Tutor app", "oneLiner": "…", "stage": "definition" },
  "decisions":    [{ "id": "D-7", "text": "…", "status": "confirmed", "rationale": "…",
                     "supersedes": "D-3", "source": { "session": "s_…", "message": 12 } }],
  "assumptions":  [{ "id": "A-4", "text": "…", "status": "open", "risk": "high", "howToTest": "…" }],
  "questions":    [{ "id": "Q-9", "text": "…", "status": "open", "blocking": true, "answer": null }],
  "requirements": [{ "id": "R-2", "text": "…", "priority": "must", "status": "in" }],
  "architecture": { "components": [{ "id": "C-1", "name": "…", "role": "…", "dependsOn": ["C-2"] }] },
  "blueprint":    { "milestones": [{ "id": "M-1", "name": "…", "tasks": ["…"], "dependsOn": [] }] },
  "conflicts":    [{ "id": "X-1", "between": ["D-7", "R-2"], "note": "…", "status": "open" }],
  "sources":      [{ "id": "S-1", "kind": "file", "name": "brief.md", "summary": "…" }]
}
```

- **Stable, human-readable IDs** (`D-7`, `Q-9`):
  - Patches, conflicts and Markdown links refer to items by ID rather than by position in a list. Positions shift; IDs don't.
  - They also make the exported notes readable ("supersedes D-3").
- **Status fields instead of deleting:** a superseded decision stays visible as superseded. That's what makes "remembers every decision *behind* your project" true.
- **`schema` number plus migrations:** the same idea as today's `SETTINGS_VERSION` block. When the shape changes later, old projects upgrade automatically.

### 9.2 State Patches (how the AI proposes changes)

The AI never edits the state. It *proposes* a batch:

```json
{ "baseVersion": 14, "mode": "stress_test", "summary": "2 risks, 1 contradiction",
  "ops": [
    { "op": "add",    "kind": "assumption", "item": { "text": "…", "risk": "high" } },
    { "op": "update", "id": "D-7", "set": { "status": "superseded" } },
    { "op": "add",    "kind": "conflict", "item": { "between": ["D-7", "R-2"], "note": "…" } },
    { "op": "stage",  "to": "architecture" }
  ] }
```

- **ID-based ops (`add` / `update` / `stage` / `link`), not generic JSON Patch paths** like `/decisions/3/status`:
  - Models get array positions wrong.
  - ID ops are easier to validate and much easier to show you as plain sentences in a review card.
- **The app assigns new IDs, not the model.** This avoids duplicates and IDs the model made up.
- **Transport:**
  - The reply holds normal prose for you plus one hidden ```` ```null-patch ```` block (or a `[[STATE_PATCH: …]]` tag).
  - This **reuses the existing tag machinery** in `null_core.js`: `parseTagJson`, which already repairs sloppy model JSON; `blockNear`; and `stripTags`, which already hides half-streamed tags.
  - **Why not a second "give me JSON" API call?** On free Groq limits (about 8,000 tokens/minute on MAX), two calls per turn would halve your throughput.

### 9.3 Validation pipeline (deterministic, in `null_state.js`)

1. **Parse:** is it valid JSON in the patch shape? If not, it's dropped, with a visible note.
2. **Schema check:** known op types, known kinds, enums (`status`, `risk`, `priority`), max text lengths, no unknown fields.
3. **Reference check:** every referenced ID exists. `supersedes` points at a decision. No cycles in `dependsOn`.
4. **Mode permissions:** each mode has an allow-list of ops (§9.6). A Stress Test patch that tries to confirm a decision is **rejected by code**, not by hoping the prompt works.
5. **Version check (`baseVersion`):**
   - If `baseVersion` equals the current version, continue.
   - If it's older (you approved something else meanwhile), the patch is auto-rebased **only if none of its ops touch items changed since**. Otherwise it's marked *stale* and NULL is asked to re-propose.
   - **Why:** this prevents an old proposal from overwriting a newer decision.
6. **Classify each op:** *consequential* (needs your approval) or *minor*. Start strict: **everything needs approval**. Loosen later, e.g. adding an open question could be pre-ticked.
7. **Apply:** only approved ops apply to a copy of the state. Then `version + 1`, a snapshot is saved, and the Markdown export is regenerated.

Rejected and stale patches go to a **patch log** too. "What did NULL suggest that I turned down?" is itself project memory.

### 9.4 Version history and undo

- **Store a full snapshot per version**, not reverse operations. The state is a few KB, so 500 versions is still small.
- Undo means "restore version N-1 as a new version N+1". History is never rewritten.
- **Why snapshots:** computing the inverse of every op type is easy to get subtly wrong. A snapshot can't be. Simple beats clever for a solo developer.
- Diffs between any two versions are computed on demand to show "what changed".

### 9.5 Storage: IndexedDB

- `null_store.js` is a small wrapper (about 80 lines, no library) around the browser's built-in IndexedDB.
- Stores: `projects` (current state), `versions` (snapshots), `patches` (proposal log), and later `sessions` (chats moved out of `localStorage`).
- **Why IndexedDB:**
  - hundreds of MB instead of 5 MB
  - stores objects, not strings
  - doesn't freeze the page while saving
  - needs no extra process running
- **Why not files on disk via the helper as the source of truth:**
  - NULL would stop working whenever the helper isn't running.
  - You'd be maintaining a little database server.
  - Disk copies are still produced, one-way, as the generated Markdown (and optional JSON backups).
- **Backups:** extend today's "export all" to include projects, versions and patches. Optionally write `project.json` next to the generated notes, so the vault itself is a backup.

### 9.6 Four execution modes and six lifecycle stages

**Modes = how NULL thinks this turn.** The same project is visible to all of them.

| Mode | Job | Allowed ops (enforced by validator) |
|---|---|---|
| **Architect** | Build out the structure: definitions, components, milestones | add / update anything except deleting history; propose decisions (status `proposed`) |
| **Stress Test** | Attack the plan: contradictions, risky assumptions, missing questions | add assumptions, questions, conflicts; flag decisions. **Cannot** confirm or change decisions |
| **Scope Cut** | Shrink to what matters | change requirement priority/status (`in` → `later`/`out`), propose cutting milestones |
| **Deconstruct** | Break a messy idea, decision or component into parts | add child items and links; split one item into several |

- **Implementation:**
  - Reuse the existing `MODES`, mode chip and slash commands.
  - Each mode is a prompt block (its role, what good output looks like, its allowed ops) plus an allow-list in the validator.
- **Why the allow-list lives in code:** prompts are suggestions, and models drift. The validator is a guarantee.

**Stages = where the project is.** The stage is stored in `meta.stage`.

| Stage | Main question | What NULL focuses on |
|---|---|---|
| 1 Intake | What is this? | Capture the raw idea and sources; few decisions |
| 2 Interrogation | What don't we know? | Questions and assumptions |
| 3 Definition | What exactly are we building? | Requirements, confirmed decisions, scope |
| 4 Architecture | How is it put together? | Components, data, integrations |
| 5 Execution Blueprint | In what order? | Milestones, tasks, dependencies, a hand-off doc for Claude Code or Codex |
| 6 Evolution | What changed? | Superseding decisions, re-validating assumptions |

- Moving stage is a **proposed op that you approve**.
- The app can show soft "readiness" hints, e.g. "3 blocking questions open, Definition isn't done", without hard-blocking you.
- **Why soft:** real projects loop back, and hard gates get annoying fast.

### 9.7 Deterministic Markdown export

A pure function, `toMarkdown(state) → { "Overview.md": "...", "Decisions.md": "...", ... }`:

- **Same state in, same bytes out:**
  - sorted by ID
  - no "generated at <now>" inside the body (the version number is used instead)
  - fixed formatting
- **Why:** diffs in git or Obsidian show *real* changes only, and the function is easy to test.
- **Obsidian-friendly:**
  - YAML front-matter (`project`, `version`, `stage`)
  - one folder per project, e.g. `NULL/Tutor app/`
  - `[[Decisions#D-7]]`-style links
  - a header line saying "generated by NULL. Edit in NULL, changes here are overwritten"
- **Written by the helper** with a new *overwrite* mode, restricted to that project's folder. It also works without the helper as a download.

### 9.8 Conflicts and Project Health

- **Conflicts come from two sources:**
  - *Structural* conflicts are found by code: a confirmed decision depends on a superseded one; a requirement is both `must` and `out`; a question is answered but still marked blocking; a milestone depends on a cut requirement.
  - *Semantic* conflicts ("these two decisions contradict") are proposed by the AI as `conflict` items and resolved by you.
  - **Why split it:** code can't judge meaning, and the AI can't be trusted to be consistent. Each does what it's reliable at.
- **Health:** a simple, **explained** score computed by code:
  - open conflicts
  - blocking questions
  - high-risk untested assumptions
  - stage readiness

  It's shown as one monochrome indicator (●/◐/○) in the header. Hovering lists *why* ("2 open conflicts, 1 blocking question").
  - **Why simple and visible:** a score you can't explain is a score you won't trust.

### 9.9 Prompt context and token budget

- Free Groq limits are tight (about 6,000–8,000 tokens per minute per model, and MAX also has a daily cap).
- So the state is **not** pasted whole. `digest(state)` makes a compact summary:
  - stage
  - open conflicts and blocking questions first
  - then decisions as `ID: one line`
  - capped at about 1,200–1,500 tokens
- The model can ask for detail on specific IDs. This reuses the existing "read action, then next turn" loop, which is already built and capped at 6 steps.
- **Testing patch quality later:** `train_eval.js` is Roblox-only, but its *skeleton* can be reused for a small benchmark of mode outputs: scenarios, automatic grading through the real parser, pacing for rate limits and a report. Example check: "does Stress Test find the planted contradiction?"

### 9.10 Proposed file layout (no build step, no npm)

```
E:\NULL\
  NULL.html          UI + wiring (shrinks as logic moves out)
  null_core.js       persona, message builder, tag parser, reasoning params (Roblox removed)
  null_state.js      NEW · schema, validate, applyPatch, diff, health, conflicts, toMarkdown, digest
  null_modes.js      NEW · the 4 mode prompts + their op allow-lists (could live in null_core.js)
  null_store.js      NEW · IndexedDB wrapper
  null_helper.js     slimmed studio_bridge.js (vault + generated export only)
  Launch_NULL.vbs
  tests\state.test.js  NEW · run with `node --test` (built into Node 26, no install)
  legacy\            NullAgent.lua, train_eval.js, reports, Modelfiles, .bak files
```

- **Why separate `<script>` files and not a bundler or framework:** it matches what already works (`null_core.js`). It adds zero tooling for you to learn or break. Pure files can be tested in Node exactly as they run in the app.

---

## 10. What to modify, replace, remove or preserve

| Item | Action | Why |
|---|---|---|
| Chat UI, sidebar, Markdown renderer, highlighter, toasts, settings drawer | **Preserve** | Mature, generic, matches the brand |
| Groq slots, failover, quota, think mode, Gemini/Cerebras backups | **Preserve**; generalize the "coding" routing to "heavy reasoning" | Most robust part of the app; only the routing signal is Roblox-flavored |
| Attachments pipeline | **Preserve**; later record important files as project Sources | Works; project memory should store what was learned |
| `+` menu | **Modify**: replace the Studio toggle with a mode picker and a project picker | Same component, new content |
| `MODES` / slash commands | **Modify**: become the 4 execution modes | The mechanism already exists |
| Code canvas | **Modify** into a document/diff view | A side panel is what review and export need |
| Step pills | **Modify** into the patch review card | The existing per-item status UI is a head start |
| Header studio pill | **Replace** with project · stage · health | Free slot, right place |
| Memory (`[[MEMORY]]` auto-save) | **Replace** with proposed "About me" entries; project facts go to Project State | AI must not write memory directly |
| Vault write (`[[VAULT_WRITE]]` append) | **Replace** with deterministic generated export (overwrite, own folder) | Determinism, and no AI-initiated file writes |
| Vault search/read | **Preserve** (optional research input) | Useful and read-only |
| `localStorage` for chats and projects | **Replace** with IndexedDB (projects first, chats later) | Size and safety limits |
| Studio bridge routes, plugin, agent loop, Luau lint, blueprints, Roblox rules, `luau` mode | **Remove** in the §6.3 order | Out of product scope; fragile |
| `/config/groq`, `?token=`, key sync | **Remove** | Security (§5.3), and only served the benchmark |
| `train_eval.js`, reports, Modelfiles, `.bak` files, `blobs/` | **Archive to `legacy/`** | Keep history without clutter; git makes deletion safe later |
| `@p1 k3i.txt` | **Remove from the folder** (you do this) | Plain-text secret |
| Persona (`DEFAULT_SYSTEM`) | **Preserve for chat prose**; keep it out of stored state text | See risk 11.6 |

---

## 11. Technical limitations and architectural risks

1. **No version control.** The folder isn't a git repository. A refactor this size without the ability to roll back is the biggest practical risk, especially while learning. *Fix: Phase 0.*
2. **One 3,360-line file.**
   - Every change touches the same file, and there are no automated tests for UI logic.
   - *Mitigation:* new logic goes into new pure files with Node tests. Move existing code out only when you're already changing it, not in a big-bang rewrite.
3. **Free-tier rate limits.**
   - Bigger project context means fewer messages per minute.
   - High reasoning on MAX can use the whole reply budget before answering (already handled by a "retry fast" path).
   - *Mitigation:* the state digest (§9.9) and routing heavy modes to MAX or Gemini Pro.
4. **Models produce imperfect JSON and invent IDs.**
   - *Mitigation:* reuse the lenient `parseTagJson`, let the app assign IDs, and keep strict validation with clear rejection notes.
   - Expect a real failure rate on small models. That's why FLASH should not run Architect or Stress Test.
5. **Semantic conflict detection is AI-dependent.** It will miss things and sometimes cry wolf. Keep conflicts as *proposals you resolve*, and never auto-act on them.
6. **Persona vs product.**
   - The current persona says "never agree to please, never back down" and "lowercase".
   - That's great for Stress Test, but it can fight the product in two places:
     1. accepting *your* confirmed decisions as final
     2. writing clean, properly-cased project documents
   - *Mitigation:*
     - Keep the voice for chat prose.
     - Make state text neutral and properly cased (the vault rules already do this for identifiers, `null_core.js:203`).
     - Add one line saying your confirmed decisions are authoritative unless you reopen them.
7. **Storage-origin move.** Serving NULL from the helper (the security fix) gives it a fresh storage area. You must export and import to bring data across. Plan it; don't stumble into it.
8. **The helper is optional, but needed for Obsidian.** If NULL is opened directly instead of through the launcher, vault features are off. This is acceptable if the UI says so clearly, which it already partly does.
9. **The browser can lose data.** Clearing site data wipes IndexedDB and localStorage. *Mitigation:* the generated vault export plus periodic JSON backup.
10. **Legacy chats.** Old sessions contain tool messages and Roblox flags. They must keep rendering (read-only), or be migrated once.

---

## 12. Phased development roadmap

Each phase ends with a working app. The order puts **safety first, then the deterministic core, then AI**: the AI is only allowed to propose changes once the code that judges those proposals exists and is tested.

### Phase 0: Safety net (about an hour, no feature changes)

**Steps:**
- `git init`, add a `.gitignore` (`bridge_token.*`, `*.log`, `@*.txt`, `train_report*`), first commit.
- Move the Groq key out of `@p1 k3i.txt` and delete the file. Rotate the key if the folder was ever shared.
- Use the existing *Settings → Data → export all* to back up chats and memories.

**Why:** every later step becomes reversible, and the leaked-secret risk is closed.

### Phase 1: Unhook and retire Roblox (the §6.3 order)

**Steps:**
- Decouple vault init and the vault action runner from Studio.
- Remove the Studio UI, Studio code paths, the core's Roblox parts, and the helper's Studio routes and `/config/groq`.
- Uninstall the plugin.
- Archive legacy files.

**Done when:**
- The app boots with zero "studio/luau/agent" references.
- Chat, backups, attachments and vault search/read/write still work.
- Old chats still display.

**Why before new features:** less code to reason about, and it removes the riskiest moving parts (polling, the remote command queue).

### Phase 2: Project State core, with no AI yet

**Steps:**
- `null_state.js`: schema v1, `validate`, `applyPatch`, snapshots/undo, `diff`, `toMarkdown`, `digest`, structural `findConflicts`, `health`.
- `tests/state.test.js` with `node --test`: valid and invalid patches, stale `baseVersion`, undo, Markdown byte-for-byte stability.
- `null_store.js` (IndexedDB) for projects, versions and patches.
- Minimal UI:
  - create/select a project
  - a project panel listing items by type
  - manual edits go **through the same patch pipeline** (you are just another proposer)

**Why AI-free first:** the validator is the safety guarantee. Building and testing it on its own means bugs can't be blamed on the model.

### Phase 3: AI proposals, using Architect mode only

**Steps:**
- Patch contract in the prompt.
- `null-patch` block parsing, reusing the tag machinery.
- **Review card:** each op as a readable sentence with a checkbox, plus Approve / Reject all.
- Patch log (approved, rejected, stale).
- State digest in every project chat.
- Stages 1–2 (Intake, Interrogation) only.

**Done when:** you can go from a messy idea to a structured set of questions, assumptions and proposed decisions, and nothing changes without your click.

### Phase 4: All four modes and the full lifecycle

**Steps:**
- Stress Test, Scope Cut and Deconstruct prompts, plus validator allow-lists.
- Mode picker in the `+` menu and as slash commands.
- Stage transitions as approved ops, with readiness hints.
- Heavy-reasoning routing to MAX / Gemini Pro.

**Why after Phase 3:** one mode working end-to-end shows whether the patch format is right before it's multiplied by four.

### Phase 5: Conflicts, health, history and Obsidian export

**Steps:**
- Conflict list and resolution flow.
- Health indicator with explanations.
- Version timeline with diff and restore.
- Helper overwrite mode and the generated vault folder per project.
- The Execution Blueprint export, written as a hand-off doc for Claude Code or Codex.

### Phase 6: Hardening

**Steps:**
- Serve NULL from the helper (own origin, closed CORS), and migrate data via export/import.
- Turn user memories into proposed "About me" entries.
- Move chats from localStorage to IndexedDB.
- A small mode-quality benchmark reusing `train_eval.js`'s structure.
- Optionally split the remaining big chunks of `NULL.html`: AI streaming to `null_ai.js`, the markdown renderer to its own file.

---

## 13. Decisions that are yours to make

These change the design, so they shouldn't be guessed:

1. **Chats vs projects.**
   - *Recommendation:* a project owns many chats, and you can still have "no project" scratch chats.
   - Alternative: one project = one long chat.
2. **Approval granularity.**
   - *Recommendation:* approve every op at first, then pre-tick low-risk ones once you trust it.
3. **Persona scope.** Keep the dry, cocky voice in all modes, or soften it outside Stress Test? (Stored project text should be neutral either way.)
4. **Backup providers.** Keep Cerebras and the custom endpoint alongside Gemini, or trim to Groq + Gemini? They're isolated, so keeping them costs nothing.
5. **Where generated notes go.**
   - *Recommendation:* a `NULL/<project>/` folder inside your existing vault.
   - Alternative: a separate vault just for NULL projects.
6. **Old chats.** Keep the Roblox-era chats viewable, export and archive them, or delete them once Phase 1 is done?
