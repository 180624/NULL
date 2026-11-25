-- ================================================================
--  NULL Agent - connects this Roblox Studio place to NULL
--  (template: studio_bridge.js installs it into %LOCALAPPDATA%\Roblox\Plugins
--   with the bridge token filled in. edit this copy in E:\NULL, not the installed one.)
--
--  toolbar button "NULL Agent" turns it on/off (remembered per studio install).
--  while on, every ~0.6s it:
--    * pushes a compact snapshot (explorer tree, script sources, output errors)
--      to the local bridge when something changed
--    * picks up queued actions from NULL and runs them inside one undo step
--      ("NULL Agent" in Ctrl+Z history)
-- ================================================================

local HttpService = game:GetService("HttpService")
local ChangeHistoryService = game:GetService("ChangeHistoryService")
local LogService = game:GetService("LogService")
local RunService = game:GetService("RunService")
local ScriptEditorService = game:GetService("ScriptEditorService")

-- plugins also load inside play-test clients/servers; only run in the edit session
if not RunService:IsEdit() then
	return
end

local BRIDGE = "http://127.0.0.1:41932"
local TOKEN = "__NULL_BRIDGE_TOKEN__"
local TICK = 0.6
local FULL_RESYNC = 60 -- seconds between full script re-sends
local MIN_SNAPSHOT_GAP = 1.5 -- typing in the script editor marks dirty constantly; rebuild at most this often
local WATCHED = { "Workspace", "ReplicatedStorage", "ServerScriptService", "ServerStorage", "StarterGui", "StarterPlayer" }
local TREE_DEPTH = { Workspace = 3 } -- workspace is usually huge; everything else goes deeper
local DEFAULT_DEPTH = 8
local MAX_CHILDREN = 40
local MAX_TREE_LINES = 1500
local MAX_SOURCE = 100000
local TAG = "[NULL Agent]"

local enabled = plugin:GetSetting("NullAgentEnabled") == true
local running = false
local dirty = true
local lastFull = 0
local sentSources = {} -- path -> source last pushed to the bridge
local outputErrors = {}
local connections = {}
local wasReachable = nil

----------------------------------------------------------------
-- http
----------------------------------------------------------------
local function request(method, route, body)
	local headers = { ["X-Null-Token"] = TOKEN }
	if body then
		headers["Content-Type"] = "application/json" -- only with a body; GET requests must not carry it
	end
	local ok, res = pcall(function()
		return HttpService:RequestAsync({
			Url = BRIDGE .. route,
			Method = method,
			Headers = headers,
			Body = body and HttpService:JSONEncode(body) or nil,
		})
	end)
	if not ok then
		return nil, tostring(res)
	end
	if not res.Success then
		return nil, "http " .. tostring(res.StatusCode)
	end
	local okDecode, data = pcall(function()
		return HttpService:JSONDecode(res.Body)
	end)
	return okDecode and data or {}, nil
end

----------------------------------------------------------------
-- paths: "ServerScriptService/Folder/Name" (a leading "game/" is fine)
----------------------------------------------------------------
local function splitPath(p)
	local parts = {}
	for seg in string.gmatch(tostring(p or ""), "[^/]+") do
		table.insert(parts, seg)
	end
	if parts[1] == "game" then
		table.remove(parts, 1)
	end
	return parts
end

local function getService(name)
	local ok, svc = pcall(function()
		return game:GetService(name)
	end)
	if ok and svc then
		return svc
	end
	return game:FindFirstChild(name)
end

local function fullPath(inst)
	local segs = {}
	local cur = inst
	while cur and cur ~= game do
		table.insert(segs, 1, cur.Name)
		cur = cur.Parent
	end
	return table.concat(segs, "/")
end

