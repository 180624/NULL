// ================================================================
//  null_core.js - null's brain rules + tag parser, shared by:
//    * NULL.html      (loaded with <script src="null_core.js">, exposes window.NULL_CORE)
//    * train_eval.js  (require("./null_core.js"))
//  so the benchmark always tests exactly what the app runs.
//  pure functions only: no dom, no storage, no network.
// ================================================================
(function (root, factory) {
  const core = factory();
  if (typeof module === "object" && module.exports) module.exports = core;
  else root.NULL_CORE = core;
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const AGENT_MAX_STEPS = 6;
  const estTokens = s => Math.ceil(String(s || "").length / 3.3);

  /* ---------------- groq models (shared so the app and the benchmark pick the same ones) ---------------- */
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
  // is this turn code work? studio agent on, luau mode, code files, code fences, or asking for scripts/fixes.
  // coding turns never fail over to groq's tiny flash model while a smart backup is available.
  const CODE_RE = /```|\b(scripts?|code|coding|functions?|luau|lua|modules?|remote ?events?|datastores?|implement|refactor|debug|bugs?|errors?|stack ?trace|compile|syntax|regex|json|api|endpoint|class|method|variable|loop|python|javascript|typescript|html|css|sql)\b/i;
  function isCodingTask(text, files, opts) {
    opts = opts || {};
    if (opts.agent || opts.luau) return true;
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

  /* ---------------- roblox ---------------- */
  // strong: one hit is enough. weak: everyday game words, need two hits, or one hit in a chat that is already roblox.
  const ROBLOX_RE = /\b(roblox|luau|lua|robux|obby|tycoon|baseplate|gamepass(es)?|dev ?products?|local ?script|module ?script|server ?script|remote ?(event|function)s?|bindable(event|function)|humanoid(rootpart)?|workspace|getservice|userinputservice|contextactionservice|tweenservice|runservice|replicatedstorage|replicatedfirst|serverscriptservice|serverstorage|startergui|starterpack|starterplayer(scripts)?|startercharacterscripts|playergui|spawnlocation|datastore(service)?|instance\.new|cframe|vector3|udim2|localplayer|game\.players|characteradded|characterremoving|leaderstats|proximityprompt|clickdetector|gameprocessed)\b/i;
  const ROBLOX_WEAK_RE = /\b(characters?|players?|npcs?|parts?|respawn\w*|spawn(ing|s)?|hitbox(es)?|teleport\w*|leaderboards?|keybinds?|press(es|ing)? [a-z]\b|[a-z] key\b|tools?|backpack|guis?|screengui|frames?|invisib\w*|transparen\w*|tween\w*|doors?|checkpoints?|anchor(ed)?|collide|touched|kill ?brick|scripts?)\b/gi;
  function detectRoblox(text, files, session) {
    const all = (text || "") + "\n" + (files || []).map(f => f.name + "\n" + (f.text || "").slice(0, 20000)).join("\n");
    if (ROBLOX_RE.test(all) || (files || []).some(f => /\.luau?$/i.test(f.name))) return true;
    const weak = new Set((all.match(ROBLOX_WEAK_RE) || []).map(w => w.toLowerCase().replace(/s$/, "")));
    if (weak.size >= 2) return true;
    const inRobloxChat = !!(session && session.messages.slice(-6).some(m => m.roblox || m.mode === "luau"));
    return weak.size >= 1 && inRobloxChat;
  }
  const ROBLOX_RULES = "roblox luau rules (follow exactly):\n" +
    "- methods use colon syntax: part:IsA(\"BasePart\"), inst:FindFirstChild(\"Name\"), game:GetService(\"Players\").\n" +
    "- always say whether the code is a LocalScript (client) or a Script (server), and where it goes.\n" +
    "- hiding or changing a character: loop character:GetDescendants(), handle both BasePart and Decal, always skip HumanoidRootPart.\n" +
    "- respawns: connect player.CharacterAdded (and handle the current character); never disconnect it on CharacterRemoving.\n" +
    "- UserInputService.InputBegan: return early when gameProcessed is true.\n" +
    "- anything other players must see goes through a RemoteEvent: client fires it, server validates and applies it.\n" +
    "- never trust numbers from the client: prices, rewards, damage and cooldowns live in a table on the server. the client only says what it wants (an item name), the server looks up the real price and checks it.\n" +
    "- client-only apis (UserInputService, ContextActionService, LocalPlayer, mouse, camera) only work in LocalScripts. clicking a part from a server Script = ClickDetector + MouseClick.\n" +
    "- \"tagged\" means CollectionService: GetTagged(tag) for existing parts + GetInstanceAddedSignal(tag) for new ones. not attributes.\n" +
    "- connect events, call methods: humanoid.Died is an event; to kill, set humanoid.Health = 0.\n" +
    "- continuous spin: rotate every frame with RunService.Heartbeat (part.CFrame *= CFrame.Angles(0, speed * dt, 0)) or a HingeConstraint motor. a tween to +360 degrees ends where it started.\n" +
    "- datastores: pcall every GetAsync/SetAsync/UpdateAsync, load on PlayerAdded, save on PlayerRemoving AND in game:BindToClose (save every player still in the server), UpdateAsync for values two servers can touch (counters: UpdateAsync(key, function(old) return (old or 0) + 1 end), never GetAsync then SetAsync).\n" +
    "- moving parts: TweenService:Create(part, TweenInfo.new(...), { Position = ... }):Play(). TweenPosition/TweenSize only exist on gui objects, never on parts. looping/bobbing: one tween with TweenInfo.new(t, Enum.EasingStyle.Sine, Enum.EasingDirection.InOut, -1, true) (repeats forever, reverses) - no recursion, no while loops.\n" +
    "- debounces/cooldowns: a local table or boolean you set up before the first check (local busy = {}; if busy[player] then return end; busy[player] = true; task.delay(1, function() busy[player] = nil end)). never gate on an attribute that starts out nil.\n" +
    "- only reference instances that exist in the explorer or that you create in the same reply. never WaitForChild something nothing will ever create (it hangs forever).\n" +
    "- leaderstats live on the Player (player:FindFirstChild(\"leaderstats\")), never on the character.\n" +
    "- use exact roblox property and instance names with their real casing (Anchored, BrickColor, BuyItem), even when you write prose in lowercase.\n" +
    "- raycasts: local params = RaycastParams.new(); params.FilterDescendantsInstances = { character }; params.FilterType = Enum.RaycastFilterType.Exclude; workspace:Raycast(origin, dir.Unit * range, params). hitboxes: workspace:GetPartBoundsInBox(cframe, size, overlapParams) (a CFrame, not a Vector3; OverlapParams.new() with the same exclude filter), and hit each humanoid once per swing.\n" +
    "- `not` binds before comparisons: write `if dir.Magnitude == 0 then`, never `if not x > 0`.\n" +
    "- mobile ability buttons: ContextActionService:BindAction(\"Dash\", function(_, state) if state ~= Enum.UserInputState.Begin then return Enum.ContextActionResult.Pass end ... end, true, Enum.KeyCode.Q) (true = touch button; then SetTitle/SetPosition).\n" +
    "- gui: UDim2.fromScale(x, y) and UDim2.fromOffset(x, y) take 2 numbers, UDim2.new takes 4. centered = AnchorPoint Vector2.new(0.5, 0.5) + Position UDim2.fromScale(0.5, 0.5).\n" +
    "- the client reads its own Players.LocalPlayer.Backpack directly (ChildAdded/ChildRemoved, re-hook on CharacterAdded because the Backpack is replaced on respawn). no remote needed.\n" +
    "- no TODOs or stubs: if a next step is unknown (like loading the winning map), finish what you can and expose the result (an attribute or a BindableEvent), then say how to hook it.\n" +
    "- task.wait/task.spawn/task.delay, typed luau, no deprecated apis.";

  /* ---------------- verified studio blueprints ----------------
     proven patterns, picked per request (max 2) so the agent prompt stays inside groq's per-minute budget */
  const BLUEPRINTS = {
    remote: {
      re: /\b(remotes?|remote ?events?|shop|buy|purchase|sell|price|upgrade|reward|claim|damage|attack|hit|exploit|validate|server|currency|cash|gems?)\b/i,
      text: "blueprint: exploit-safe remote (client asks, server decides)\n```lua\n-- Script, ServerScriptService. client only does: Remote:FireServer(\"Sword\")\n" +
        "local PRICES = { Sword = 50, Shield = 80 } -- server-owned, never sent by the client\nlocal lastUse = {}\n" +
        "Remote.OnServerEvent:Connect(function(player, item)\n\tif typeof(item) ~= \"string\" or not PRICES[item] then return end\n" +
        "\tlocal now = os.clock()\n\tif lastUse[player] and now - lastUse[player] < 0.5 then return end\n\tlastUse[player] = now\n" +
        "\tlocal stats = player:FindFirstChild(\"leaderstats\")\n\tlocal coins = stats and stats:FindFirstChild(\"Coins\")\n" +
        "\tif not coins or coins.Value < PRICES[item] then return end\n\tcoins.Value -= PRICES[item]\n\t-- grant the item here, on the server\nend)\n" +
        "Players.PlayerRemoving:Connect(function(player) lastUse[player] = nil end)\n```"
    },
    data: {
      re: /\b(save|saves|saving|data ?stores?|datastores?|persist\w*|load(ing)?|progress|rebirths?|levels?|xp|leaderstats)\b/i,
      text: "blueprint: datastore that survives crashes and shutdowns\n```lua\nlocal store = DataStoreService:GetDataStore(\"PlayerData_v1\")\nlocal DEFAULT = { Coins = 0 }\n" +
        "local session = {} -- player -> data; stays nil when the load failed, so bad loads never overwrite saves\n" +
        "Players.PlayerAdded:Connect(function(player)\n\tlocal ok, data = pcall(store.GetAsync, store, \"u_\" .. player.UserId)\n" +
        "\tif not ok then warn(\"load failed\", player.UserId, data) end\n\tdata = (ok and type(data) == \"table\") and data or table.clone(DEFAULT)\n" +
        "\tif ok then session[player] = data end\n\t-- build leaderstats IntValues from data and write changes back into data\nend)\n" +
        "local function save(player)\n\tlocal data = session[player]\n\tif not data then return end\n" +
        "\tlocal ok, err = pcall(store.UpdateAsync, store, \"u_\" .. player.UserId, function() return data end)\n\tif not ok then warn(\"save failed\", player.UserId, err) end\nend\n" +
        "Players.PlayerRemoving:Connect(function(p) save(p); session[p] = nil end)\n" +
        "game:BindToClose(function() for _, p in Players:GetPlayers() do task.spawn(save, p) end task.wait(3) end)\n```"
    },
    gui: {
      re: /\b(gui|ui|hud|menu|button|frame|label|screen|touched?|pickups?|collect\w*|coins? (part|pickup)|orbs?|pads?|kill ?bricks?|lava|checkpoints?)\b/i,
      text: "blueprint: scaled gui + debounced pickup\n```lua\n-- LocalScript: layout in scale so it fits every screen\nlocal frame = Instance.new(\"Frame\")\n" +
        "frame.AnchorPoint = Vector2.new(0.5, 0.5); frame.Position = UDim2.fromScale(0.5, 0.5); frame.Size = UDim2.fromScale(0.3, 0.2)\n" +
        "Instance.new(\"UICorner\", frame).CornerRadius = UDim.new(0, 12); Instance.new(\"UIStroke\", frame).Thickness = 2\n" +
        "-- Script: pickup part is Anchored, one reward per player per cooldown, then it comes back\nlocal claimed = {}\n" +
        "pickup.Touched:Connect(function(hit)\n\tlocal player = Players:GetPlayerFromCharacter(hit.Parent)\n\tif not player or claimed[player] then return end\n" +
        "\tclaimed[player] = true\n\t-- reward once (server side)\n\ttask.delay(10, function() claimed[player] = nil end)\nend)\n```"
    }
  };
  // pick the patterns the request needs (keyword match on the latest real user message)
  function blueprintsFor(text) {
    const t = String(text || "");
    return Object.keys(BLUEPRINTS).filter(k => BLUEPRINTS[k].re.test(t)).slice(0, 2);
  }

  /* ---------------- memory ---------------- */
  const MEMORY_RULE = "memory: only when the user shares a real, concrete fact about themselves or their work (their name, a lasting preference, their tools or stack, their game, how they like code) or says \"remember that ...\", add one line at the very end of your reply: [[MEMORY: short fact in third person]]. one tag per new fact, only facts not already saved. never tag greetings, filler, questions, jokes or one-off requests (\"yo\", \"idk\", \"thanks\"). if there is nothing new to remember, output no tag at all; never write [[MEMORY: none]] or similar. the tag is hidden from the user, so never mention it.";
  const MEMORY_JUNK = /^(none|nothing|nothing new|nothing to (save|remember|note)|no new (facts?|info|information)|n a|na|idk|i dont know|null|nil|no|unknown|empty|tbd|not applicable|no memory|no memories)$/;
  function memoryBlock(memories) {
    let s = MEMORY_RULE;
    if (memories && memories.length) s += "\n\nwhat you remember about the user (saved memories; use them naturally, don't list them unless asked):\n" + memories.map(m => "- " + (m.text || m)).join("\n");
    return s;
  }

  /* ---------------- studio agent ---------------- */
  const AGENT_RULES = "studio agent mode is ON: you are connected to the user's open roblox studio place (explorer below) and can change it. act with tags on their own lines; they run in order and are hidden from the user:\n" +
    '[[STUDIO_ACTION: {"type":"create_instance","className":"RemoteEvent","path":"ReplicatedStorage/CoinEvent"}]]\n' +
    '[[STUDIO_ACTION: {"type":"write_script","className":"Script","path":"ServerScriptService/CoinServer"}]]\n' +
    "```lua\n-- the full source goes here, right after its write_script tag\n```\n" +
    '[[STUDIO_ACTION: {"type":"set_properties","path":"Workspace/Lava","properties":{"Anchored":true,"Material":"Neon"}}]]\n' +
    '[[STUDIO_ACTION: {"type":"read_script","path":"ServerScriptService/Shop"}]]\n' +
    '[[STUDIO_ACTION: {"type":"delete_instance","path":"Workspace/OldPart"}]]\n' +
    "agent rules:\n" +
    "- the only types are create_instance, set_properties, write_script, read_script, delete_instance. scripts are only ever made with write_script (never create_instance with a Script class).\n" +
    "- give a new part all its properties right in create_instance's \"properties\"; set_properties changes something that already exists.\n" +
    "- tag json: one line, double quotes, no comments, no trailing commas. never put script source inside the json; it always goes in the code block after the tag.\n" +
    "- paths are Service/Folder/Name. Script = server (ServerScriptService). LocalScript = client (StarterPlayer/StarterPlayerScripts, or inside a ScreenGui under StarterGui). ModuleScript = shared (ReplicatedStorage) or server-only (ServerScriptService). create a RemoteEvent before scripts that use it.\n" +
    "- properties use exact roblox names (Anchored, CanCollide, Transparency): Size/Position [x,y,z]; gui Size/Position always 4 numbers [xScale,xOffset,yScale,yOffset] (centered: AnchorPoint [0.5,0.5] + Position [0.5,0,0.5,0]); Color [r,g,b] 0-255; enums as \"Neon\". json values are plain numbers, arrays and strings, never Color3.new()/UDim2.new().\n" +
    "- write whole files, no placeholders, no \"...\". to change a script that exists in the explorer but whose source you haven't seen, read_script it and do nothing else that turn; its source comes back next turn, then write_script the full fixed version.\n" +
    "- put a short summary of what you did in the same reply. you only get another turn if you read something or an action failed (max " + AGENT_MAX_STEPS + " steps).\n" +
    "- when the user asks you to make, add, build, fix or change something, do it with tags in this same reply. never just paste code for them to copy, and never say you can't see their place: the explorer is right above. a ```lua block without a write_script tag right before it is a mistake.\n" +
    "- fixing a failed action = a new STUDIO_ACTION tag, never a bare json block.\n" +
    "- read_script only works on scripts listed in the explorer, never on parts or folders.\n" +
    "- only use tags when the user wants something built, fixed or removed in studio. questions get answers, not tags.";
  const LIVE_STUDIO_NOTE = "[LIVE STUDIO CONNECTED: You now have full live access to the user's Roblox Studio Explorer, scripts, and Output errors shown above—ignore any earlier messages in this chat where you said you couldn't see Studio.]";

  /* ---------------- obsidian vault ---------------- */
  const VAULT_RULES = "obsidian mode is ON: you can use the user's obsidian vault (markdown notes). tags on their own lines, hidden from the user:\n" +
    '[[VAULT_SEARCH: {"query":"datastore session lock"}]]\n' +
    '[[VAULT_READ: {"file":"Folder/Note Name.md"}]]\n' +
    '[[VAULT_WRITE: {"title":"Coin System","folder":"NULL"}]]\n' +
    "```markdown\n# coin system\nthe note body goes here, right after its VAULT_WRITE tag\n```\n" +
    "vault rules:\n" +
    "- questions about the user's notes: VAULT_SEARCH (or VAULT_READ a file you already know) and stop; results come back next turn. never invent what a note says.\n" +
    "- VAULT_WRITE only when the user asks to save, note, log or write something to obsidian. it creates the note, or appends if that title exists. title is plain words (no .md, no slashes); folder is optional.\n" +
    "- tag json is one line with double quotes; the note body goes in the markdown block after the tag, not in the json.\n" +
    "- notes keep names exactly as written (BuyItem, ReplicatedStorage, DataStoreService): the lowercase voice is for your chat replies, not for identifiers.";

  /* ---------------- tags ---------------- */
  const MEMORY_TAG_RE = /\[\[\s*MEMORY\s*:\s*([\s\S]*?)\s*\]\]/gi;
  // action tags: json object, closed by "}]]". lua long strings inside code blocks never match (no "TAG:" prefix)
  const ACTION_TAG_RE = /\[\[\s*(STUDIO_ACTION|VAULT_WRITE|VAULT_SEARCH|VAULT_READ)\s*:\s*(\{[\s\S]*?\})\s*\]\]/g;
  const TAG_WORDS = ["MEMORY:", "STUDIO_ACTION:", "VAULT_WRITE:", "VAULT_SEARCH:", "VAULT_READ:"];
  const STUDIO_TYPES = new Set(["write_script", "create_instance", "set_properties", "delete_instance", "read_script"]);
  const TYPE_ALIASES = { set_property: "set_properties", update_instance: "set_properties", modify_instance: "set_properties", update_properties: "set_properties", edit_instance: "set_properties", create_script: "write_script", update_script: "write_script", edit_script: "write_script", remove_instance: "delete_instance", destroy_instance: "delete_instance" };
  const SCRIPT_CLASS = /^(Script|LocalScript|ModuleScript)$/;
  const GUI_CLASS = /^(Frame|TextButton|TextLabel|TextBox|ImageLabel|ImageButton|ScrollingFrame|ViewportFrame|CanvasGroup|VideoFrame)$/;
  const READ_TYPES = new Set(["read_script", "vault_search", "vault_read"]);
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

  // the code/markdown block a write tag refers to: the next block after the tag, else the closest one before it
  function blockNear(text, tagStart, tagEnd) {
    const after = new RegExp(FENCE_RE.source).exec(text.slice(tagEnd));
    if (after) return { body: after[1], start: tagEnd + after.index, end: tagEnd + after.index + after[0].length };
    const before = [...text.slice(0, tagStart).matchAll(new RegExp(FENCE_RE.source, "g"))].pop();
    if (before) return { body: before[1], start: before.index, end: before.index + before[0].length };
    return null;
  }

  // luau value constructors written into tag json -> the plain arrays/strings the plugin takes
  const NUM = "\\s*(-?[\\d.]+)\\s*";
  const LUAU_VALUES = [
    [new RegExp("Color3\\.fromRGB\\(" + NUM + "," + NUM + "," + NUM + "\\)", "g"), (_, r, g, b) => "[" + [r, g, b].map(Number).join(",") + "]"],
    [new RegExp("Color3\\.new\\(" + NUM + "," + NUM + "," + NUM + "\\)", "g"), (_, r, g, b) => "[" + [r, g, b].map(v => Math.round(Math.min(1, Math.max(0, Number(v))) * 255)).join(",") + "]"],
    [new RegExp("UDim2\\.new\\(" + NUM + "," + NUM + "," + NUM + "," + NUM + "\\)", "g"), (_, a, b, c, d) => "[" + [a, b, c, d].map(Number).join(",") + "]"],
    [new RegExp("UDim2\\.fromScale\\(" + NUM + "," + NUM + "\\)", "g"), (_, a, b) => "[" + Number(a) + ",0," + Number(b) + ",0]"],
    [new RegExp("UDim2\\.fromOffset\\(" + NUM + "," + NUM + "\\)", "g"), (_, a, b) => "[0," + Number(a) + ",0," + Number(b) + "]"],
    [new RegExp("Vector3\\.new\\(" + NUM + "," + NUM + "," + NUM + "\\)", "g"), (_, x, y, z) => "[" + [x, y, z].map(Number).join(",") + "]"],
    [new RegExp("Vector2\\.new\\(" + NUM + "," + NUM + "\\)", "g"), (_, x, y) => "[" + [x, y].map(Number).join(",") + "]"],
    [/(:\s*)Enum\.\w+\.(\w+)/g, (_, p, v) => p + '"' + v + '"']
  ];
  // lenient json: models sometimes use single quotes, trailing commas, smart quotes or luau constructors
  function parseTagJson(raw) {
    try { return JSON.parse(raw); } catch (e) {}
    let src = raw;
    for (const [re, fn] of LUAU_VALUES) src = src.replace(re, fn);
    const fixed = src.replace(/[\u201c\u201d]/g, '"').replace(/[\u2018\u2019]/g, "'")
      .replace(/,\s*([}\]])/g, "$1")
      .replace(/'([^'\\]*)'(\s*[:,}\]])/g, '"$1"$2')
      .replace(/([{,]\s*)([A-Za-z_][\w]*)\s*:/g, '$1"$2":');
    try { return JSON.parse(fixed); } catch (e) { return null; }
  }

  // [[TAG: {...}]] -> action objects { kind, type, ... }
  function parseActions(text, opts) {
    opts = opts || {};
    const out = [];
    const re = new RegExp(ACTION_TAG_RE.source, "g");
    let m;
    while ((m = re.exec(text)) && out.length < 16) {
      const tag = m[1].toUpperCase();
      if (tag === "STUDIO_ACTION" && !opts.studio) continue;
      if (tag.startsWith("VAULT") && !opts.vault) continue;
      const a = parseTagJson(m[2]);
      if (!a || typeof a !== "object") {
        out.push({ kind: tag === "STUDIO_ACTION" ? "studio" : "vault", type: "invalid", path: m[2].slice(0, 60), bad: "the action json didn't parse" });
        continue;
      }
      if (tag === "STUDIO_ACTION") {
        a.kind = "studio";
        if (typeof a.type === "string" && TYPE_ALIASES[a.type]) a.type = TYPE_ALIASES[a.type];
        // a script created with create_instance + a code block is really a write_script (otherwise it lands empty)
        if (a.type === "create_instance" && SCRIPT_CLASS.test(a.className || "")) {
          const b = blockNear(text, m.index, re.lastIndex);
          if (b && b.start >= re.lastIndex) { a.type = "write_script"; a.source = b.body; }
        }
        if (a.type === "write_script" && typeof a.source !== "string") {
          const b = blockNear(text, m.index, re.lastIndex);
          if (b) a.source = b.body;
        }
      } else {
        a.kind = "vault";
        a.type = tag === "VAULT_WRITE" ? "vault_write" : tag === "VAULT_SEARCH" ? "vault_search" : "vault_read";
        if (a.type === "vault_write" && typeof a.content !== "string") {
          const b = blockNear(text, m.index, re.lastIndex);
          if (b) a.content = b.body;
        }
        if (a.type === "vault_read" && typeof a.file !== "string" && typeof a.path === "string") a.file = a.path;
        if (a.type === "vault_search" && typeof a.query !== "string" && typeof a.q === "string") a.query = a.q;
      }
      out.push(a);
    }
    return out;
  }

  /* ---------------- luau pre-flight check ----------------
     catches code that can't run before it reaches studio (edit mode never executes scripts, so studio's
     output can't catch these until play). only hard errors here: each one is a certain crash or no-op. */
  const stripLua = src => String(src)
    .replace(/--\[(=*)\[[\s\S]*?\]\1\]/g, "").replace(/--[^\n]*/g, "")
    .replace(/\[(=*)\[[\s\S]*?\]\1\]/g, '""')
    .replace(/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`/g, '""');
  // every function/if/do/repeat needs its end/until (elseif has no word boundary before "if", so it isn't counted)
  function blockBalance(s) {
    const count = re => (s.match(re) || []).length;
    return count(/\bfunction\b/g) + count(/\bif\b/g) + count(/\bdo\b/g) + count(/\brepeat\b/g) - count(/\bend\b/g) - count(/\buntil\b/g);
  }
  const DOT_METHODS = /\w\.(GetService|FindFirstChild|FindFirstChildOfClass|FindFirstChildWhichIsA|WaitForChild|GetChildren|GetDescendants|IsA|Connect|Disconnect|Destroy|Clone|FireServer|FireClient|FireAllClients|InvokeServer|GetAsync|SetAsync|UpdateAsync|GetDataStore|GetPlayerFromCharacter|GetPropertyChangedSignal|TakeDamage|LoadAnimation|MoveTo|Raycast|GetTagged|HasTag|AddTag)\s*\(/;
  const EVENT_CALL = /:(Died|Touched|TouchEnded|Changed|Activated|Triggered|MouseClick|ChildAdded|ChildRemoved|PlayerAdded|PlayerRemoving|CharacterAdded|OnServerEvent|OnClientEvent|Heartbeat|RenderStepped)\s*\(/;
  function lintLuau(src) {
    const s = stripLua(src);
    const out = [];
    const bal = blockBalance(s);
    if (bal !== 0) out.push("unbalanced blocks (" + (bal > 0 ? bal + " missing end" : -bal + " extra end") + ") = syntax error");
    const dot = DOT_METHODS.exec(s);
    if (dot) out.push("dot call " + dot[0].trim() + " needs colon syntax");
    const ev = EVENT_CALL.exec(s);
    if (ev) out.push(ev[1] + " is an event: connect it, don't call it");
    const fake = /\b(RayParams|RaycastParam|OverlapParam|BoundsParams)\.new\b/.exec(s);
    if (fake) out.push(fake[1] + ".new doesn't exist (RaycastParams / OverlapParams)");
    const udim = /UDim2\.from(Scale|Offset)\(([^()]*)\)/.exec(s);
    if (udim && udim[2].split(",").length !== 2) out.push("UDim2.from" + udim[1] + " takes 2 numbers");
    if (/\bif\s+not\s+[\w.:()"]+\s*(>|<|>=|<=)\s*[\w.]/.test(s)) out.push("`not x > y` compares a boolean (write x <= y)");
    if (/:connect\s*\(/.test(s)) out.push("lowercase :connect (use :Connect)");
    return out;
  }

  function validateAction(a) {
    if (a.bad) return a.bad;
    if (a.kind === "studio") {
      if (!STUDIO_TYPES.has(a.type)) return "unknown action type";
      if (typeof a.path !== "string" && typeof a.parent !== "string") return "missing path";
      if (a.type === "write_script") {
        if (typeof a.source !== "string" || !a.source.trim()) return "no code block for the script source";
        if (a.className && !/^(Script|LocalScript|ModuleScript)$/.test(a.className)) return "className must be Script, LocalScript or ModuleScript";
        const lint = lintLuau(a.source);
        if (lint.length) return "not written, the code won't run: " + lint.join("; ");
      }
      if (a.type === "create_instance" && typeof a.className !== "string") return "missing className";
      if (a.type === "set_properties" && (!a.properties || typeof a.properties !== "object")) return "missing properties";
      // gui Size/Position with 2 numbers is ambiguous (scale? offset? which axis?): bounce it back for a fix
      if (a.type === "create_instance" && GUI_CLASS.test(a.className) && a.properties) {
        for (const k of ["Size", "Position"]) {
          const v = a.properties[k];
          if (v !== undefined && !(Array.isArray(v) && v.length === 4 && v.every(n => typeof n === "number")))
            return a.className + "." + k + " needs 4 numbers [xScale,xOffset,yScale,yOffset]";
        }
      }
      return "";
    }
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

  /* after a batch of writes: errors that appeared in studio's output since the batch started -> one self-fix turn.
     before/after are recentOutputErrors arrays from the bridge snapshot. returns the tool message, or "". */
  const errKey = e => (e.kind || "error") + "|" + (e.at || "") + "|" + String(e.message || "");
  function outputCheck(before, after, touchedPaths) {
    const seen = new Set((before || []).map(errKey));
    const fresh = (after || []).filter(e => (e.kind || "error") === "error" && !seen.has(errKey(e)));
    if (!fresh.length) return "";
    const lines = fresh.slice(-4).map(e => "- " + String(e.message || "").replace(/\s+/g, " ").slice(0, 220));
    return "[tool results · output check] new errors showed up in studio's output right after your changes:\n" + lines.join("\n") +
      "\n\nif one comes from a script you just wrote" + (touchedPaths && touchedPaths.length ? " (" + touchedPaths.slice(0, 4).join(", ") + ")" : "") +
      ": read_script it if you need the current source, then write_script the full fixed version. if none of them are from your scripts, say so in one line and stop, no tags.";
  }

  /* agent mode, a build request, and null pasted a script instead of acting: one corrective turn.
     returns the tool message to send, or "" when the reply was fine (an answer to a question, or it acted). */
  const QUESTION_RE = /^\s*(how|what|why|which|where|when is|explain|is|are|does|do|should|could|would|can you explain)\b|\?\s*$/i;
  function actNudge(userText, reply, actions) {
    if (actions && actions.length) return "";
    if (QUESTION_RE.test(String(userText || ""))) return "";
    const code = [...String(reply || "").matchAll(/```(?:lua|luau)?[ \t]*\n([\s\S]*?)```/gi)].filter(m => m[1].split("\n").length >= 4);
    if (!code.length) return "";
    return "[tool results] nothing ran: you pasted code but used no STUDIO_ACTION tags, and studio IS connected (explorer above). " +
      "do it now: a write_script tag with className and path right before each code block, create_instance tags for anything it needs, then one short line on what you did. no apology, don't repeat the explanation.";
  }

  // strip every hidden tag from what the user sees. returns memory facts too.
  // while streaming (live), also hide a tag that has started but not closed yet.
  function stripTags(text, live) {
    const facts = [];
    let out = String(text || "").replace(MEMORY_TAG_RE, (_, f) => { facts.push(f); return ""; });
    // drop the code/markdown block that belongs to a write tag only when the block is a duplicate? no: keep code visible.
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

  /* ---------------- compact studio explorer (~500 tokens) ---------------- */
  const SERVICES = ["Workspace", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPlayer"];
  const IMPORTANT = /^(Script|LocalScript|ModuleScript|RemoteEvent|RemoteFunction|UnreliableRemoteEvent|BindableEvent|BindableFunction|ScreenGui|SurfaceGui|BillboardGui|Tool|Configuration|ProximityPrompt|ClickDetector|SpawnLocation)$/;
  // explorer text from the plugin ("Name [Class]" lines, 2-space indents) -> short path list
  function compactExplorer(tree, maxChars) {
    maxChars = maxChars || 1700;
    const lines = String(tree || "").split("\n");
    const stack = [];
    const bySvc = {};
    let svc = null;
    for (const line of lines) {
      if (!line.trim()) continue;
      const indent = (line.match(/^ */)[0].length) / 2;
      const m = line.trim().match(/^(.*?) \[([A-Za-z]+)\]/);
      if (indent === 0) { svc = line.trim(); stack.length = 0; bySvc[svc] = bySvc[svc] || { keep: [], top: [], more: 0 }; continue; }
      if (!svc || !m) continue;
      stack.length = indent - 1;
      stack[indent - 1] = m[1];
      const p = stack.slice(0, indent).join("/");
      const bucket = bySvc[svc];
      if (svc === "Workspace" && indent === 1) bucket.top.push(m[1] + " [" + m[2] + "]");
      if (IMPORTANT.test(m[2])) bucket.keep.push(p + " [" + m[2] + "]");
    }
    let out = "";
    for (const s of SERVICES) {
      const b = bySvc[s];
      if (!b) continue;
      let items = s === "Workspace" ? b.top.concat(b.keep.filter(k => k.includes("/"))) : b.keep;
      let line = s + ": ";
      const parts = [];
      for (const it of items) {
        if ((out + line + parts.join(", ") + it).length > maxChars - 40) { b.more = items.length - parts.length; break; }
        parts.push(it);
      }
      line += parts.length ? parts.join(", ") : "(nothing scripted)";
      if (b.more) line += " (+" + b.more + " more)";
      out += line + "\n";
    }
    return out.trim() || "(empty place)";
  }
  function studioContext(snapshot) {
    snapshot = snapshot || {};
    const errs = (snapshot.recentOutputErrors || []).slice(-3)
      .map(e => "- [" + (e.kind || "error") + "] " + String(e.message || "").replace(/\s+/g, " ").slice(0, 180)).join("\n");
    return "live studio place: " + (snapshot.placeName || "untitled") + "\nexplorer (scripts, remotes, guis; read_script for source):\n" +
      compactExplorer(snapshot.explorerTree) + "\nrecent output errors:\n" + (errs || "(none)");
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

  /* opts: { history, systemPrompt (null = default persona), styleLock, roblox, agentContext, vaultContext,
             memories, budget (input tokens) }  ->  { messages, dropped, tokens } */
  function buildMessages(opts) {
    const history = opts.history || [];
    const persona = !opts.systemPrompt;
    let sys = opts.systemPrompt || DEFAULT_SYSTEM;
    if (opts.roblox || opts.agentContext) sys += "\n\n" + ROBLOX_RULES;
    if (opts.agentContext) {
      // proven patterns for what this request touches (latest real user message), max 2
      const lastAsk = [...history].reverse().find(m => m.role === "user" && !m.tool);
      const bps = blueprintsFor(lastAsk ? lastAsk.content : "");
      sys += "\n\n" + AGENT_RULES;
      if (bps.length) sys += "\n\nverified patterns (adapt names and paths to the place; never paste them blindly):\n" + bps.map(k => BLUEPRINTS[k].text).join("\n");
      sys += "\n\n" + opts.agentContext;
    }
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
    if (opts.agentContext) {
      let at = messages.length;
      for (let k = messages.length - 1; k >= head.length; k--) if (messages[k].role === "user") { at = k; break; }
      messages.splice(at, 0, { role: "system", content: LIVE_STUDIO_NOTE });
    }
    return { messages, dropped: start, tokens: messages.reduce((a, m) => a + estTokens(typeof m.content === "string" ? m.content : JSON.stringify(m.content)) + 5, 0) };
  }

  // results of a batch of actions -> the tool message null reads next turn
  function toolReport(step, lines, lastStep) {
    return "[tool results · step " + step + "/" + AGENT_MAX_STEPS + "]\n" + lines.join("\n") + "\n\n" +
      (lastStep ? "that was the last step for this message. reply with a short plain summary of what's done and what's left, no tags."
        : "continue: use what you just read, fix anything that failed, or take the next step. if the task is done, reply with a short plain summary and no tags.");
  }

  return {
    SLOT_CANDIDATES, VISION_CANDIDATES, NON_CHAT, resolveSlotIds,
    AGENT_MAX_STEPS, DEFAULT_SYSTEM, EXAMPLES, STYLE_REMINDER, CUSTOM_ANCHOR, ROBLOX_RE, ROBLOX_WEAK_RE, ROBLOX_RULES,
    MEMORY_RULE, MEMORY_JUNK, MEMORY_TAG_RE, AGENT_RULES, LIVE_STUDIO_NOTE, VAULT_RULES, ACTION_TAG_RE,
    estTokens, detectRoblox, memoryBlock, cleanModelText, reasoningParams, parseActions, validateAction, isReadAction, actNudge, stripTags, stripLua, blockBalance, lintLuau,
    BACKUP_PROVIDERS, backupModel, isCodingTask, BLUEPRINTS, blueprintsFor, outputCheck,
    compactExplorer, studioContext, langFromName, composeUser, buildMessages, toolReport
  };
});
