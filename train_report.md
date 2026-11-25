# NULL training benchmark

model: `qwen/qwen3.8-27b` · 2026-11-24T21:28:31.557Z

**31/40 clean passes** · round 1: 20/20 · round 2: 11/20

| # | round | scenario | result |
|---|---|---|---|
| 1 | 1 | leaderstats + datastore safety | pass |
| 2 | 1 | remoteevent client-server shop | pass |
| 3 | 1 | debounced touched pickups | pass |
| 4 | 1 | proximityprompt door | pass |
| 5 | 1 | proximityprompt loot chest | pass |
| 6 | 1 | tweenservice bobbing platform | pass |
| 7 | 1 | tween sliding door on click | pass |
| 8 | 1 | collectionservice lava tag | pass |
| 9 | 1 | collectionservice spinners | pass |
| 10 | 1 | respawn-safe walkspeed | pass |
| 11 | 1 | kill bricks by name | pass |
| 12 | 1 | daily reward (multi-script) | pass |
| 13 | 1 | cross-server visit counter | pass |
| 14 | 1 | global top-10 leaderboard | pass |
| 15 | 1 | remotefunction price list | pass |
| 16 | 1 | rate-limited remote | pass |
| 17 | 1 | checkpoint respawns | pass |
| 18 | 1 | balanced team assignment | pass |
| 19 | 1 | overhead nametag | pass |
| 20 | 1 | gamepass double coins | pass |
| 21 | 2 | screengui hud (instances) | pass |
| 22 | 2 | hud built in code (fromScale + UICorner + UIStroke) | pass |
| 23 | 2 | shop gui buy flow | pass |
| 24 | 2 | equip system | pass |
| 25 | 2 | round state machine | pass |
| 26 | 2 | obby timer | pass |
| 27 | 2 | sprint with gameProcessed | FAIL: needs InputBegan and InputEnded; doesn't ignore gameProcessed input (typing in chat would sprint); wrong key |
| 28 | 2 | dash ability with cooldown | pass |
| 29 | 2 | server-validated sword hits | pass |
| 30 | 2 | server raycast gun | FAIL: no RaycastParams to ignore the shooter |
| 31 | 2 | overlap hitbox | FAIL: no OverlapParams to exclude the attacker |
| 32 | 2 | damage flash on client | FAIL: doesn't detect damage with HealthChanged; breaks after respawn (no CharacterAdded); nothing turns the screen red |
| 33 | 2 | health bar gui | pass |
| 34 | 2 | centered main menu | FAIL: Frame.Size must be [xScale,xOffset,yScale,yOffset]; Frame.Position must be [xScale,xOffset,yScale,yOffset]; TextButton.Size must be [xScale,xOffset,yScale,yOffset]; TextButton.Position must be [xScale,xOffset,yScale,yOffset] |
| 35 | 2 | toast notifications | pass |
| 36 | 2 | mobile ability button | FAIL: doesn't use ContextActionService; no touch button (createTouchButton true); doesn't filter to UserInputState.Begin |
| 37 | 2 | round timer gui | FAIL: invalid action (invalid): the action json didn't parse; StarterGui/RoundTimerGui/UpdateTime: waits for TimeLabel, which doesn't exist and is never created (infinite yield) |
| 38 | 2 | map voting | FAIL: ServerScriptService/VoteSystem: placeholder left in code; code block: placeholder left in code |
| 39 | 2 | inventory gui | FAIL: doesn't read the Backpack; doesn't refresh on ChildAdded/ChildRemoved |
| 40 | 2 | camera shake | pass |