-- walk a path; with makeFolders, missing middle pieces become Folders
local function resolve(p, makeFolders)
	local parts = splitPath(p)
	if #parts == 0 then
		return nil, "empty path"
	end
	local cur = getService(parts[1])
	if not cur then
		return nil, "no service called " .. parts[1]
	end
	for i = 2, #parts do
		local nxt = cur:FindFirstChild(parts[i])
		if not nxt then
			if not makeFolders then
				return nil, "not found: " .. table.concat(parts, "/", 1, i)
			end
			nxt = Instance.new("Folder")
			nxt.Name = parts[i]
			nxt.Parent = cur
		end
		cur = nxt
	end
	return cur
end

local function parentAndName(p)
	local parts = splitPath(p)
	if #parts < 2 then
		return nil, nil, "path needs a service and a name, like ReplicatedStorage/CoinEvent"
	end
	local name = table.remove(parts)
	local parent, err = resolve(table.concat(parts, "/"), true)
	return parent, name, err
end

----------------------------------------------------------------
-- property values from json -> roblox types, based on the property's current type
----------------------------------------------------------------
local function num(v, ...)
	if type(v) ~= "table" then
		return 0
	end
	for _, k in ipairs({ ... }) do
		if type(v[k]) == "number" then
			return v[k]
		end
	end
	return 0
end

local function convert(current, v)
	local t = typeof(current)
	if t == "Vector3" and type(v) == "table" then
		return Vector3.new(num(v, 1, "x", "X"), num(v, 2, "y", "Y"), num(v, 3, "z", "Z"))
	elseif t == "Vector2" and type(v) == "table" then
		return Vector2.new(num(v, 1, "x", "X"), num(v, 2, "y", "Y"))
	elseif t == "UDim2" and type(v) == "table" then
		if #v == 4 then
			return UDim2.new(v[1], v[2], v[3], v[4])
		elseif #v == 2 then
			return UDim2.fromScale(v[1], v[2])
		end
		return UDim2.new(num(v, "xs", "XScale"), num(v, "xo", "XOffset"), num(v, "ys", "YScale"), num(v, "yo", "YOffset"))
	elseif t == "UDim" and type(v) == "table" then
		return UDim.new(num(v, 1, "scale", "Scale"), num(v, 2, "offset", "Offset"))
	elseif t == "Color3" then
		if type(v) == "string" then
			return Color3.fromHex(v)
		elseif type(v) == "table" then
			local r, g, b = num(v, 1, "r", "R"), num(v, 2, "g", "G"), num(v, 3, "b", "B")
			if r > 1 or g > 1 or b > 1 then
				return Color3.fromRGB(r, g, b)
			end
			return Color3.new(r, g, b)
		end
	elseif t == "BrickColor" and type(v) == "string" then
		return BrickColor.new(v)
	elseif t == "EnumItem" and type(v) == "string" then
		local name = string.match(v, "([^%.]+)$")
		return current.EnumType[name]
	elseif t == "CFrame" and type(v) == "table" then
		return CFrame.new(num(v, 1, "x", "X"), num(v, 2, "y", "Y"), num(v, 3, "z", "Z"))
	elseif (t == "Instance" or t == "nil") and type(v) == "string" and string.find(v, "/") then
		local inst = resolve(v, false)
		if inst then
			return inst
		end
	end
	return v
end

-- common near-misses models write for real property names
local PROP_ALIASES = {
	Anchor = "Anchored",
	Colour = "Color",
	Transparent = "Transparency",
	CanCollision = "CanCollide",
	Collide = "CanCollide",
	Text_ = "Text",
}

local function setProps(inst, props)
	local skipped = {}
	if type(props) ~= "table" then
		return skipped
	end
	local fixed = {}
	for k, v in pairs(props) do
		fixed[PROP_ALIASES[k] or k] = v
	end
	props = fixed
	for k, v in pairs(props) do
		if k ~= "Parent" and k ~= "ClassName" and k ~= "Name" then
			local okGet, cur = pcall(function()
				return inst[k]
			end)
			if not okGet then
				table.insert(skipped, k .. " (no such property)")
			else
				local okSet, err = pcall(function()
					inst[k] = convert(cur, v)
				end)
				if not okSet then
					table.insert(skipped, k .. " (" .. tostring(err) .. ")")
				end
			end
		end
	end
	return skipped
