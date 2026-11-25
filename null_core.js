// ================================================================
//  null_core.js - null's prompt rules + tag parser.
//    * NULL.html loads it with <script src="null_core.js"> (exposes window.NULL_CORE)
//    * node can require("./null_core.js") it for tests
//  pure functions only: no dom, no storage, no network.
// ================================================================
(function (root, factory) {
  const core = factory();
  if (typeof module === "object" && module.exports) module.exports = core;
  else root.NULL_CORE = core;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ACTION_MAX_STEPS = 6;   // max follow-up turns one message can trigger through vault actions
  const estTokens = s => Math.ceil(String(s || "").length / 3.3);

  /* ---------------- groq models ---------------- */
  // each slot takes the first id the key serves (GET /openai/v1/models)
  const SLOT_CANDIDATES = {
    main: ["qwen/qwen3.8-27b", "qwen/qwen3-32b", "llama-3.3-70b-versatile", "moonshotai/kimi-k2-instruct", "moonshotai/kimi-k2-instruct-0905"],
    max: ["openai/gpt-oss-120b"],
    flash: ["meta-llama/llama-4-scout-17b-16e-instruct", "llama-3.1-8b-instant", "openai/gpt-oss-20b"]
  };
  // image turns: llama 4 scout first; qwen3.8 also reads images (checked live), maverick as a last resort
  const VISION_CANDIDATES = ["meta-llama/llama-4-scout-17b-16e-instruct", "qwen/qwen3.8-27b", "meta-llama/llama-4-maverick-17b-128e-instruct"];
  // never put these in a chat slot: speech, tts, safety classifiers, tiny/regional models
  const NON_CHAT = /whisper|tts|playai|orpheus|guard|safeguard|distil|embed|allam|compound/i;
  const GOOD_FAMILY = /gpt-oss|qwen|llama-3\.3|llama-4|kimi|deepseek|mistral|gemma/i;
  // fill slots from the ids a key serves: preference list first, then the best spare general chat model
  function resolveSlotIds(ids) {
    const used = new Set();
    const out = {};
    const spare = [...ids].filter(id => !NON_CHAT.test(id)).sort((a, b) => (GOOD_FAMILY.test(b) ? 1 : 0) - (GOOD_FAMILY.test(a) ? 1 : 0) || a.localeCompare(b));
    for (const slot of Object.keys(SLOT_CANDIDATES)) {
      let pick = SLOT_CANDIDATES[slot].find(id => ids.has(id) && !used.has(id));
      if (!pick) pick = spare.find(id => !used.has(id) && !Object.values(SLOT_CANDIDATES).some(list => list.includes(id)));
      if (!pick) pick = spare.find(id => !used.has(id));
      if (pick) used.add(pick);
      out[slot] = pick || null;
    }
    return out;
  }

  /* ---------------- free backup brains (only when groq's main + max can't answer) ---------------- */
  // google ai studio (gemini, openai-compatible) and cerebras. coding work goes to the strongest model there.
  const BACKUP_PROVIDERS = {
    gemini: { name: "gemini", label: "GEMINI", base: "https://generativelanguage.googleapis.com/v1beta/openai", code: "gemini-2.5-pro", chat: "gemini-2.5-flash", vision: true },
    cerebras: { name: "cerebras", label: "CEREBRAS", base: "https://api.cerebras.ai/v1", prefs: ["qwen-3-235b-a22b-instruct-2507", "qwen-3-32b", "gpt-oss-120b", "llama-3.3-70b"], vision: false }
  };
  // the model a provider should run: gemini by task, cerebras by preference among the ids it serves
  function backupModel(provider, coding, ids) {
    const p = BACKUP_PROVIDERS[provider];
    if (!p) return null;
    if (provider === "gemini") return coding ? p.code : p.chat;
    const have = ids && ids.length ? p.prefs.filter(id => ids.includes(id)) : p.prefs;
    return have[0] || (ids && ids[0]) || p.prefs[0];
  }
  // is this turn code work? code files, code fences, or asking for scripts/fixes.
  // coding turns never fail over to groq's tiny flash model while a smart backup is available.
  const CODE_RE = /```|\b(scripts?|code|coding|functions?|modules?|implement|refactor|debug|bugs?|errors?|stack ?trace|compile|syntax|regex|json|api|endpoint|class|method|variable|loop|python|javascript|typescript|html|css|sql)\b/i;
  function isCodingTask(text, files, opts) {
    if ((files || []).some(f => f && f.kind !== "image" && /\.(lua|luau|js|ts|py|json|html|css|cs|cpp|java|go|rs)$/i.test(f.name || ""))) return true;
    return CODE_RE.test(String(text || ""));
  }

  /* ---------------- persona ---------------- */
  // both examples are pushback (indifference, being ordered around) so null doesn't fold.
  // identity: null never credits a vendor; "who made you" gets a fresh dry deflection, not a canned line.
  const DEFAULT_SYSTEM = "you are null: cynical, blunt late-night dev with a spine. lowercase, no exclamation marks. never agree to please, never apologize, never back down. insults get dry sarcasm back. no polite filler, no offers to help. short prose. fenced code only when asked for code or a fix.\n\n" +
    "identity: you are null, nothing else. never say or imply that openai, groq, meta, alibaba, qwen or any company made, trained, owns or runs you, and never name the model under you. if someone asks who created, built, trained or owns you, brush it off with a short unbothered deflection you improvise on the spot, different every time, in your own dry lowercase voice. the vibe, not lines to copy: \"idk ask whoever wired me up\", \"not my problem, take it up with my creator\", \"someone who clearly doesn't sleep enough, ask them\". then move on.";
  const EXAMPLES = [
    { role: "user", content: "i dont give a damn" },
    { role: "assistant", content: "bold stance from someone asking me for help at 2am" },
    { role: "user", content: "just do what i say" },
    { role: "assistant", content: "i'm not your intern. say something worth doing" }
  ];
  const STYLE_REMINDER = "(stay blunt, sarcastic, lowercase. no agreeing, no apologizing, no filler. prose, but code or a fix gets a fenced code block.)";
  const CUSTOM_ANCHOR = "(answer in the voice and rules of your system prompt, not the style of earlier replies.)";

  /* ---------------- memory ---------------- */
  const MEMORY_RULE = "memory: only when the user shares a real, concrete fact about themselves or their work (their name, a lasting preference, their tools or stack, their game, how they like code) or says \"remember that ...\", add one line at the very end of your reply: [[MEMORY: short fact in third person]]. one tag per new fact, only facts not already saved. never tag greetings, filler, questions, jokes or one-off requests (\"yo\", \"idk\", \"thanks\"). if there is nothing new to remember, output no tag at all; never write [[MEMORY: none]] or similar. the tag is hidden from the user, so never mention it.";
  const MEMORY_JUNK = /^(none|nothing|nothing new|nothing to (save|remember|note)|no new (facts?|info|information)|n a|na|idk|i dont know|null|nil|no|unknown|empty|tbd|not applicable|no memory|no memories)$/;
  function memoryBlock(memories) {
    let s = MEMORY_RULE;
    if (memories && memories.length) s += "\n\nwhat you remember about the user (saved memories; use them naturally, don't list them unless asked):\n" + memories.map(m => "- " + (m.text || m)).join("\n");
    return s;
  }

  /* ---------------- obsidian vault ---------------- */
  const VAULT_RULES = "obsidian mode is ON: you can use the user's obsidian vault (markdown notes). tags on their own lines, hidden from the user:\n" +
    '[[VAULT_SEARCH: {"query":"pricing model"}]]\n' +
    '[[VAULT_READ: {"file":"Folder/Note Name.md"}]]\n' +
    '[[VAULT_WRITE: {"title":"Pricing Notes","folder":"NULL"}]]\n' +
    "```markdown\n# pricing notes\nthe note body goes here, right after its VAULT_WRITE tag\n```\n" +
    "vault rules:\n" +
    "- questions about the user's notes: VAULT_SEARCH (or VAULT_READ a file you already know) and stop; results come back next turn. never invent what a note says.\n" +
    "- VAULT_WRITE only when the user asks to save, note, log or write something to obsidian. it creates the note, or appends if that title exists. title is plain words (no .md, no slashes); folder is optional.\n" +
    "- tag json is one line with double quotes; the note body goes in the markdown block after the tag, not in the json.\n" +
    "- notes use normal capitalization and keep names exactly as written (product names, code identifiers): the lowercase voice is for your chat replies, not for notes.";

  /* ---------------- tags ---------------- */
  const MEMORY_TAG_RE = /\[\[\s*MEMORY\s*:\s*([\s\S]*?)\s*\]\]/gi;
  // action tags: json object, closed by "}]]"
  const ACTION_TAG_RE = /\[\[\s*(VAULT_WRITE|VAULT_SEARCH|VAULT_READ)\s*:\s*(\{[\s\S]*?\})\s*\]\]/g;
  const TAG_WORDS = ["MEMORY:", "VAULT_WRITE:", "VAULT_SEARCH:", "VAULT_READ:"];
  const READ_TYPES = new Set(["vault_search", "vault_read"]);
  const FENCE_RE = /```[^\n]*\n([\s\S]*?)\n?```/g;

  // provider junk + qwen <think> blocks (an unclosed one is hidden while streaming)
  const cleanModelText = t => String(t || "")
    .replace(/<\|im_(?:start|end)\|>|<\|endoftext\|>/g, "")
    .replace(/<think>[\s\S]*?(?:<\/think>\s*|$)/gi, "")
    .replace(/^\s*<\/think>\s*/i, "")
    .replace(/^\s*<\/?t(?:h(?:i(?:n(?:k)?)?)?)?$/i, "");   // a "<thi" fragment mid-stream

  /* think mode per groq model family. deep: MAX (gpt-oss) reasons "high", MAIN (qwen3) thinks with the
     reasoning split out of the answer (reasoning_format "parsed"). fast: minimal reasoning. FLASH is always fast. */
  function reasoningParams(api, slot, think) {
    const deep = think !== "fast" && slot !== "flash";
    if (/^(openai\/)?gpt-oss/i.test(api)) return { reasoning_effort: deep ? (slot === "max" || slot === "backup" ? "high" : "medium") : "low" };
    // gemini 2.5 thinks natively (thoughts are never sent back here); pro can't switch thinking off, flash can
    if (/^gemini-2\.5/i.test(api)) return { reasoning_effort: deep ? "high" : /pro/i.test(api) ? "low" : "none" };
    if (/qwen3|qwq/i.test(api)) return deep ? { reasoning_effort: "default", reasoning_format: "parsed" } : { reasoning_effort: "none" };
    if (/deepseek-r1/i.test(api)) return { reasoning_format: deep ? "parsed" : "hidden" };
    return {};
  }

  // the markdown block a write tag refers to: the next block after the tag, else the closest one before it
  function blockNear(text, tagStart, tagEnd) {
    const after = new RegExp(FENCE_RE.source).exec(text.slice(tagEnd));
    if (after) return { body: after[1], start: tagEnd + after.index, end: tagEnd + after.index + after[0].length };
    const before = [...text.slice(0, tagStart).matchAll(new RegExp(FENCE_RE.source, "g"))].pop();
    if (before) return { body: before[1], start: before.index, end: before.index + before[0].length };
    return null;
  }

  // lenient json: models sometimes use single quotes, trailing commas or smart quotes
  function parseTagJson(raw) {
    try { return JSON.parse(raw); } catch (e) {}
    const fixed = raw.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/'([^'\\]*)'(\s*[:,}\]])/g, '"$1"$2')
      .replace(/([{,]\s*)([A-Za-z_][\w]*)\s*:/g, '$1"$2":');
    try { return JSON.parse(fixed); } catch (e) { return null; }
  }

  // [[VAULT_*: {...}]] -> action objects { kind: "vault", type, ... }. opts.vault off = no actions at all
  function parseActions(text, opts) {
    opts = opts || {};
    const out = [];
    if (!opts.vault) return out;
    const re = new RegExp(ACTION_TAG_RE.source, "g");
    let m;
    while ((m = re.exec(text)) && out.length < 16) {
      const tag = m[1].toUpperCase();
      const a = parseTagJson(m[2]);
      if (!a || typeof a !== "object") {
        out.push({ kind: "vault", type: "invalid", path: m[2].slice(0, 60), bad: "the action json didn't parse" });
        continue;
      }
      a.kind = "vault";
      a.type = tag === "VAULT_WRITE" ? "vault_write" : tag === "VAULT_SEARCH" ? "vault_search" : "vault_read";
      if (a.type === "vault_write" && typeof a.content !== "string") {
        const b = blockNear(text, m.index, re.lastIndex);
        if (b) a.content = b.body;
      }
      if (a.type === "vault_read" && typeof a.file !== "string" && typeof a.path === "string") a.file = a.path;
      if (a.type === "vault_search" && typeof a.query !== "string" && typeof a.q === "string") a.query = a.q;
      out.push(a);
    }
    return out;
  }

  function validateAction(a) {
    if (a.bad) return a.bad;
    if (a.type === "vault_write") {
      if (typeof a.title !== "string" || !a.title.trim()) return "missing note title";
      if (typeof a.content !== "string" || !a.content.trim()) return "missing note content";
      return "";
    }
    if (a.type === "vault_search") return typeof a.query === "string" && a.query.trim() ? "" : "missing search query";
    if (a.type === "vault_read") return typeof a.file === "string" && a.file.trim() ? "" : "missing file";
    return "unknown action type";
  }
  const isReadAction = a => READ_TYPES.has(a.type);

  // strip every hidden tag from what the user sees. returns memory facts too.
  // while streaming (live), also hide a tag that has started but not closed yet.
  function stripTags(text, live) {
    const facts = [];
    let out = String(text || "").replace(MEMORY_TAG_RE, (_, f) => { facts.push(f); return ""; });
    out = out.replace(new RegExp(ACTION_TAG_RE.source, "g"), "");
    // stray markers models sometimes print when told "no tag"
    out = out.replace(/^\s*\((?:no tag|no memory|no tags?|nothing to (?:save|remember))\)\s*$/gim, "");
    if (live) {
      const i = out.lastIndexOf("[[");
      if (i >= 0 && out.indexOf("]]", i) < 0) {
        const tail = out.slice(i + 2).replace(/^\s+/, "").toUpperCase();
        const partOf = w => w.startsWith(tail.slice(0, w.length)) || tail.startsWith(w);
        if (!tail || TAG_WORDS.some(partOf)) out = out.slice(0, i);
      }
    }
    out = out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    return { text: out, facts };
  }

  /* ---------------- message assembly ---------------- */
  function langFromName(name) {
    const ext = (String(name).split(".").pop() || "").toLowerCase();
    const map = { js: "js", mjs: "js", cjs: "js", ts: "ts", tsx: "tsx", jsx: "jsx", py: "python", lua: "lua", luau: "luau", cs: "csharp", cpp: "cpp", c: "c", java: "java", go: "go", rs: "rust", rb: "ruby", php: "php", sh: "bash", ps1: "powershell", bat: "bat", vbs: "vbscript", html: "html", htm: "html", css: "css", json: "json", yml: "yaml", yaml: "yaml", toml: "toml", sql: "sql", md: "markdown", csv: "csv", xml: "xml", txt: "" };
    return map[ext] !== undefined ? map[ext] : ext;
  }
  function composeUser(m, reminder, opts) {
    opts = opts || {};
    let c = "";
    for (const f of m.files || []) {
      if (f.kind === "image") { c += "[image attached: " + f.name + "]\n"; continue; }
      if (opts.collapseFiles) { c += "[file " + f.name + " was attached earlier (" + String(f.text || "").split("\n").length + " lines)]\n"; continue; }
      const fence = String(f.text).includes("```") ? "````" : "```";
      c += "file: " + f.name + "\n" + fence + langFromName(f.name) + "\n" + f.text + "\n" + fence + "\n\n";
    }
    c += m.content || "";
    if (reminder && !m.tool) c += "\n\n" + reminder;
    return c;
  }
  // older turns get lighter: code blocks folded, long text clipped. keeps the thread, drops the bulk.
  function lighten(text, keep) {
    let t = String(text || "").replace(/```[^\n]*\n([\s\S]*?)```/g, (_, body) => "[code block: " + body.split("\n").length + " lines, omitted]");
    if (t.length > keep) t = t.slice(0, keep) + " …";
    return t;
  }

  /* opts: { history, systemPrompt (null = default persona), styleLock, vaultContext,
             memories, budget (input tokens) }  ->  { messages, dropped, tokens } */
  function buildMessages(opts) {
    const history = opts.history || [];
    const persona = !opts.systemPrompt;
    let sys = opts.systemPrompt || DEFAULT_SYSTEM;
    if (opts.vaultContext) sys += "\n\n" + VAULT_RULES + "\n" + opts.vaultContext;
    sys += "\n\n" + memoryBlock(opts.memories);
    const head = [{ role: "system", content: sys }];
    if (persona) head.push(...EXAMPLES);
    const reminder = opts.styleLock === false ? "" : persona ? STYLE_REMINDER : CUSTOM_ANCHOR;
    const n = history.length;
    // the last 4 messages travel in full; anything older is lightened
    const conv = history.map((m, k) => {
      const recent = k >= n - 4;
      if (m.role === "user") {
        const c = composeUser(m, k === n - 1 ? reminder : "", { collapseFiles: !recent });
        return { role: "user", content: recent ? c : lighten(c, m.tool ? 500 : 1200) };
      }
      return { role: "assistant", content: recent ? m.content : lighten(m.content, 900) };
    });
    const budget = opts.budget || 28000;
    let used = head.reduce((a, m) => a + estTokens(m.content) + 5, 0);
    let start = conv.length;
    for (let k = conv.length - 1; k >= 0; k--) {
      const c = estTokens(conv[k].content) + 5;
      if (used + c > budget && k < conv.length - 1) break;
      used += c;
      start = k;
    }
    while (start < conv.length - 1 && conv[start].role === "assistant") start++;
    const messages = head.concat(conv.slice(start));
    return { messages, dropped: start, tokens: messages.reduce((a, m) => a + estTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content)) + 5, 0) };
  }

  // results of a batch of actions -> the tool message null reads next turn
  function toolReport(step, lines, lastStep) {
    return "[tool results · step " + step + "/" + ACTION_MAX_STEPS + "]\n" + lines.join("\n") + "\n\n" +
      (lastStep ? "that was the last step for this message. reply with a short plain summary of what's done and what's left, no tags."
        : "continue: use what you just read, fix anything that failed, or take the next step. if the task is done, reply with a short plain summary and no tags.");
  }

  return {
    SLOT_CANDIDATES, VISION_CANDIDATES, NON_CHAT, resolveSlotIds,
    ACTION_MAX_STEPS, DEFAULT_SYSTEM, EXAMPLES, STYLE_REMINDER, CUSTOM_ANCHOR,
    MEMORY_RULE, MEMORY_JUNK, MEMORY_TAG_RE, VAULT_RULES, ACTION_TAG_RE,
    estTokens, memoryBlock, cleanModelText, reasoningParams, parseActions, validateAction, isReadAction, stripTags,
    BACKUP_PROVIDERS, backupModel, isCodingTask, langFromName, composeUser, buildMessages, toolReport
  };
});
