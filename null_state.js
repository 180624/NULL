// ================================================================
//  null_state.js - NULL's deterministic Project State engine.
//
//  the rule it enforces: AI proposes, code validates, the human approves.
//  nothing in here calls an AI, touches the DOM, storage or the network,
//  and nothing reads the clock unless you don't pass `now`. same input,
//  same output, every time - so it can be unit-tested in node
//  (tests/state.test.js) and loaded unchanged by NULL.html.
//
//    project  = { format, schema, state, versions[], patchLog[] }
//    state    = the authoritative knowledge document (project_state.json)
//    versions = the last 30 full snapshots (forward-only undo)
//    patchLog = every batch ever proposed: applied, partial, rejected, stale
//
//  spec: NULL_MASTER_SPEC.md part A (A3-A8).
// ================================================================
(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.NULL_STATE = api;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ================================================================
     1. vocabulary: stages, modes, item kinds, relations, operations
     ================================================================ */
  const SCHEMA = 1;
  const MAX_VERSIONS = 30;          // snapshots kept for restore (A6.5)
  const MAX_OPS = 40;               // ops per batch
  const MAX_SPLIT_PARTS = 8;
  const STAGES = ["01_INTAKE", "02_INTERROGATION", "03_DEFINITION", "04_ARCHITECTURE", "05_EXECUTION_BLUEPRINT", "06_EVOLUTION"];
  const MODES = ["architect", "stress_test", "scope_cut", "deconstruct"];
  // statuses that mean "no longer live knowledge" (kept for history, never deleted by the AI)
  const DEAD = new Set(["cut", "dropped", "rejected", "superseded", "split", "dismissed"]);

  const text = (max, req) => ({ t: "text", max, req: !!req });
  const oneOf = (...v) => ({ t: "enum", v });
  // every kind: its ID prefix, its fields (what the AI may write), its statuses (first = initial)
  const KINDS = {
    decision:    { prefix: "D",  fields: { text: text(500, 1), rationale: text(1000) },
                   statuses: ["confirmed", "proposed", "rejected", "superseded"] },
    requirement: { prefix: "R",  fields: { text: text(500, 1), priority: oneOf("must", "should", "could", "wont") },
                   statuses: ["in", "later", "cut", "split"], defaults: { priority: "should" } },
    constraint:  { prefix: "K",  fields: { text: text(500, 1) }, statuses: ["active", "dropped"] },
    assumption:  { prefix: "A",  fields: { text: text(500, 1), risk: oneOf("low", "medium", "high"), howToTest: text(500) },
                   statuses: ["open", "validated", "invalidated", "dropped", "split"], defaults: { risk: "medium" } },
    question:    { prefix: "Q",  fields: { text: text(500, 1), blocking: { t: "bool" }, answer: text(1000) },
                   statuses: ["open", "answered", "dropped", "split"], defaults: { blocking: false } },
    risk:        { prefix: "RK", fields: { text: text(500, 1), severity: oneOf("low", "medium", "high"), mitigation: text(500) },
                   statuses: ["open", "mitigated", "accepted", "dropped", "split"], defaults: { severity: "medium" } },
    component:   { prefix: "C",  fields: { name: text(120, 1), role: text(500) }, statuses: ["active", "cut", "split"] },
    milestone:   { prefix: "M",  fields: { name: text(120, 1), goal: text(500) }, statuses: ["planned", "active", "done", "cut", "split"] },
    task:        { prefix: "T",  fields: { text: text(500, 1) }, statuses: ["todo", "doing", "done", "cut", "split"] },
    conflict:    { prefix: "X",  fields: { text: text(500, 1), between: { t: "idlist", min: 2, max: 6, fixed: true }, resolution: text(1000, 0) },
                   statuses: ["open", "resolved", "dismissed"], humanFields: ["resolution"] },
    source:      { prefix: "S",  fields: { name: text(120, 1), summary: text(1000) }, statuses: ["active", "dropped"] }
  };
  const KIND_ORDER = Object.keys(KINDS);
  const PREFIX_KIND = {};
  for (const k of KIND_ORDER) PREFIX_KIND[KINDS[k].prefix] = k;
  // statuses only a human sets, on kinds whose status the AI never touches directly
  const HUMAN_STATUS_KINDS = new Set(["decision", "conflict"]);

  const RELS = ["depends_on", "part_of", "supersedes", "resolves", "relates_to"];
  const ACYCLIC_RELS = ["depends_on", "part_of"];

  // op name -> allowed keys, required keys, who may use it
  const OPS = {
    add_item:          { keys: ["kind", "ref", "item"], req: ["kind", "item"], ai: true },
    update_item:       { keys: ["id", "set"], req: ["id", "set"], ai: true },
    link:              { keys: ["from", "rel", "to"], req: ["from", "rel", "to"], ai: true },
    unlink:            { keys: ["from", "rel", "to"], req: ["from", "rel", "to"], ai: true },
    retire_item:       { keys: ["id", "as", "reason"], req: ["id", "reason"], ai: true },
    split_item:        { keys: ["id", "into", "reason"], req: ["id", "into"], ai: true },
    propose_rejection: { keys: ["id", "reason"], req: ["id", "reason"], ai: true },
    propose_stage:     { keys: ["to", "reason"], req: ["to", "reason"], ai: true },
    // human-only (A6.2): UI buttons, never accepted from an AI patch
    confirm_decision:  { keys: ["id"], req: ["id"] },
    reject_decision:   { keys: ["id", "reason"], req: ["id"] },
    reopen_decision:   { keys: ["id", "reason"], req: ["id"] },
    resolve_conflict:  { keys: ["id", "resolution"], req: ["id", "resolution"] },
    dismiss_conflict:  { keys: ["id", "reason"], req: ["id"] },
    set_stage:         { keys: ["to"], req: ["to"] },
    delete_item:       { keys: ["id"], req: ["id"] },
    edit_item:         { keys: ["id", "set"], req: ["id", "set"] }
  };
  const HUMAN_ONLY = new Set(Object.keys(OPS).filter(o => !OPS[o].ai).concat(["restore_version"]));
  const AI_OPS = Object.keys(OPS).filter(o => OPS[o].ai);

  // what each mode may propose (A4). checked in code, not left to the prompt.
  const MODE_RULES = {
    architect:   { ops: AI_OPS },
    stress_test: { ops: ["add_item", "link", "update_item"], addKinds: ["assumption", "question", "conflict", "risk"],
                   updateKinds: { question: null, assumption: null }, updateOnlyOpen: true },
    scope_cut:   { ops: ["retire_item", "update_item", "add_item"], addKinds: ["decision"],
                   updateKinds: { requirement: ["priority", "status"], milestone: ["status"], task: ["status"] } },
    deconstruct: { ops: ["add_item", "link", "split_item"] }
  };

  /* ================================================================
     2. small helpers
     ================================================================ */
  const ID_RE = /^(RK|[DRKAQCMTXS])-([1-9]\d*)$/;
  const REF_RE = /^[a-z][a-z0-9_]{0,23}$/;     // temporary names the AI gives new items (n1, auth, ...)
  const clone = x => JSON.parse(JSON.stringify(x));
  const nowOf = opts => (opts && opts.now) || new Date().toISOString();
  const isObj = x => !!x && typeof x === "object" && !Array.isArray(x);
  const kindOfId = id => { const m = ID_RE.exec(String(id)); return m ? PREFIX_KIND[m[1]] : null; };
  const isDead = item => !!item && DEAD.has(item.status);
  const labelOf = item => item ? (item.text || item.name || item.id) : "";
  const normText = s => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  function idCmp(a, b) {
    const ma = ID_RE.exec(a), mb = ID_RE.exec(b);
    if (!ma || !mb) return a < b ? -1 : a > b ? 1 : 0;
    return KIND_ORDER.indexOf(PREFIX_KIND[ma[1]]) - KIND_ORDER.indexOf(PREFIX_KIND[mb[1]]) || Number(ma[2]) - Number(mb[2]);
  }
  const linkCmp = (a, b) => idCmp(a.from, b.from) || RELS.indexOf(a.rel) - RELS.indexOf(b.rel) || idCmp(a.to, b.to);
  // stable JSON: object keys sorted, so equal data always prints the same bytes
  function stable(x) {
    if (Array.isArray(x)) return "[" + x.map(stable).join(",") + "]";
    if (isObj(x)) return "{" + Object.keys(x).sort().map(k => JSON.stringify(k) + ":" + stable(x[k])).join(",") + "}";
    return JSON.stringify(x);
  }
  const err = (step, index, code, message) => ({ step, index, code, message });

  /* ================================================================
     3. creating and checking a project
     ================================================================ */
  function emptyState(opts) {
    const at = nowOf(opts);
    return {
      schema: SCHEMA, id: String(opts.id), version: 1, createdAt: at, updatedAt: at,
      meta: { name: String(opts.name || "Untitled project").trim().slice(0, 120), oneLiner: String(opts.oneLiner || "").trim().slice(0, 300), stage: STAGES[0] },
      counters: {}, items: [], links: []
    };
  }
  // opts: { id, name, oneLiner, now }
  function createProject(opts) {
    if (!opts || !opts.id) throw new Error("createProject needs an id");
    const state = emptyState(opts);
    return {
      format: "null-project", schema: SCHEMA, state,
      versions: [{ version: 1, at: state.createdAt, actor: "human", note: "project created", changed: [], state: clone(state) }],
      patchLog: []
    };
  }

  // a state read from disk or IndexedDB: is it well-formed? (returns a list of problems, empty = fine)
  function validateState(state) {
    const out = [];
    if (!isObj(state)) return ["state is not an object"];
    if (state.schema !== SCHEMA) out.push("unknown schema " + state.schema);
    if (!Number.isInteger(state.version) || state.version < 1) out.push("bad version");
    if (!isObj(state.meta) || !STAGES.includes(state.meta.stage)) out.push("bad meta or stage");
    if (!Array.isArray(state.items) || !Array.isArray(state.links)) return out.concat("items/links missing");
    const ids = new Set();
    for (const it of state.items) {
      if (!it || !ID_RE.test(it.id)) { out.push("bad item id " + (it && it.id)); continue; }
      if (ids.has(it.id)) out.push("duplicate id " + it.id);
      ids.add(it.id);
      if (kindOfId(it.id) !== it.kind) out.push(it.id + " has the wrong kind");
      else if (!KINDS[it.kind].statuses.includes(it.status)) out.push(it.id + " has an unknown status " + it.status);
    }
    for (const l of state.links) {
      if (!RELS.includes(l.rel)) out.push("unknown relation " + l.rel);
      if (!ids.has(l.from) || !ids.has(l.to)) out.push("link " + l.from + " " + l.rel + " " + l.to + " points at a missing item");
    }
    for (const rel of ACYCLIC_RELS) { const c = findCycle(state, rel); if (c) out.push(rel + " cycle: " + c.join(" -> ")); }
    return out;
  }

  /* ================================================================
     4. reading a batch: [[STATE_PATCH_BATCH: {...}]] or a plain object
     ================================================================ */
  function lenientJson(raw) {
    try { return JSON.parse(raw); } catch (e) {}
    const fixed = String(raw).replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/'([^'\\]*)'(\s*[:,}\]])/g, '"$1"$2')
      .replace(/([{,]\s*)([A-Za-z_][\w]*)\s*:/g, '$1"$2":');
    try { return JSON.parse(fixed); } catch (e) { return undefined; }
  }
  // returns { batch } or { error }. a reply may contain at most one batch.
  function parseBatch(input) {
    if (isObj(input)) return { batch: input };
    const s = String(input || "");
    const tags = [];
    // the json ends at the "}]]" that balances the opening brace
    const re = /\[\[\s*STATE_PATCH_BATCH\s*:\s*/g;
    let m;
    while ((m = re.exec(s))) {
      const start = re.lastIndex;
      let depth = 0, inStr = false, esc = false, end = -1;
      for (let i = start; i < s.length; i++) {
        const c = s[i];
        if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
        if (c === '"') inStr = true;
        else if (c === "{") depth++;
        else if (c === "}") { depth--; if (depth === 0) { end = i + 1; break; } }
      }
      tags.push(end > 0 ? s.slice(start, end) : null);
      if (end > 0) re.lastIndex = end;
    }
    if (!tags.length) {
      if (/^\s*\{/.test(s)) { const j = lenientJson(s.trim()); return isObj(j) ? { batch: j } : { error: "the batch json didn't parse" }; }
      return { error: "no STATE_PATCH_BATCH found" };
    }
    if (tags.length > 1) return { error: "only one STATE_PATCH_BATCH per reply (found " + tags.length + ")" };
    if (!tags[0]) return { error: "the STATE_PATCH_BATCH tag isn't closed" };
    const j = lenientJson(tags[0]);
    return isObj(j) ? { batch: j } : { error: "the batch json didn't parse" };
  }

  /* ================================================================
     5. validation (A6.3): parse -> schema -> permissions -> references
        -> duplicates -> cycles -> baseVersion -> classification
     ================================================================ */
  const BATCH_KEYS = ["baseVersion", "mode", "summary", "ops", "sourceThreadId", "sourceMessageId"];

  // check one text field value. returns an error message or ""
  function checkValue(spec, v, name) {
    if (spec.t === "text") {
      if (typeof v !== "string" || !v.trim()) return name + " must be non-empty text";
      if (v.length > spec.max) return name + " is too long (" + v.length + " > " + spec.max + " characters)";
      if (/(^|\n)\s{0,3}#{1,6}\s/.test(v)) return name + " can't contain markdown headings";
      if (/\[\[|\]\]/.test(v)) return name + " can't contain [[ ]] tags";
      return "";
    }
    if (spec.t === "bool") return typeof v === "boolean" ? "" : name + " must be true or false";
    if (spec.t === "enum") return spec.v.includes(v) ? "" : name + " must be one of " + spec.v.join(", ");
    if (spec.t === "idlist") {
      if (!Array.isArray(v) || v.length < spec.min || v.length > spec.max) return name + " must list " + spec.min + "-" + spec.max + " items";
      if (v.some(x => typeof x !== "string" || !(ID_RE.test(x) || REF_RE.test(x)))) return name + " must contain item ids or refs";
      if (new Set(v).size !== v.length) return name + " lists the same item twice";
      return "";
    }
    return name + " has an unknown type";
  }
  // fields of a new item (partial = an update's "set")
  function checkFields(kind, obj, ctx, partial) {
    const def = KINDS[kind];
    const out = [];
    if (!isObj(obj)) return [[2, "the fields must be an object"]];
    for (const k of Object.keys(obj)) {
      if (k === "status") {
        if (!partial && ctx.actor !== "human") { out.push([3, "the AI can't set status on a new item"]); continue; }
        if (!def.statuses.includes(obj.status)) { out.push([2, "status must be one of " + def.statuses.join(", ")]); continue; }
        if (ctx.actor !== "human" && HUMAN_STATUS_KINDS.has(kind)) { out.push([3, kind + " status is human-only"]); continue; }
        if (ctx.actor !== "human" && DEAD.has(obj.status)) { out.push([3, "use retire_item to set " + obj.status]); continue; }
        if (partial && HUMAN_STATUS_KINDS.has(kind)) { out.push([3, "use the " + kind + " actions to change its status"]); continue; }
        continue;
      }
      const spec = def.fields[k];
      if (!spec) { out.push([2, "unknown field \"" + k + "\" for " + kind]); continue; }
      if (partial && spec.fixed) { out.push([2, k + " can't be changed after creation"]); continue; }
      if (ctx.actor !== "human" && (def.humanFields || []).includes(k)) { out.push([3, k + " is human-only"]); continue; }
      const bad = checkValue(spec, obj[k], k);
      if (bad) out.push([2, bad]);
    }
    if (!partial) for (const [k, spec] of Object.entries(def.fields)) if (spec.req && obj[k] === undefined) out.push([2, kind + " needs " + k]);
    if (partial && !Object.keys(obj).length) out.push([2, "set is empty"]);
    return out;
  }

  // shape of one op, independent of the current state (steps 2-3)
  function checkOpShape(op, i, ctx) {
    const out = [];
    if (!isObj(op) || typeof op.op !== "string") return [err(2, i, "shape", "each op must be an object with an \"op\" name")];
    const name = op.op;
    if (HUMAN_ONLY.has(name) && ctx.actor !== "human") return [err(3, i, "human_only", name + " is human-only: the AI can't propose it")];
    const def = OPS[name];
    if (!def) return [err(2, i, "unknown_op", "unknown op \"" + name + "\"")];
    for (const k of Object.keys(op)) if (k !== "op" && !def.keys.includes(k)) out.push(err(2, i, "unknown_field", name + " doesn't take \"" + k + "\""));
    for (const k of def.req) if (op[k] === undefined || op[k] === "") out.push(err(2, i, "missing", name + " needs \"" + k + "\""));
    if (out.length) return out;
    const textOk = (v, n, max) => { const b = checkValue(text(max, 1), v, n); if (b) out.push(err(2, i, "field", b)); };
    if (op.reason !== undefined) textOk(op.reason, "reason", 300);
    if (op.resolution !== undefined) textOk(op.resolution, "resolution", 1000);
    if (name === "add_item") {
      if (!KINDS[op.kind]) out.push(err(2, i, "kind", "unknown kind \"" + op.kind + "\""));
      else for (const [s, m] of checkFields(op.kind, op.item, ctx, false)) out.push(err(s, i, "field", m));
      if (op.ref !== undefined && (typeof op.ref !== "string" || !REF_RE.test(op.ref))) out.push(err(2, i, "ref", "ref must be a short lowercase name like n1"));
    }
    if ((name === "link" || name === "unlink") && !RELS.includes(op.rel)) out.push(err(2, i, "rel", "rel must be one of " + RELS.join(", ")));
    if (name === "retire_item" && op.as !== undefined && op.as !== "cut" && op.as !== "dropped") out.push(err(2, i, "as", "as must be cut or dropped"));
    if ((name === "propose_stage" || name === "set_stage") && !STAGES.includes(op.to)) out.push(err(2, i, "stage", "stage must be one of " + STAGES.join(", ")));
    if ((name === "update_item" || name === "edit_item") && !isObj(op.set)) out.push(err(2, i, "set", "set must be an object"));
    if (name === "split_item") {
      if (!Array.isArray(op.into) || op.into.length < 2 || op.into.length > MAX_SPLIT_PARTS) out.push(err(2, i, "into", "into must list 2-" + MAX_SPLIT_PARTS + " parts"));
      else op.into.forEach((p, k) => {
        if (!isObj(p) || !isObj(p.item) || Object.keys(p).some(x => x !== "ref" && x !== "item")) out.push(err(2, i, "into", "part " + (k + 1) + " must be { ref?, item }"));
        else if (p.ref !== undefined && !REF_RE.test(p.ref)) out.push(err(2, i, "ref", "part " + (k + 1) + " has a bad ref"));
      });
    }
    // mode allow-list (static part)
    if (ctx.actor !== "human") {
      const rules = MODE_RULES[ctx.mode];
      if (!rules.ops.includes(name)) out.push(err(3, i, "mode", ctx.mode + " mode can't " + name));
      else if (name === "add_item" && rules.addKinds && !rules.addKinds.includes(op.kind)) out.push(err(3, i, "mode", ctx.mode + " mode can't add a " + op.kind));
    }
    return out;
  }

  // the state-dependent checks, op by op on a working copy (steps 3-5), then applied so later ops see earlier ones
  function simulate(state, ops, ctx) {
    const sim = clone(state);
    const errors = [];
    const refMap = {};            // ref -> temporary id
    const refOfId = {};           // temporary id -> ref (for readable messages)
    const touchedFields = new Set();
    const touched = new Set();    // ids that existed before this batch and that it touches (for rebase)
    const name = id => refOfId[id] || id;
    const byId = id => sim.items.find(x => x.id === id);
    const resolve = (x, i, field) => {
      if (typeof x !== "string") { errors.push(err(4, i, "ref", field + " must be an id or ref")); return null; }
      if (refMap[x]) return refMap[x];
      if (REF_RE.test(x)) { errors.push(err(4, i, "ref", "ref \"" + x + "\" isn't defined earlier in this batch")); return null; }
      if (!byId(x)) { errors.push(err(4, i, "ref", x + " doesn't exist")); return null; }
      if (state.items.some(it => it.id === x)) touched.add(x);
      return x;
    };
    const field = (i, id, f) => { const k = id + "." + f; if (touchedFields.has(k)) errors.push(err(5, i, "same_field", "two ops change " + name(id) + " " + f)); touchedFields.add(k); };
    const ai = ctx.actor !== "human";
    const rules = ai ? MODE_RULES[ctx.mode] : null;
    const defineRef = (ref, i) => {
      if (ref === undefined) return true;
      if (refMap[ref]) { errors.push(err(5, i, "dup_ref", "ref \"" + ref + "\" is defined twice")); return false; }
      return true;
    };
    const dupText = (kind, fields, i) => {
      const key = normText(fields.text || fields.name);
      const twin = sim.items.find(it => it.kind === kind && !isDead(it) && normText(it.text || it.name) === key);
      if (twin) errors.push(err(5, i, "duplicate", "a " + kind + " saying this already exists: " + name(twin.id)));
    };

    ops.forEach((op, i) => {
      const before = errors.length;
      const n = op.op;
      if (n === "add_item") {
        if (!defineRef(op.ref, i)) return;
        const item = clone(op.item);
        if (op.kind === "conflict") {
          const ids = item.between.map(x => resolve(x, i, "between"));
          if (ids.some(x => !x)) return;
          if (ids.some(x => isDead(byId(x)))) errors.push(err(4, i, "dead", "a conflict can't point at a retired item"));
          item.between = ids;
        }
        dupText(op.kind, item, i);
        if (errors.length > before) return;
        const id = addItem(sim, op.kind, item, ctx);
        if (op.ref) { refMap[op.ref] = id; refOfId[id] = op.ref; }
        return;
      }
      if (n === "propose_stage" || n === "set_stage") {
        if (op.to === sim.meta.stage) errors.push(err(4, i, "stage", "the project is already in " + op.to));
        field(i, "meta", "stage");
        touched.add("stage");
        if (errors.length === before) sim.meta.stage = op.to;
        return;
      }
      if (n === "link" || n === "unlink") {
        const from = resolve(op.from, i, "from"), to = resolve(op.to, i, "to");
        if (!from || !to) return;
        const a = byId(from), b = byId(to);
        if (from === to) { errors.push(err(4, i, "self", "an item can't link to itself")); return; }
        const exists = sim.links.some(l => l.from === from && l.rel === op.rel && l.to === to);
        if (n === "unlink") {
          if (!exists) errors.push(err(4, i, "missing_link", "there is no " + name(from) + " " + op.rel + " " + name(to) + " link"));
          else sim.links = sim.links.filter(l => !(l.from === from && l.rel === op.rel && l.to === to));
          return;
        }
        if (exists) { errors.push(err(5, i, "duplicate", name(from) + " " + op.rel + " " + name(to) + " already exists")); return; }
        const bad = linkRule(op.rel, a, b);
        if (bad) { errors.push(err(4, i, "link_kind", bad)); return; }
        if (ai && (isDead(a) || (isDead(b) && op.rel !== "supersedes"))) { errors.push(err(4, i, "dead", "can't link a retired item (" + name(isDead(a) ? from : to) + ")")); return; }
        if (op.rel === "supersedes") {
          if (isDead(b)) { errors.push(err(4, i, "dead", name(to) + " is already " + b.status)); return; }
          field(i, to, "status");
          b.status = "superseded";
        }
        sim.links.push({ from, rel: op.rel, to });
        return;
      }
      // everything else targets one existing item
      const id = resolve(op.id, i, "id");
      if (!id) return;
      const it = byId(id);
      const def = KINDS[it.kind];
      if (n === "update_item" || n === "edit_item") {
        if (ai) {
          if (isDead(it)) { errors.push(err(4, i, "dead", name(id) + " is " + it.status + ": it can't be edited")); return; }
          if (it.kind === "decision" && it.status === "confirmed") { errors.push(err(3, i, "confirmed", name(id) + " is a confirmed decision: propose a new decision that supersedes it")); return; }
          if (it.kind === "conflict") { errors.push(err(3, i, "human_only", "conflicts are resolved or dismissed by a human")); return; }
          if (rules.updateKinds) {
            if (!(it.kind in rules.updateKinds)) { errors.push(err(3, i, "mode", ctx.mode + " mode can't edit a " + it.kind)); return; }
            const allowed = rules.updateKinds[it.kind];
            if (allowed && Object.keys(op.set).some(k => !allowed.includes(k))) { errors.push(err(3, i, "mode", ctx.mode + " mode can only change " + allowed.join("/") + " of a " + it.kind)); return; }
            if (rules.updateOnlyOpen && it.status !== "open") { errors.push(err(3, i, "mode", ctx.mode + " mode only edits open questions and assumptions")); return; }
          }
        }
        for (const [s, m] of checkFields(it.kind, op.set, ctx, true)) errors.push(err(s, i, "field", m));
        if (errors.length > before) return;
        for (const k of Object.keys(op.set)) field(i, id, k);
        if (op.set.text || op.set.name) { const key = normText(op.set.text || op.set.name); const twin = sim.items.find(x => x !== it && x.kind === it.kind && !isDead(x) && normText(x.text || x.name) === key); if (twin) errors.push(err(5, i, "duplicate", "a " + it.kind + " saying this already exists: " + name(twin.id))); }
        if (errors.length === before) Object.assign(it, clone(op.set));
        return;
      }
      if (n === "retire_item") {
        if (isDead(it)) { errors.push(err(4, i, "dead", name(id) + " is already " + it.status)); return; }
        if (HUMAN_STATUS_KINDS.has(it.kind)) { errors.push(err(3, i, "human_only", it.kind === "decision" ? "use propose_rejection for a decision" : "conflicts are dismissed by a human")); return; }
        const as = op.as || (def.statuses.includes("cut") ? "cut" : "dropped");
        if (!def.statuses.includes(as)) { errors.push(err(4, i, "as", "a " + it.kind + " can't be " + as)); return; }
        field(i, id, "status");
        it.status = as;
        return;
      }
      if (n === "split_item") {
        if (isDead(it)) { errors.push(err(4, i, "dead", name(id) + " is already " + it.status)); return; }
        if (!def.statuses.includes("split")) { errors.push(err(4, i, "split", "a " + it.kind + " can't be split")); return; }
        field(i, id, "status");
        for (const p of op.into) {
          for (const [s, m] of checkFields(it.kind, p.item, ctx, false)) errors.push(err(s, i, "field", m));
          if (p.ref !== undefined && (refMap[p.ref] || op.into.filter(q => q.ref === p.ref).length > 1)) errors.push(err(5, i, "dup_ref", "ref \"" + p.ref + "\" is defined twice"));
        }
        if (errors.length > before) return;
        it.status = "split";
        for (const p of op.into) {
          dupText(it.kind, p.item, i);
          const pid = addItem(sim, it.kind, clone(p.item), ctx);
          sim.links.push({ from: pid, rel: "part_of", to: id });
          if (p.ref) { refMap[p.ref] = pid; refOfId[pid] = p.ref; }
        }
        return;
      }
      // decision and conflict actions
      const need = (kind, statuses, what) => {
        if (it.kind !== kind) { errors.push(err(4, i, "kind", name(id) + " isn't a " + kind)); return false; }
        if (!statuses.includes(it.status)) { errors.push(err(4, i, "status", name(id) + " is " + it.status + ": can't " + what)); return false; }
        field(i, id, "status");
        return true;
      };
      if (n === "propose_rejection" || n === "reject_decision") { if (need("decision", ["proposed", "confirmed"], "reject it")) it.status = "rejected"; return; }
      if (n === "confirm_decision") { if (need("decision", ["proposed"], "confirm it")) it.status = "confirmed"; return; }
      if (n === "reopen_decision") { if (need("decision", ["confirmed", "rejected"], "reopen it")) it.status = "proposed"; return; }
      if (n === "resolve_conflict") { if (need("conflict", ["open"], "resolve it")) it.status = "resolved"; return; }
      if (n === "dismiss_conflict") { if (need("conflict", ["open"], "dismiss it")) it.status = "dismissed"; return; }
      if (n === "delete_item") { removeItem(sim, id); return; }
    });
    return { sim, errors, refMap, refOfId, touched };
  }

  // which relations make sense between which kinds
  function linkRule(rel, a, b) {
    if (rel === "supersedes") return a.kind === "decision" && b.kind === "decision" ? "" : "supersedes links one decision to another";
    if (rel === "part_of") return a.kind === b.kind || (a.kind === "task" && b.kind === "milestone") ? "" : "part_of joins items of the same kind (or a task to a milestone)";
    if (rel === "depends_on") return ["conflict", "source"].includes(a.kind) || ["conflict", "source"].includes(b.kind) ? "conflicts and sources can't depend on anything" : "";
    if (rel === "resolves") return ["question", "conflict", "risk", "assumption"].includes(b.kind) ? "" : "resolves points at a question, conflict, risk or assumption";
    return "";
  }

  // directed cycle in one relation, or null. returns the ids along the loop.
  function findCycle(state, rel) {
    const next = {};
    for (const l of state.links) if (l.rel === rel) (next[l.from] = next[l.from] || []).push(l.to);
    for (const k of Object.keys(next)) next[k].sort(idCmp);
    const color = {};
    const stack = [];
    const visit = id => {
      color[id] = 1; stack.push(id);
      for (const to of next[id] || []) {
        if (color[to] === 1) return stack.slice(stack.indexOf(to)).concat(to);
        if (!color[to]) { const c = visit(to); if (c) return c; }
      }
      color[id] = 2; stack.pop();
      return null;
    };
    for (const id of Object.keys(next).sort(idCmp)) if (!color[id]) { const c = visit(id); if (c) return c; }
    return null;
  }

  // ctx: { actor: "ai" | "human", mode } -> full report. the project is never changed.
  function validateBatch(project, input, opts) {
    opts = opts || {};
    const actor = opts.actor === "human" ? "human" : "ai";
    const state = project.state;
    const report = (status, errors, extra) => Object.assign({ ok: status === "valid", status, errors }, extra || {});

    // step 1: parse
    const parsed = parseBatch(input);
    if (parsed.error) return report("rejected", [err(1, -1, "parse", parsed.error)]);
    const b = parsed.batch;
    const e1 = [];
    for (const k of Object.keys(b)) if (!BATCH_KEYS.includes(k)) e1.push(err(1, -1, "unknown_field", "batch doesn't take \"" + k + "\""));
    if (!Number.isInteger(b.baseVersion) || b.baseVersion < 1) e1.push(err(1, -1, "base_version", "baseVersion must be the version number you saw"));
    if (!Array.isArray(b.ops) || !b.ops.length) e1.push(err(1, -1, "ops", "ops must be a non-empty list"));
    else if (b.ops.length > MAX_OPS) e1.push(err(1, -1, "ops", "too many ops (" + b.ops.length + " > " + MAX_OPS + ")"));
    if (actor === "ai" && !MODES.includes(b.mode)) e1.push(err(1, -1, "mode", "mode must be one of " + MODES.join(", ")));
    if (b.summary !== undefined && (typeof b.summary !== "string" || b.summary.length > 300)) e1.push(err(1, -1, "summary", "summary must be text up to 300 characters"));
    if (e1.length) return report("rejected", e1);
    // the thread's mode is set by the app, not by the model: a stress test thread can't label its batch "architect"
    if (actor === "ai" && opts.mode && b.mode !== opts.mode)
      return report("rejected", [err(3, -1, "mode_mismatch", "this thread is in " + opts.mode + " mode, but the batch says \"" + b.mode + "\"")]);
    const ctx = { actor, mode: b.mode, version: state.version + 1 };

    // steps 2-3: shape, fields, static permissions
    const e2 = [];
    b.ops.forEach((op, i) => e2.push(...checkOpShape(op, i, ctx)));
    // step 5 (static part): the exact same op twice
    const seen = {};
    b.ops.forEach((op, i) => { const k = stable(op); if (seen[k] !== undefined) e2.push(err(5, i, "duplicate_op", "op " + (i + 1) + " repeats op " + (seen[k] + 1))); else seen[k] = i; });
    if (e2.length) return report("rejected", e2.sort((x, y) => x.step - y.step || x.index - y.index));

    // steps 3-5 against the state
    const sim = simulate(state, b.ops, ctx);
    if (sim.errors.length) return report("rejected", sim.errors.sort((x, y) => x.step - y.step || x.index - y.index));

    // step 6: cycles after the dry run
    const e6 = [];
    for (const rel of ACYCLIC_RELS) {
      const c = findCycle(sim.sim, rel);
      if (c) e6.push(err(6, -1, "cycle", rel + " would form a loop: " + c.map(id => sim.refOfId[id] || id).join(" -> ")));
    }
    if (e6.length) return report("rejected", e6);

    // step 7: baseVersion (concurrency guard)
    let rebased = false;
    if (b.baseVersion > state.version) return report("rejected", [err(7, -1, "base_version", "baseVersion " + b.baseVersion + " is newer than the project (v" + state.version + ")")]);
    if (b.baseVersion < state.version) {
      const later = project.versions.filter(v => v.version > b.baseVersion && v.version <= state.version);
      if (later.length < state.version - b.baseVersion) return report("stale", [err(7, -1, "stale", "v" + b.baseVersion + " is older than the kept history; re-propose against v" + state.version)]);
      const changed = new Set();
      for (const v of later) for (const id of v.changed) changed.add(id);
      const hit = [...sim.touched].filter(id => changed.has(id)).sort(idCmp);
      if (hit.length) return report("stale", [err(7, -1, "stale", "changed since v" + b.baseVersion + ": " + hit.join(", ") + ". re-propose against v" + state.version)]);
      rebased = true;
    }

    // step 8: classification for the approval card (Q2)
    const ops = b.ops.map((op, i) => Object.assign({ index: i }, classify(op, state, sim)));
    return report("valid", [], { rebased, ops, batch: b, preview: sim.sim, refMap: sim.refMap });
  }

  // Q2: low-risk additive ops are pre-ticked, everything consequential starts unticked
  function classify(op, state, sim) {
    const kindOf = x => { const id = sim.refMap[x] || x; const it = sim.sim.items.find(i => i.id === id) || state.items.find(i => i.id === id); return it ? it.kind : null; };
    let label = op.op;
    if (op.op === "add_item") label = { assumption: "add_assumption", question: "add_question", task: "upsert_task", decision: "confirm_decision", constraint: "add_constraint", conflict: "record_conflict" }[op.kind] || "add_" + op.kind;
    if (op.op === "update_item" && kindOf(op.id) === "task") label = "upsert_task";
    if (op.op === "link" && op.rel === "supersedes") label = "supersede_decision";
    const preTicked = ["add_assumption", "add_question", "upsert_task"].includes(label);
    return { label, preTicked, consequential: !preTicked, describe: describeOp(op, state, sim) };
  }

  // one plain-language before -> after line per op, for the patch preview card
  function describeOp(op, state, sim) {
    const show = x => { const id = sim.refMap[x] || x; const it = state.items.find(i => i.id === id); return it ? it.id + " \u201c" + labelOf(it) + "\u201d" : "new " + ((sim.sim.items.find(i => i.id === id) || {}).kind || "item") + " (" + x + ")"; };
    const n = op.op;
    if (n === "add_item") return { before: "\u2014", after: "new " + op.kind + ": " + labelOf(op.item) };
    if (n === "update_item" || n === "edit_item") {
      const it = state.items.find(i => i.id === (sim.refMap[op.id] || op.id)) || {};
      const keys = Object.keys(op.set).sort();
      return { before: show(op.id) + " " + keys.map(k => k + ": " + (it[k] === undefined ? "\u2014" : it[k])).join(", "), after: keys.map(k => k + ": " + op.set[k]).join(", ") };
    }
    if (n === "link") return { before: "\u2014", after: show(op.from) + " " + op.rel.replace("_", " ") + " " + show(op.to) };
    if (n === "unlink") return { before: show(op.from) + " " + op.rel.replace("_", " ") + " " + show(op.to), after: "\u2014" };
    if (n === "retire_item") return { before: show(op.id), after: (op.as || "retired") + ": " + op.reason };
    if (n === "split_item") return { before: show(op.id), after: "split into " + op.into.map(p => "\u201c" + labelOf(p.item) + "\u201d").join(", ") };
    if (n === "propose_rejection") return { before: show(op.id), after: "rejected: " + op.reason };
    if (n === "propose_stage" || n === "set_stage") return { before: "stage " + state.meta.stage, after: "stage " + op.to };
    return { before: op.id ? show(op.id) : "\u2014", after: n.replace(/_/g, " ") };
  }

  /* ================================================================
     6. applying ops (only ever called on approved, validated ops)
     ================================================================ */
  function nextId(state, kind) {
    const p = KINDS[kind].prefix;
    state.counters[p] = (state.counters[p] || 0) + 1;
    return p + "-" + state.counters[p];
  }
  function addItem(state, kind, fields, ctx) {
    const def = KINDS[kind];
    const id = nextId(state, kind);
    const status = fields.status || def.statuses[0];
    delete fields.status;
    const item = Object.assign({ id, kind, status }, clone(def.defaults || {}), fields);
    item.createdIn = ctx.version;
    item.updatedIn = ctx.version;
    if (ctx.origin) item.origin = clone(ctx.origin);
    if (kind === "decision" && status === "confirmed") item.confirmedIn = ctx.version;
    state.items.push(item);
    return id;
  }
  function removeItem(state, id) {
    state.items = state.items.filter(it => it.id !== id);
    state.links = state.links.filter(l => l.from !== id && l.to !== id);
    for (const it of state.items) if (Array.isArray(it.between)) it.between = it.between.filter(x => x !== id);
  }
  // apply validated ops; returns the new state + the ids it touched
  function applyOps(state, ops, ctx) {
    const s = clone(state);
    const refMap = {};
    const changed = new Set();
    const R = x => refMap[x] || x;
    const get = id => s.items.find(it => it.id === id);
    const touch = (it, note) => { it.updatedIn = ctx.version; if (note !== undefined) it.statusNote = note; changed.add(it.id); };
    for (const op of ops) {
      const n = op.op;
      if (n === "add_item") {
        const item = clone(op.item);
        if (item.between) item.between = item.between.map(R);
        const id = addItem(s, op.kind, item, ctx);
        if (op.ref) refMap[op.ref] = id;
        changed.add(id);
      } else if (n === "update_item" || n === "edit_item") {
        const it = get(R(op.id)); Object.assign(it, clone(op.set)); touch(it);
      } else if (n === "link") {
        const l = { from: R(op.from), rel: op.rel, to: R(op.to) };
        s.links.push(l);
        changed.add(l.from); changed.add(l.to);
        if (op.rel === "supersedes") { const old = get(l.to); old.status = "superseded"; touch(old, "superseded by " + l.from); }
      } else if (n === "unlink") {
        const from = R(op.from), to = R(op.to);
        s.links = s.links.filter(l => !(l.from === from && l.rel === op.rel && l.to === to));
        changed.add(from); changed.add(to);
      } else if (n === "retire_item") {
        const it = get(R(op.id)); const def = KINDS[it.kind];
        it.status = op.as || (def.statuses.includes("cut") ? "cut" : "dropped"); touch(it, op.reason);
      } else if (n === "split_item") {
        const it = get(R(op.id));
        it.status = "split"; touch(it, op.reason || "split into parts");
        for (const p of op.into) {
          const pid = addItem(s, it.kind, clone(p.item), ctx);
          s.links.push({ from: pid, rel: "part_of", to: it.id });
          if (p.ref) refMap[p.ref] = pid;
          changed.add(pid);
        }
      } else if (n === "propose_rejection" || n === "reject_decision") {
        const it = get(R(op.id)); it.status = "rejected"; delete it.confirmedIn; touch(it, op.reason || "rejected");
      } else if (n === "confirm_decision") {
        const it = get(R(op.id)); it.status = "confirmed"; it.confirmedIn = ctx.version; delete it.statusNote; touch(it);
      } else if (n === "reopen_decision") {
        const it = get(R(op.id)); it.status = "proposed"; delete it.confirmedIn; touch(it, op.reason || "reopened");
      } else if (n === "resolve_conflict") {
        const it = get(R(op.id)); it.status = "resolved"; it.resolution = op.resolution; touch(it);
      } else if (n === "dismiss_conflict") {
        const it = get(R(op.id)); it.status = "dismissed"; touch(it, op.reason || "dismissed");
      } else if (n === "propose_stage" || n === "set_stage") {
        s.meta.stage = op.to; changed.add("stage");
      } else if (n === "delete_item") {
        removeItem(s, R(op.id)); changed.add(R(op.id));
      }
    }
    s.items.sort((a, b) => idCmp(a.id, b.id));
    s.links.sort(linkCmp);
    return { state: s, refMap, changed: [...changed].sort((a, b) => a === "stage" ? 1 : b === "stage" ? -1 : idCmp(a, b)) };
  }

  /* ================================================================
     7. approval (A6.4): the only way a batch reaches the state
     ================================================================ */
  // which earlier op defines each ref (add_item.ref, split_item parts)
  function refDefiners(ops) {
    const out = {};
    ops.forEach((op, i) => {
      if (op.op === "add_item" && op.ref) out[op.ref] = i;
      if (op.op === "split_item" && Array.isArray(op.into)) for (const p of op.into) if (p.ref) out[p.ref] = i;
    });
    return out;
  }
  function refsUsed(op) {
    const out = [];
    for (const k of ["id", "from", "to"]) if (typeof op[k] === "string" && REF_RE.test(op[k])) out.push(op[k]);
    if (op.op === "add_item" && op.item && Array.isArray(op.item.between)) for (const x of op.item.between) if (REF_RE.test(x)) out.push(x);
    return out;
  }
  function logEntry(project, e) {
    project.patchLog.push(Object.assign({ n: project.patchLog.length + 1 }, e));
  }
  function pushVersion(project, state, entry) {
    project.state = state;
    project.versions.push(Object.assign({ version: state.version }, entry, { state: clone(state) }));
    if (project.versions.length > MAX_VERSIONS) project.versions = project.versions.slice(-MAX_VERSIONS);
  }

  /* opts: { actor, approved: [op indexes] (default all), now, sourceThreadId, sourceMessageId }
     returns { ok, status: applied | partial | rejected | stale | declined, project (new object), version, ids, unticked, errors }
     the input project is never mutated. */
  function approveBatch(project, input, opts) {
    opts = opts || {};
    const actor = opts.actor === "human" ? "human" : "ai";
    const at = nowOf(opts);
    const next = clone(project);
    const parsed = parseBatch(input);
    const raw = parsed.batch || null;
    const base = { at, actor, mode: (actor === "ai" && opts.mode) || (raw && raw.mode), summary: raw && raw.summary, baseVersion: raw && raw.baseVersion,
      sourceThreadId: opts.sourceThreadId || (raw && raw.sourceThreadId) || null, sourceMessageId: opts.sourceMessageId || (raw && raw.sourceMessageId) || null,
      ops: raw ? clone(raw.ops) : null };
    const full = validateBatch(project, input, { actor, mode: opts.mode });
    if (!full.ok) {
      logEntry(next, Object.assign(base, { status: full.status, errors: full.errors }));
      return { ok: false, status: full.status, errors: full.errors, project: next };
    }
    const ops = full.batch.ops;
    // untick anything that needs an op the human left unticked (fixpoint)
    let sel = new Set(Array.isArray(opts.approved) ? opts.approved.filter(i => Number.isInteger(i) && i >= 0 && i < ops.length) : ops.map((_, i) => i));
    const definers = refDefiners(ops);
    const unticked = [];
    for (let changed = true; changed;) {
      changed = false;
      for (const i of [...sel].sort((a, b) => a - b)) {
        const missing = refsUsed(ops[i]).find(r => definers[r] !== undefined && !sel.has(definers[r]));
        if (missing) { sel.delete(i); unticked.push({ index: i, reason: "needs op " + (definers[missing] + 1) + " (" + missing + "), which isn't approved" }); changed = true; }
      }
    }
    const approved = [...sel].sort((a, b) => a - b);
    if (!approved.length) {
      logEntry(next, Object.assign(base, { status: "declined", approved: [], unticked }));
      return { ok: true, status: "declined", project: next, unticked };
    }
    // the approved subset must still be valid on its own (atomic: all of it or none of it)
    const subset = Object.assign({}, full.batch, { ops: approved.map(i => ops[i]) });
    const sub = validateBatch(project, subset, { actor, mode: opts.mode });
    if (!sub.ok) {
      const errors = sub.errors.map(e => Object.assign({}, e, { index: e.index >= 0 ? approved[e.index] : e.index }));
      logEntry(next, Object.assign(base, { status: "rejected", approved, unticked, errors }));
      return { ok: false, status: "rejected", errors, project: next, unticked };
    }
    const version = project.state.version + 1;
    const origin = { threadId: base.sourceThreadId, messageId: base.sourceMessageId };
    const done = applyOps(project.state, subset.ops, { actor, version, origin: origin.threadId || origin.messageId ? origin : null });
    done.state.version = version;
    done.state.updatedAt = at;
    const status = approved.length === ops.length ? "applied" : "partial";
    pushVersion(next, done.state, { at, actor, note: base.summary || (actor === "human" ? "manual change" : "approved patch"), changed: done.changed, batch: next.patchLog.length + 1 });
    logEntry(next, Object.assign(base, { status, approved, unticked, rebased: full.rebased, appliedVersion: version, ids: done.refMap }));
    return { ok: true, status, project: next, version, ids: done.refMap, unticked, rebased: full.rebased };
  }

  // a human action (confirm_decision, set_stage, edit_item, ...) = a one-op human batch against the current version
  function applyHuman(project, action, opts) {
    return approveBatch(project, { baseVersion: project.state.version, ops: [action] }, Object.assign({}, opts, { actor: "human" }));
  }

  /* ================================================================
     8. forward-only undo (A6.5): restoring v7 at v10 creates v11
     ================================================================ */
  function restoreVersion(project, target, opts) {
    const cur = project.state.version;
    if (!Number.isInteger(target) || target >= cur || target < 1) return { ok: false, error: "pick an earlier version than v" + cur };
    const snap = project.versions.find(v => v.version === target);
    if (!snap) return { ok: false, error: "v" + target + " is no longer kept (only the last " + MAX_VERSIONS + " versions are)" };
    const at = nowOf(opts);
    const next = clone(project);
    const s = clone(snap.state);
    s.version = cur + 1;
    s.updatedAt = at;
    // ids are never reused: counters only move forward, even when restoring an older version
    const counters = Object.assign({}, s.counters);
    for (const [p, n] of Object.entries(project.state.counters)) counters[p] = Math.max(counters[p] || 0, n);
    s.counters = counters;
    const d = diffStates(project.state, s);
    const changed = d.added.concat(d.removed, d.changed.map(c => c.id)).sort(idCmp).concat(d.stage ? ["stage"] : []);
    pushVersion(next, s, { at, actor: "human", note: "restored from v" + target, changed, restoredFrom: target });
    logEntry(next, { at, actor: "human", status: "applied", ops: [{ op: "restore_version", version: target }], appliedVersion: s.version });
    return { ok: true, project: next, version: s.version };
  }
  const undo = (project, opts) => restoreVersion(project, project.state.version - 1, opts);

  // what changed between two states (for the timeline and for rebase bookkeeping)
  function diffStates(a, b) {
    const ia = new Map(a.items.map(x => [x.id, x])), ib = new Map(b.items.map(x => [x.id, x]));
    const added = [...ib.keys()].filter(id => !ia.has(id)).sort(idCmp);
    const removed = [...ia.keys()].filter(id => !ib.has(id)).sort(idCmp);
    const changed = [];
    for (const [id, x] of ia) {
      if (!ib.has(id)) continue;
      const y = ib.get(id);
      const fields = [...new Set(Object.keys(x).concat(Object.keys(y)))].filter(k => stable(x[k]) !== stable(y[k])).sort();
      if (fields.length) changed.push({ id, fields });
    }
    changed.sort((p, q) => idCmp(p.id, q.id));
    const la = new Set(a.links.map(stable)), lb = new Set(b.links.map(stable));
    for (const l of a.links.concat(b.links)) {
      if (la.has(stable(l)) !== lb.has(stable(l))) for (const id of [l.from, l.to]) if (ia.has(id) && ib.has(id) && !changed.some(c => c.id === id)) changed.push({ id, fields: ["links"] });
    }
    changed.sort((p, q) => idCmp(p.id, q.id));
    return { added, removed, changed, stage: a.meta.stage !== b.meta.stage ? { from: a.meta.stage, to: b.meta.stage } : null };
  }

  // a version diff as short readable lines, for the timeline (deterministic, newest state b against older a)
  function diffSummary(a, b) {
    const d = diffStates(a, b);
    const ia = new Map(a.items.map(x => [x.id, x])), ib = new Map(b.items.map(x => [x.id, x]));
    const short = v => { const t = v === undefined ? "\u2014" : typeof v === "string" ? v : stable(v); return t.length > 60 ? t.slice(0, 57) + "..." : t; };
    const out = [];
    if (d.stage) out.push("stage " + d.stage.from + " \u2192 " + d.stage.to);
    for (const id of d.added) { const x = ib.get(id); out.push("+ " + id + " " + x.kind + ": " + short(labelOf(x))); }
    for (const id of d.removed) { const x = ia.get(id); out.push("\u2212 " + id + " " + x.kind + " deleted: " + short(labelOf(x))); }
    for (const c of d.changed) {
      const x = ia.get(c.id), y = ib.get(c.id);
      const parts = c.fields.filter(f => !["updatedIn", "createdIn", "origin", "statusNote", "confirmedIn"].includes(f))
        .map(f => f === "links" ? "links changed" : f + " " + short(x[f]) + " \u2192 " + short(y[f]));
      if (parts.length) out.push("~ " + c.id + " " + parts.join("; "));
    }
    return out;
  }

  /* ================================================================
     9. structural conflicts (A6.6) and project health (A6.7)
     ================================================================ */
  function findConflicts(state) {
    const byId = new Map(state.items.map(x => [x.id, x]));
    const out = [];
    for (const l of state.links) {
      const a = byId.get(l.from), b = byId.get(l.to);
      if (!a || !b) continue;
      if (l.rel === "depends_on" && !isDead(a) && isDead(b)) {
        const critical = a.kind === "decision" && a.status === "confirmed";
        out.push({ code: "depends_on_retired", ids: [a.id, b.id], critical, message: a.id + " depends on " + b.id + ", which is " + b.status });
      }
      if (l.rel === "part_of" && a.kind === "task" && b.kind === "milestone" && b.status === "cut" && !isDead(a) && a.status !== "done")
        out.push({ code: "task_in_cut_milestone", ids: [a.id, b.id], critical: false, message: a.id + " belongs to " + b.id + ", which is cut" });
    }
    for (const it of state.items) {
      if (it.kind === "requirement" && it.priority === "must" && it.status === "cut")
        out.push({ code: "must_but_cut", ids: [it.id], critical: false, message: it.id + " is a must-have but it is cut" });
      if (it.kind === "question" && it.status === "answered" && it.blocking)
        out.push({ code: "answered_but_blocking", ids: [it.id], critical: false, message: it.id + " is answered but still marked blocking" });
    }
    return out.sort((p, q) => idCmp(p.ids[0], q.ids[0]) || (p.code < q.code ? -1 : p.code > q.code ? 1 : 0));
  }

  function health(state) {
    const openConflicts = state.items.filter(x => x.kind === "conflict" && x.status === "open");
    const structural = findConflicts(state);
    const blocking = state.items.filter(x => x.kind === "question" && x.status === "open" && x.blocking);
    const risky = state.items.filter(x => x.kind === "assumption" && x.status === "open" && x.risk === "high");
    const conflictCount = openConflicts.length + structural.length;
    const pastDefinition = STAGES.indexOf(state.meta.stage) >= STAGES.indexOf("03_DEFINITION");
    const reasons = [];
    const n = (k, one, many) => k + " " + (k === 1 ? one : many);
    if (openConflicts.length) reasons.push(n(openConflicts.length, "open conflict", "open conflicts") + " (" + openConflicts.map(x => x.id).join(", ") + ")");
    if (structural.length) reasons.push(n(structural.length, "structural conflict", "structural conflicts") + ": " + structural.map(c => c.message).join("; "));
    if (blocking.length) reasons.push(n(blocking.length, "blocking question", "blocking questions") + " (" + blocking.map(x => x.id).join(", ") + ")");
    if (risky.length) reasons.push(n(risky.length, "high-risk untested assumption", "high-risk untested assumptions") + " (" + risky.map(x => x.id).join(", ") + ")");
    let level = "healthy";
    if (conflictCount || blocking.length || risky.length) level = "attention";
    if (conflictCount >= 3 || structural.some(c => c.critical) || (pastDefinition && blocking.length >= 5)) level = "at_risk";
    const symbol = { healthy: "\u25cf", attention: "\u25d0", at_risk: "\u25cb" }[level];
    return { level, symbol, reasons: reasons.length ? reasons : ["no open conflicts, blocking questions or high-risk assumptions"],
      counts: { openConflicts: openConflicts.length, structural: structural.length, blockingQuestions: blocking.length, highRiskAssumptions: risky.length } };
  }

  // soft hints for the stage strip (A5): what's still thin before the current stage is done. never blocks anything.
  function readiness(state) {
    const stage = state.meta.stage;
    const at = STAGES.indexOf(stage);
    const live = kind => state.items.filter(x => x.kind === kind && !isDead(x));
    const n = (k, one, many) => k + " " + (k === 1 ? one : many);
    const hints = [];
    const blocking = live("question").filter(x => x.status === "open" && x.blocking);
    const openConflicts = live("conflict").filter(x => x.status === "open");
    if (stage === "01_INTAKE") {
      if (!state.meta.oneLiner) hints.push("no one-liner yet");
      if (!live("requirement").length && !live("source").length && !live("decision").length) hints.push("nothing captured yet: no requirements, sources or decisions");
    }
    if (stage === "02_INTERROGATION") {
      if (!live("question").length) hints.push("no questions asked yet");
      if (!live("assumption").length) hints.push("no assumptions written down yet");
      const untested = live("assumption").filter(x => x.status === "open" && x.risk === "high" && !x.howToTest);
      if (untested.length) hints.push(n(untested.length, "high-risk assumption has", "high-risk assumptions have") + " no way to test it (" + untested.map(x => x.id).join(", ") + ")");
    }
    if (stage === "03_DEFINITION") {
      if (!live("requirement").some(x => x.priority === "must" && x.status === "in")) hints.push("no must-have requirement in scope");
      if (!live("decision").some(x => x.status === "confirmed")) hints.push("no confirmed decision yet");
      const proposed = live("decision").filter(x => x.status === "proposed");
      if (proposed.length) hints.push(n(proposed.length, "decision is", "decisions are") + " still only proposed (" + proposed.map(x => x.id).join(", ") + ")");
    }
    if (stage === "04_ARCHITECTURE") {
      const comps = live("component");
      if (!comps.length) hints.push("no components yet");
      const noRole = comps.filter(x => !x.role);
      if (noRole.length) hints.push(n(noRole.length, "component has", "components have") + " no role (" + noRole.map(x => x.id).join(", ") + ")");
    }
    if (stage === "05_EXECUTION_BLUEPRINT") {
      const ms = live("milestone"), tasks = live("task");
      if (!ms.length) hints.push("no milestones yet");
      if (!tasks.length) hints.push("no tasks yet");
      const inMs = new Set(state.links.filter(l => l.rel === "part_of").map(l => l.from));
      const loose = tasks.filter(t => !inMs.has(t.id));
      if (ms.length && loose.length) hints.push(n(loose.length, "task belongs", "tasks belong") + " to no milestone (" + loose.map(x => x.id).join(", ") + ")");
    }
    // after intake, blocking questions and open conflicts always count
    if (blocking.length && at >= 1) hints.push(n(blocking.length, "blocking question", "blocking questions") + " open (" + blocking.map(x => x.id).join(", ") + ")");
    if (openConflicts.length) hints.push(n(openConflicts.length, "open conflict", "open conflicts") + " (" + openConflicts.map(x => x.id).join(", ") + ")");
    return { stage, next: STAGES[at + 1] || null, ready: !hints.length, hints };
  }

  /* ================================================================
     10. digest: the compact view of the state every prompt carries
     ================================================================ */
  // most urgent first; stops at the budget and says how much it left out
  function digest(state, opts) {
    const maxChars = Math.round(((opts && opts.maxTokens) || 1400) * 3.3);
    const live = state.items.filter(x => !isDead(x));
    const deps = id => state.links.filter(l => l.from === id && l.rel !== "part_of").map(l => l.rel + " " + l.to);
    const line = it => {
      const extra = [];
      if (it.kind === "decision" && it.status !== "confirmed") extra.push(it.status);
      if (it.kind === "question" && it.blocking) extra.push("blocking");
      if (it.kind === "assumption") extra.push("risk " + it.risk);
      if (it.kind === "requirement") extra.push(it.priority + (it.status !== "in" ? ", " + it.status : ""));
      if (it.kind === "risk") extra.push(it.severity);
      if (it.kind === "conflict") extra.push("between " + (it.between || []).join(", "));
      if (["task", "milestone"].includes(it.kind) && !["todo", "planned"].includes(it.status)) extra.push(it.status);
      const d = deps(it.id);
      return "- " + it.id + ": " + labelOf(it) + (extra.length ? " [" + extra.join("; ") + "]" : "") + (d.length ? " (" + d.join(", ") + ")" : "");
    };
    const h = health(state);
    const head = "project: " + state.meta.name + (state.meta.oneLiner ? " - " + state.meta.oneLiner : "") +
      "\nversion: " + state.version + " · stage: " + state.meta.stage + " · health: " + h.level.replace("_", " ") + "\n";
    const groups = [
      ["open conflicts", live.filter(x => x.kind === "conflict" && x.status === "open")],
      ["blocking questions", live.filter(x => x.kind === "question" && x.status === "open" && x.blocking)],
      ["confirmed decisions", live.filter(x => x.kind === "decision" && x.status === "confirmed")],
      ["other decisions", live.filter(x => x.kind === "decision" && x.status !== "confirmed")],
      ["requirements", live.filter(x => x.kind === "requirement")],
      ["constraints", live.filter(x => x.kind === "constraint")],
      ["open questions", live.filter(x => x.kind === "question" && x.status === "open" && !x.blocking)],
      ["assumptions", live.filter(x => x.kind === "assumption" && x.status === "open")],
      ["risks", live.filter(x => x.kind === "risk" && x.status === "open")],
      ["components", live.filter(x => x.kind === "component")],
      ["milestones", live.filter(x => x.kind === "milestone")],
      ["tasks", live.filter(x => x.kind === "task" && x.status !== "done")],
      ["sources", live.filter(x => x.kind === "source")]
    ];
    const structural = findConflicts(state);
    let out = head + (structural.length ? "structural conflicts:\n" + structural.map(c => "- " + c.message).join("\n") + "\n" : "");
    let left = 0;
    for (const [title, list] of groups) {
      if (!list.length) continue;
      const block = title + ":\n";
      if (left || out.length + block.length > maxChars) { left += list.length; continue; }
      out += block;
      for (let k = 0; k < list.length; k++) {
        const l = line(list[k]) + "\n";
        if (out.length + l.length > maxChars) { left += list.length - k; break; }
        out += l;
      }
    }
    if (left) out += "(+" + left + " more items not shown; ask for them by id)\n";
    return out.trimEnd();
  }

  /* ================================================================
     11. deterministic markdown export (A7): same state -> same bytes
     ================================================================ */
  const GENERATED = "> Generated by NULL from project_state.json. Edit in NULL; changes here are overwritten.";
  function frontMatter(state, doc) {
    return "---\nproject: " + JSON.stringify(state.meta.name) + "\nproject_id: " + JSON.stringify(state.id) + "\ndocument: " + doc +
      "\nversion: " + state.version + "\nstage: " + state.meta.stage + "\n---\n\n" + GENERATED + "\n";
  }
  const mdLine = s => String(s).replace(/\s*\n\s*/g, " ").trim();
  const bullets = (list, fmt) => list.length ? list.map(x => "- " + fmt(x)).join("\n") : "_None._";
  // dependency order (depends_on), ties broken by id: a deterministic topological sort
  function topoOrder(items, state) {
    const ids = new Set(items.map(x => x.id));
    const deps = {};
    for (const it of items) deps[it.id] = state.links.filter(l => l.rel === "depends_on" && l.from === it.id && ids.has(l.to)).map(l => l.to);
    const done = new Set(), out = [];
    while (out.length < items.length) {
      const ready = items.filter(x => !done.has(x.id) && deps[x.id].every(d => done.has(d))).sort((a, b) => idCmp(a.id, b.id));
      if (!ready.length) { for (const x of items.filter(x => !done.has(x.id)).sort((a, b) => idCmp(a.id, b.id))) { done.add(x.id); out.push(x); } break; }
      done.add(ready[0].id); out.push(ready[0]);
    }
    return out;
  }
  function exportMarkdown(state) {
    const items = [...state.items].sort((a, b) => idCmp(a.id, b.id));
    const of = (kind, pred) => items.filter(x => x.kind === kind && (!pred || pred(x)));
    const deps = id => state.links.filter(l => l.from === id && l.rel === "depends_on").map(l => l.to).sort(idCmp);
    const depText = id => { const d = deps(id); return d.length ? " (depends on " + d.join(", ") + ")" : ""; };
    const h = health(state);

    // PROJECT_BLUEPRINT.md
    const reqs = of("requirement");
    const req = r => r.id + " [" + r.priority + "] " + mdLine(r.text) + depText(r.id);
    const blueprint = [
      frontMatter(state, "PROJECT_BLUEPRINT"),
      "# " + mdLine(state.meta.name), "",
      state.meta.oneLiner ? mdLine(state.meta.oneLiner) + "\n" : "",
      "- Stage: " + state.meta.stage,
      "- Version: " + state.version,
      "- Health: " + h.level.replace("_", " ") + " \u2014 " + h.reasons.join("; "), "",
      "## Scope", "",
      "### In scope", "", bullets(reqs.filter(r => r.status === "in" && r.priority !== "wont"), req), "",
      "### Later", "", bullets(reqs.filter(r => r.status === "later"), req), "",
      "### Out of scope", "", bullets(reqs.filter(r => r.status === "cut" || (r.priority === "wont" && r.status === "in")), r => req(r) + (r.statusNote ? " \u2014 " + mdLine(r.statusNote) : "")), "",
      "## Constraints", "", bullets(of("constraint", x => x.status === "active"), x => x.id + " " + mdLine(x.text)), "",
      "## Architecture", "", bullets(of("component", x => x.status === "active"), c => c.id + " **" + mdLine(c.name) + "**" + (c.role ? " \u2014 " + mdLine(c.role) : "") + depText(c.id)), "",
      "## Confirmed decisions", "", bullets(of("decision", x => x.status === "confirmed"), d => d.id + " " + mdLine(d.text)), "",
      "See DECISION_LOG.md for rationale and history.", "",
      "## Open questions", "", bullets(of("question", x => x.status === "open").sort((a, b) => (b.blocking ? 1 : 0) - (a.blocking ? 1 : 0) || idCmp(a.id, b.id)), q => q.id + (q.blocking ? " **(blocking)**" : "") + " " + mdLine(q.text)), "",
      "## Assumptions", "", bullets(of("assumption", x => x.status === "open"), a => a.id + " [risk: " + a.risk + "] " + mdLine(a.text) + (a.howToTest ? " \u2014 test: " + mdLine(a.howToTest) : "")), "",
      "## Risks", "", bullets(of("risk", x => x.status === "open"), r => r.id + " [" + r.severity + "] " + mdLine(r.text) + (r.mitigation ? " \u2014 mitigation: " + mdLine(r.mitigation) : "")), "",
      "## Open conflicts", "",
      bullets(of("conflict", x => x.status === "open").map(x => x.id + " " + mdLine(x.text) + " (between " + x.between.join(", ") + ")").concat(findConflicts(state).map(c => "Structural: " + c.message)), x => x), ""
    ].join("\n");

    // TASKS.md
    const milestones = topoOrder(of("milestone", x => x.status !== "cut" && x.status !== "split"), state);
    const tasks = of("task", x => x.status !== "cut" && x.status !== "split");
    const parent = t => { const l = state.links.find(l => l.rel === "part_of" && l.from === t.id && kindOfId(l.to) === "milestone"); return l ? l.to : null; };
    const box = t => (t.status === "done" ? "[x]" : "[ ]") + " " + t.id + " " + mdLine(t.text) + (t.status === "doing" ? " _(in progress)_" : "") + depText(t.id);
    const taskLines = list => list.length ? topoOrder(list, state).map(t => "- " + box(t)).join("\n") : "_No tasks._";
    // a hand-off header, so the file can go straight to a coding agent (Claude Code, Codex)
    const blockingQs = of("question", x => x.status === "open" && x.blocking);
    const tparts = [frontMatter(state, "TASKS"), "# Tasks \u2014 " + mdLine(state.meta.name), "",
      "## Hand-off", "",
      "This is the execution plan for a coding agent. Work through the milestones in the order below; inside a milestone, follow the task order (dependencies come first).", "",
      "- Project: " + mdLine(state.meta.oneLiner || state.meta.name),
      "- Stage: " + state.meta.stage + " \u00b7 version " + state.version,
      "- Scope and architecture: PROJECT_BLUEPRINT.md. Reasons behind each choice: DECISION_LOG.md.",
      "- Confirmed decisions are fixed. If a task would contradict one, stop and ask instead of changing it.",
      "- Do not guess answers to open questions. If one blocks a task, stop and ask.",
      "- Mark progress in NULL, not in this file: it is regenerated from project_state.json.", "",
      "### Constraints", "", bullets(of("constraint", x => x.status === "active"), x => x.id + " " + mdLine(x.text)), "",
      "### Blocking questions", "", bullets(blockingQs, q => q.id + " " + mdLine(q.text)), "",
      "## Plan", ""];
    for (const m of milestones) {
      tparts.push("### " + m.id + " " + mdLine(m.name) + (m.status === "done" ? " (done)" : ""), "");
      if (m.goal) tparts.push(mdLine(m.goal), "");
      const d = deps(m.id);
      if (d.length) tparts.push("Depends on: " + d.join(", "), "");
      tparts.push(taskLines(tasks.filter(t => parent(t) === m.id)), "");
    }
    const loose = tasks.filter(t => !parent(t) || !milestones.some(m => m.id === parent(t)));
    if (loose.length || !milestones.length) tparts.push("### Unassigned", "", taskLines(loose), "");
    const tasksMd = tparts.join("\n");

    // DECISION_LOG.md
    const supersededBy = id => state.links.filter(l => l.rel === "supersedes" && l.to === id).map(l => l.from).sort(idCmp);
    const supersedes = id => state.links.filter(l => l.rel === "supersedes" && l.from === id).map(l => l.to).sort(idCmp);
    const dparts = [frontMatter(state, "DECISION_LOG"), "# Decision log \u2014 " + mdLine(state.meta.name), ""];
    const decisions = of("decision");
    if (!decisions.length) dparts.push("_No decisions yet._", "");
    for (const d of decisions) {
      dparts.push("## " + d.id + " \u2014 " + mdLine(d.text), "");
      dparts.push("- Status: " + d.status);
      if (d.confirmedIn) dparts.push("- Confirmed in: v" + d.confirmedIn);
      if (d.rationale) dparts.push("- Rationale: " + mdLine(d.rationale));
      if (supersedes(d.id).length) dparts.push("- Supersedes: " + supersedes(d.id).join(", "));
      if (supersededBy(d.id).length) dparts.push("- Superseded by: " + supersededBy(d.id).join(", "));
      if (d.statusNote && d.status !== "confirmed") dparts.push("- Note: " + mdLine(d.statusNote));
      dparts.push("- Recorded in: v" + d.createdIn + (d.origin && d.origin.threadId ? " · thread " + d.origin.threadId + (d.origin.messageId ? " · message " + d.origin.messageId : "") : " · manual"));
      dparts.push("");
    }
    const tidy = s => s.replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "") + "\n";
    return { "PROJECT_BLUEPRINT.md": tidy(blueprint), "TASKS.md": tidy(tasksMd), "DECISION_LOG.md": tidy(dparts.join("\n")) };
  }

  // project_state.json bytes: stable key order, so the same state is always the same file
  const serializeState = state => JSON.stringify(JSON.parse(stable(state)), null, 2) + "\n";

  return {
    SCHEMA, MAX_VERSIONS, MAX_OPS, STAGES, MODES, KINDS, RELS, OPS, HUMAN_ONLY, MODE_RULES, GENERATED,
    createProject, validateState, parseBatch, validateBatch, approveBatch, applyHuman,
    restoreVersion, undo, diffStates, diffSummary, findConflicts, health, readiness, digest, exportMarkdown, serializeState,
    idCmp, kindOfId
  };
});