end

----------------------------------------------------------------
-- actions
----------------------------------------------------------------
local SCRIPT_CLASSES = { Script = true, LocalScript = true, ModuleScript = true }

local function writeSource(inst, source)
	-- ScriptEditorService keeps an open script tab in sync; fall back to .Source
	local ok = pcall(function()
		ScriptEditorService:UpdateSourceAsync(inst, function()
			return source
		end)
	end)
	if not ok then
		inst.Source = source
	end
end

local function readSource(inst)
	local ok, src = pcall(function()
		return ScriptEditorService:GetEditorSource(inst)
	end)
	if ok and type(src) == "string" then
		return src
	end
	return inst.Source
end

local handlers = {}

function handlers.write_script(cmd)
	local class = cmd.className or "Script"
	if not SCRIPT_CLASSES[class] then
		return false, "className must be Script, LocalScript or ModuleScript"
	end
	if type(cmd.source) ~= "string" then
		return false, "missing source"
	end
	local parent, name, err = parentAndName(cmd.path)
	if not parent then
		return false, err
	end
	local inst = parent:FindFirstChild(name)
	local created = false
	if inst and inst.ClassName ~= class then
		if not inst:IsA("LuaSourceContainer") then
			return false, fullPath(inst) .. " already exists as a " .. inst.ClassName
		end
		-- same name, different script type: swap it, keep its children
		local replacement = Instance.new(class)
		replacement.Name = name
		for _, child in ipairs(inst:GetChildren()) do
			child.Parent = replacement
		end
		replacement.Parent = parent
		inst:Destroy()
		inst = replacement
		created = true
	end
	if not inst then
		inst = Instance.new(class)
		inst.Name = name
		inst.Parent = parent
		created = true
	end
	writeSource(inst, cmd.source)
	local lines = select(2, string.gsub(cmd.source, "\n", "\n")) + 1
	return true, (created and "created " or "wrote ") .. fullPath(inst), { path = fullPath(inst), created = created, lines = lines }
end

function handlers.create_instance(cmd)
	local class = cmd.className
	if type(class) ~= "string" then
		return false, "missing className"
	end
	local parent, name, err
	if type(cmd.path) == "string" then
		parent, name, err = parentAndName(cmd.path)
	else
		parent, err = resolve(cmd.parent, true)
		name = (type(cmd.properties) == "table" and cmd.properties.Name) or cmd.name or class
	end
	if not parent then
		return false, err
	end
	local existing = parent:FindFirstChild(name)
	if existing and existing.ClassName == class then
		local skipped = setProps(existing, cmd.properties)
		return true, "updated " .. fullPath(existing) .. (#skipped > 0 and (" (skipped " .. table.concat(skipped, ", ") .. ")") or ""), { path = fullPath(existing), created = false }
	end
	local ok, inst = pcall(Instance.new, class)
	if not ok then
		return false, "can't create a " .. class
	end
	inst.Name = name
	local skipped = setProps(inst, cmd.properties)
	inst.Parent = parent
	return true, "created " .. fullPath(inst) .. (#skipped > 0 and (" (skipped " .. table.concat(skipped, ", ") .. ")") or ""), { path = fullPath(inst), created = true }
end

function handlers.set_properties(cmd)
	local inst, err = resolve(cmd.path, false)
	if not inst then
		return false, err
	end
	if type(cmd.properties) ~= "table" then
		return false, "missing properties"
	end
	local skipped = setProps(inst, cmd.properties)
	if cmd.properties.Name and type(cmd.properties.Name) == "string" then
		inst.Name = cmd.properties.Name
	end
	return true, "updated " .. fullPath(inst) .. (#skipped > 0 and (" (skipped " .. table.concat(skipped, ", ") .. ")") or ""), { path = fullPath(inst) }
end

function handlers.delete_instance(cmd)
	local inst, err = resolve(cmd.path, false)
	if not inst then
		return false, err
	end
	if inst.Parent == game then
		return false, "won't delete a whole service"
	end
	local p = fullPath(inst)
	inst:Destroy()
	return true, "deleted " .. p, { path = p }
end

function handlers.read_script(cmd)
	local inst, err = resolve(cmd.path, false)
	if not inst then
		return false, err
	end
	if not inst:IsA("LuaSourceContainer") then
		return false, fullPath(inst) .. " is a " .. inst.ClassName .. ", not a script"
	end
	local src = readSource(inst)
	return true, "read " .. fullPath(inst), { path = fullPath(inst), className = inst.ClassName, source = src }
end

local function runCommands(commands)
	-- one undo step for the whole batch
	local recording = nil
	pcall(function()
		recording = ChangeHistoryService:TryBeginRecording("NULL Agent")
	end)
	if not recording then
		ChangeHistoryService:SetWaypoint("NULL Agent")
	end
	for _, cmd in ipairs(commands) do
		local handler = handlers[cmd.type]
		local success, message, data
		if not handler then
			success, message = false, "unknown action " .. tostring(cmd.type)
		else
			local ok, a, b, c = pcall(handler, cmd)
			if ok then
				success, message, data = a, b, c
			else
				success, message = false, tostring(a)
			end
		end
		print(TAG, (success and "ok  " or "fail"), message)
		request("POST", "/result", { id = cmd.id, ok = success, message = message, data = data })
	end
	if recording then
		ChangeHistoryService:FinishRecording(recording, Enum.FinishRecordingOperation.Commit)
	else
		ChangeHistoryService:SetWaypoint("NULL Agent")
	end
	dirty = true
end

----------------------------------------------------------------
-- snapshot
----------------------------------------------------------------
local function buildTree()
	local lines = {}
	local count = 0
	local function walk(inst, depth, maxDepth)
		local children = inst:GetChildren()
		local shown = 0
		for _, child in ipairs(children) do
			if count >= MAX_TREE_LINES then
				return
			end
			if not child:IsA("Terrain") and not child:IsA("Camera") then
				shown += 1
				if shown > MAX_CHILDREN then
					table.insert(lines, string.rep("  ", depth) .. "... +" .. (#children - MAX_CHILDREN) .. " more")
					count += 1
					return
				end
				local n = #child:GetChildren()
				local note = (depth >= maxDepth and n > 0) and (" (" .. n .. " children)") or ""
				table.insert(lines, string.rep("  ", depth) .. child.Name .. " [" .. child.ClassName .. "]" .. note)
				count += 1
				if depth < maxDepth then
					walk(child, depth + 1, maxDepth)
				end
			end
		end
	end
	for _, name in ipairs(WATCHED) do
		local svc = getService(name)
		if svc then
			table.insert(lines, name)
			count += 1
			walk(svc, 1, TREE_DEPTH[name] or DEFAULT_DEPTH)
		end
	end
	return table.concat(lines, "\n")
end

local function collectScripts()
	local map = {}
	for _, name in ipairs(WATCHED) do
		local svc = getService(name)
		if svc then
			for _, d in ipairs(svc:GetDescendants()) do
				if d:IsA("LuaSourceContainer") then
					local ok, src = pcall(readSource, d)
					if ok and type(src) == "string" then
						map[fullPath(d)] = string.sub(src, 1, MAX_SOURCE)
					end
				end
			end
		end
	end
	return map
end

local function sendSnapshot(full)
	local scripts = collectScripts()
	local delta, removed = {}, {}
	for p, src in pairs(scripts) do
		if full or sentSources[p] ~= src then
			delta[p] = src
		end
	end
	for p in pairs(sentSources) do
		if scripts[p] == nil then
			table.insert(removed, p)
		end
	end
	local _, err = request("POST", "/snapshot", {
		placeName = game.Name,
		placeId = game.PlaceId,
		explorerTree = buildTree(),
		scriptsSourceMap = delta,
		removedScripts = removed,
		recentOutputErrors = outputErrors,
		full = full,
	})
	if not err then
		sentSources = scripts
	end
	return err
end

----------------------------------------------------------------
-- change tracking: only rebuild the snapshot when something moved
----------------------------------------------------------------
local function markDirty()
	dirty = true
end

local function watchScript(inst)
	if inst:IsA("LuaSourceContainer") then
		table.insert(connections, inst:GetPropertyChangedSignal("Source"):Connect(markDirty))
	end
end

local function connectWatchers()
	for _, name in ipairs(WATCHED) do
		local svc = getService(name)
		if svc then
			table.insert(connections, svc.DescendantAdded:Connect(function(d)
				dirty = true
				watchScript(d)
			end))
			table.insert(connections, svc.DescendantRemoving:Connect(markDirty))
			for _, d in ipairs(svc:GetDescendants()) do
				watchScript(d)
			end
		end
	end
	table.insert(connections, ScriptEditorService.TextDocumentDidChange:Connect(markDirty))
	table.insert(connections, LogService.MessageOut:Connect(function(message, messageType)
		if string.sub(message, 1, #TAG) == TAG then
			return
		end
		if messageType == Enum.MessageType.MessageError or messageType == Enum.MessageType.MessageWarning then
			table.insert(outputErrors, {
				kind = messageType == Enum.MessageType.MessageError and "error" or "warning",
				message = string.sub(message, 1, 500),
				at = os.time(),
			})
			while #outputErrors > 20 do
				table.remove(outputErrors, 1)
			end
			dirty = true
		end
	end))
end

local function disconnectWatchers()
	for _, c in ipairs(connections) do
		c:Disconnect()
	end
	connections = {}
end

----------------------------------------------------------------
-- main loop
----------------------------------------------------------------
local function loop()
	if running then
		return
	end
	running = true
	dirty = true
	lastFull = 0
	local lastSnapshot = 0
	sentSources = {}
	connectWatchers()
	while enabled do
		local started = os.clock()
		local okTick, reachable = pcall(function()
			local full = os.clock() - lastFull > FULL_RESYNC
			if full or (dirty and os.clock() - lastSnapshot >= MIN_SNAPSHOT_GAP) then
				local err = sendSnapshot(full)
				if err then
					return false
				end
				dirty = false
				lastSnapshot = os.clock()
				if full then
					lastFull = os.clock()
				end
			end
			local data, err = request("GET", "/poll")
			if err then
				return false
			end
			if data and type(data.commands) == "table" and #data.commands > 0 then
				runCommands(data.commands)
			end
			return true
		end)
		reachable = okTick and reachable
		if reachable ~= wasReachable then
			wasReachable = reachable
			if reachable then
				print(TAG, "connected to NULL")
			else
				warn(TAG, "can't reach the NULL bridge at " .. BRIDGE .. ". open NULL from its shortcut, and allow http requests (game settings > security).")
			end
		end
		-- back off while the bridge is down so studio stays quiet
		local interval = reachable and TICK or 3
		task.wait(math.max(0.05, interval - (os.clock() - started)))
	end
	disconnectWatchers()
	running = false
end

----------------------------------------------------------------
-- toolbar
----------------------------------------------------------------
local toolbar = plugin:CreateToolbar("NULL")
local button = toolbar:CreateButton("NULL Agent", "connect this place to NULL (local bridge)", "rbxasset://textures/ui/GuiImagePlaceholder.png", "NULL Agent")
button.ClickableWhenViewportHidden = true
button:SetActive(enabled)

button.Click:Connect(function()
	enabled = not enabled
	plugin:SetSetting("NullAgentEnabled", enabled)
	button:SetActive(enabled)
	if enabled then
		wasReachable = nil
		print(TAG, "on")
		task.spawn(loop)
	else
		print(TAG, "off")
	end
end)

plugin.Unloading:Connect(function()
	enabled = false
	disconnectWatchers()
end)

if enabled then
	task.spawn(loop)
end
