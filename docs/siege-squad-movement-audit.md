# Siege squad movement audit

Code under audit: PR [#638](https://github.com/shibdib/SlothBot/pull/638) (`cursor/siege-stage2-lowtower-1094`, head `925654f5`). Original design: [`docs/squad-movement-design.md`](squad-movement-design.md) on `dev`.

Stop patching. The last ~38 HomeServer runs on #638 each added a special case (depth-1 dest inland, plains-over-swamp anchors, waitFor-2 leftovers go home, dest-edge stay-on-exit-cross, …). Each one fixes a seed and breaks another. The writers below are why.

`squadEngine.js` still claims “one movement owner” and “each mode writes every body's intent once.” That is not what runs.

---

## 1. Per-tick flow

Leader `RoleLongbowSquad.performRoleActions` (`default/roles/role.longbowSquad.js`):

```
boost / vacateBoostPad / housekeeping
  → handleLeader | handleFollower | handleSolo
  → (finally) healSquad
```

### Leader (`handleLeader`) — order that matters

| Step | Function | Can move? | Reads | Writes |
| --- | --- | --- | --- | --- |
| 1 | `lowTowerMusterStep` | `shibMove` to pad (`forceSolo`) | `misc.waitFor`, pad, mates | `bindLowTowerWave` membership, `commitSquad` (`sealed`, `committedSize`, `initialFormUp`) |
| 2 | `adoptDuoIfQuadRemnant` | no | `misc.waitFor`, `squadMembers`, `incomingExceedsSurvival` | `waitFor=2` on leader + `squadMembers[0]` only |
| 3 | `rememberQuadAnchor` | no | packed 2×2 | heap `quadAnchors[id]` |
| 4 | empty-squad `fleeHome(true)` | `shibMove` home | `waitFor`, `squad.length`, dest | — |
| 5 | target / breach / `fireSquadCombat` | no (intents, not `move`) | hostiles, `destCombatTarget` | `memory.target`, `quadWiden` |
| 6 | `shouldRetreat` | no | hits, towers, `latchedCover`, `lowTowerTransit` | `writeSquadIntent` → `misc.intent`, `memory.retreating` |
| 7 | `holdForWave` | yes (muster / recycle walks) | `waitFor`, live mates | bind / park / recycle |
| 8 | `remnantHome` | no (sets intent, may `recycleCreep`) | `waitFor`, `committedSize`, live, overmatch | `misc.remnantHome`, `writeSquadIntent('retreat')` |
| 9 | `denyRoom({squadMove:true})` | **no** when `squadMove` (early return). Without the flag it `shibMove`s 25,25 | dest, staging | `memory.operation` |
| 10 | `squadEngine.run(this)` | **the intended owner** | snapshot, `misc.intent`, `memory.sq`, dest, costs | `memory.sq`, one `creep.move` per body via `issueOne` |

Followers (`handleFollower`) are supposed to shoot and return. They still: `rejoinLowTowerSquad` (rewrites `squadMembers` / `groupLeader`), `catchUpRoute` (`shibMove` unless low-tower), `holdForWave`, and if `groupLeader` is dead they fall through to `handleSolo`.

`handleSolo`: `lowTowerMusterStep`, `rejoinLowTowerSquad`, then **`fleeHome(true)`** for any committed `waitFor>1` body not in dest. That is a second movement owner for remnants.

### `squadEngine.run` (`default/modules/squadEngine.js`)

```
snapshot(role)                    // live members from getSquad()
lowTowerTransitState              // may clear misc.intent
plan(input)                       // builds intents, mutates phase
[post-plan overrides in run()]    // lowtower-transit phase force, pullback
                                  // vs exit-cross, slidingEdge inland,
                                  // defenderModel slip, engageKiteDir,
                                  // lockFormedSquare, pullback exit hold,
                                  // yieldTiles / contended hold
issueOne(creep, dir, source)      // creep.move; pack/cross may replace a
                                  // same-tick move already on the body
```

### `plan()` intent stack (one tick, same `intents` object)

This is the core problem. `plan` does **not** pick a mode and write once. It writes, then several later passes overwrite.

1. `stepPhase` — sticky previous phase until a row matches (`assemble` / `travel` / `exit-cross` / `reform` / `engage` / `retreat` / `regroup`). Also `choosePhase` on the role side for retreat/pullback.
2. `scriptedCross` **or** `squareInland` / `assembleSquad` **or** `fileToExit` / `fileIntents` **or** engage/hold/file-toward-dest.
3. `keepOffSquad` — cancel steps onto a holder (called **three** times: after first write, after dest-file, after no-progress reform).
4. `forbidExitHold`, `bringIn`.
5. Gap → replace everything with `fileIntents`.
6. `destBodyIntent` / dest roll-in pack (`reason: 'roll-in'`).
7. `catchUpSquare` / `stayInGoalRoom` / `keepInDest` / `commitExit`.
8. `squadStep` → `squadMoveMode` (`form` / `formed` / `roll` / `catchup` / `file`) → `derive*` **replaces** the whole intent map, then `keepOffSquad` again.
9. Saved into `leader.memory.sq` (`phase`, `why`, `shape`, `reform` `{ax,ay,assign}`, `cross`, `stageAssign`, `stall`, `stageStall`, `posKey`, `hubBlock`, …).

`issueOne` (`squadEngine.js`): if `_movedThisTick === Game.time` and source is not `pack`/`cross`, it refuses. Pack/cross **replaces** an earlier same-tick move. Last privileged writer still wins.

### Other movers that can still fire on a squad body

| Writer | When | Typical issue |
| --- | --- | --- |
| `Creep.shibMove` (`pathPrototypes.js`) | `forceSolo`, or any non-grouped path. Grouped `longbowSquad` without `forceSolo` returns false — **unless** the caller set `forceSolo` (muster, `catchUpRoute`, `fleeHome`). | Second issuer vs engine. |
| `Creep.shibSquadMovement` (`pathSquad.js` `squadMove`) | Still on the prototype. Grouped `shibMove` no longer redirects into it for `longbowSquad`, but `role.testSquad` and comments in `denyRoom` still assume it. | Packed `move(dir)` on all members. |
| `Creep.fleeHome` (`prototype.creepCombat.js`) | `handleSolo` / empty-leader remnant | Solo path to colony 25,25. |
| `lowTowerMusterStep` | Uncommitted low-tower | `shibMove` pad. |
| `catchUpRoute` | Follower ≥2 rooms behind, not low-tower | `shibMove` exit tile. |
| `pathTraffic.shoveOff` / `yieldTiles` | Engine asks colony creeps off landings | Moves **other** creeps; can fail and then engine holds (`reason: 'contended'`). |
| `defenderModel` slip / `engageKiteDir` | After `plan`, phase `engage` | Overwrites every intent dir. |
| Boost / `moveNearLab` / `vacateBoostPad` | Before handleLeader | Own tick; should return before engine. |

---

## 2. Conflicts (and the dojo failures they caused)

### A. Multiple writers per creep per tick

`plan` writes pack/reform/file, then `stayInGoalRoom` / `keepInDest` / `destBodyIntent` rewrite, then `squadStep` replaces the map, then `run()` may slip/kite/`lockFormedSquare`. Quad-move-trace `issuer` flips `pack` ↔ `reform` ↔ `file` on adjacent ticks because **phase and rewrite set are not the same owner**.

Screeps keeps the last `move()`. `issueOne` lets `pack` clobber a reform that already ran. Trace “moved=false” is often the second writer cancelling the first, not terrain.

### B. Membership and `waitFor` have several owners

| Owner | What it does |
| --- | --- |
| `spawnQueue` | Sets `misc.waitFor` at spawn (4 for low-tower). |
| `commitSquad` | Copies `waitFor` → `committedSize`, sets `sealed`. Does not freeze `waitFor`. |
| `adoptDuoIfQuadRemnant` | `waitFor` 4→2 on leader + **first** `squadMembers[0]` only. Other live mates keep `waitFor` 4. |
| `getSquad` | Prunes dead IDs. A mate that `ungroupFromSquad` / lost `groupLeader` disappears from the engine snapshot. |
| `bindLowTowerWave` / `rejoinLowTowerSquad` | Rebuilds `squadMembers` / `groupLeader`. |
| `handleFollower` | May `push` itself onto `leader.memory.squadMembers`. |
| `handleSolo` + `fleeHome` | Runs when `groupLeader` is missing; does not tell the leader the mate left. |
| `remnantHome` | Until #638 `925654f5`, required `waitFor > 2`, so a duo remnant never recycled. |

`squadEngine.run` snapshots **after** adoptDuo and remnantHome. It never sees “this id was in the wave last tick and is now walking home.” `inQuadTraceWindow` restamps `commitTick` when the new leader’s book has none.

### C. Saved anchors that are not invalidated

`memory.sq.reform = {ax, ay, assign}` and `sq.stageAssign` persist across ticks.

`squareInland` **keeps** a saved anchor if anyone is seated on it, even when the 2×2 is swamp / next to a spawn / now a wall. `pickAnchor` (used when there is no saved seat) searches radius 20 then falls back to the nearest `slotsOpen` tile — swamp is open (`SWAMP=5`, not `BLOCKED`). `slotFormOk({avoidSwamp})` is the home-form filter; the fallback used to ignore it.

`fileToExit` reuses `savedAssign` until a name is missing; swamp staging tiles were kept. `stage-stall` (`stall > 8`) then issues the same `hop.dir` for everyone, including onto swamp/occupied tiles (`moved=false`).

Colony `hubBlock`: two ticks of a blocked slot clears `sq.reform`. Terrain/swamp never does.

### D. Two phase machines

- `stepPhase` (engine, geometry).
- `choosePhase` / `writeSquadIntent` (role, combat/heal).
- `run()` then **forces** `exit-cross`/`travel`/`reform` while `lowTowerTransitState.held`.

`stepPhase` dest-edge: `inDest && onEdge && (anyOutsideDest || prev === 'exit-cross')` → stay `exit-cross` `roll-in`. That fights `reform` `inland` and `stayInGoalRoom`. Phase can change in `stepPhase`, again when `scriptedCross` sets `exit-cross`, again in dest-file/no-progress, again in `run()` transit override. The design doc said “the phase cannot change twice in a tick.”

### Tie to recent dojo failures

**lowtower-0-def oscillate (pack `stay` vs reform `chain`, 46↔47)**  
Root: `stayInGoalRoom` applied one inland dir to **every** body if anyone had `edgeDepth <= 1`. A straggler on the dest ring yanked a formed 2×2 at y=46. Next tick `stepsToSlots` `reason:'chain'` walked them back onto the vacated slot. `stepPhase` staying on `exit-cross` while `onEdge` made `stayInGoalRoom` and reform alternate issuers. Combat already succeeded; `_dbg.assert oscillate` was the only fail. The y=48/49 `destBodyIntent` roll-in (stage4 fix) did not cause this by itself — the whole-squad yank did. Patching “only depth≤1 in dest” then broke home `testRetreatRegroup` (y=1 needs the chain), so the patch grew an `inDest` flag. That is the band-aid pattern.

**siege-stage4 edge roll-in**  
Root: dest arrival on y=49. A hold auto-transfers to W0N3 y=0 (Screeps). Front rank at y=48 holding cancelled the rear onto a occupied tile, bounce. `destBodyIntent` (`depth===1 && rear===0` → pack `roll-in`) and `keepInDest` rewrite exit holds. That fights `stepPhase` flipping `exit-cross` ↔ `reform` and `stayInGoalRoom`. Stage4 went 1/1 when roll-in won; 0-def then oscillated when stay/reform fought the same tiles.

**lowtower-1-def split remnant (waitFor:2 idle in W0N3)**  
Root: conflict B. After dest, live 2–3. `adoptDuoIfQuadRemnant` sets `waitFor=2` on leader + first follower. A mate already `handleSolo`/`fleeHome` is not that follower and not in `squadForWave`. `remnantHome` required `wait>2`. Leader sits `_jam` at W0N3 12,15 (`waitFor:2`, `sealed`, `committedSize:4`, restamped `commitTick`) waiting for `waitFor:2` that never arrives. Stall `squad-still` ×25. Not a pathing bug.

**lowtower-1-def s3 home swamp (never entered W0N4)**  
Root: conflict C. Form-up on W0N1 swamp 24–26,14–16. `pickAnchor` swamp fallback; saved `sq.reform` stays seated; `fileToExit` `stage-stall` issues `hop.dir` onto swamp (`reform` `free` then `file` `stage-stall`, `moved=false` t854–867). Avoid-swamp exists in `slotFormOk` but is not the single policy for saved anchors or staging slots.

Same pattern as the rest: a later pass (`stayInGoalRoom`, `adoptDuo`, swamp fallback) disagrees with an earlier pass (`reform` slots, `waitFor` 4, plains `slotFormOk`) and there is no one function that is allowed to say “this squad’s move this tick is X.”

---

## 3. Replacement

Honor the original design. Do not add another rewrite layer.

**One controller per squad per tick:** `squadEngine.run(leader)` is the only caller of `creep.move` for a grouped `waitFor>1` body. Followers, `handleSolo`, `denyRoom`, `fleeHome`, `catchUpRoute`, `shibSquadMovement`, slip/kite all either (a) return a **request** the controller may accept, or (b) do not exist for grouped creeps.

**Explicit states** on `leader.memory.sq.phase` only. One assignment per tick. Suggested names (map to today’s labels):

| State | Today | Meaning |
| --- | --- | --- |
| `form-up` | `assemble` | Uncommitted; role still owns muster/boost/commit. Engine does not path dest. |
| `travel` | `travel` + packed `reform` in a corridor room | 2×2 mask toward the **next exit**, range 0. Not room-center 25,25. |
| `enter` | `exit-cross` | Split or on an exit. One shared dir. Dest-side bodies only inland off **that** door. Near-side bodies only step toward it. No `reform` until everyone is off the exit tile. |
| `engage` | `engage` | In dest, off the ring, in range or closing. Slip/kite are **this state’s step**, not a post-pass. |
| `regroup` | `reform` in dest or `regroup` at home | Off-exit 2×2, then `travel` or `engage`. Timeout → `travel` as file, not a third phase. |
| `retreat` | `retreat` + latched `exit-cross` | Goal is staging/colony. Only the staging exit. Inland in the safe room until depth ≥ 3. |
| `disband` | missing | Live < committed size **or** a mate is `remnantHome`/`fleeHome`. All remaining bodies take `retreat` or recycle together. No `waitFor` shrink in combat. |

Transitions (only these; geometry does not invent extra whys):

```
form-up → travel          commit (role)
travel  → enter           next step leaves the room, or any body on that exit
enter   → regroup         all live members in the arrival room, off the exit
regroup → travel|engage   square held 2 ticks, or 15-tick timeout (file)
travel  → engage          dest, depth ≥ 3, in range or closing
engage  → retreat         role request: overmatch / shouldRetreat (one flag)
retreat → enter           crossing toward staging
enter   → regroup         arrived home/staging, off exit
regroup → travel          latch clear and depth ≥ 3
any     → disband         live < committedSize, or a member left the wave
disband → (recycle/home)  no re-commit, no waitFor:2 idle
```

**Single owner of membership and lifecycle** (role, not engine): one function, e.g. `syncWave(leader)`, runs **before** `squadEngine.run`:

- `squadMembers` = live ids of this commit (`committedSize`), or uncommitted muster cap `waitFor`.
- A body not in that list is not a follower and must not `fleeHome` while the wave is `travel`/`enter`/`engage`.
- `waitFor` is spawn/commit only. Combat does not change it. `adoptDuoIfQuadRemnant` goes away; `disband` covers bleed.
- `remnantHome` is a **disband request** the controller executes for every remaining id.

**Terrain and anchors inside the controller**

- One cost function (`costFor`): walls, obstacle structures, enemy ramparts, hostiles. Swamp is 5, never a 2×2 home slot.
- `pickAnchor` is the only 2×2 chooser. Saved `sq.reform` is dropped unless `slotsOpen` **and** `slotFormOk` still hold (swamp, spawn apron, walls). No seated-on-swamp keep.
- `fileToExit` staging = `pickAnchor` / dry tiles toward the chosen exit, not a second slot list. `stage-stall` is `enter`, not a uniform hop onto illegal tiles.
- Edge handling lives only in `enter` / `retreat`: inland off the **active** door; `keepInDest` / `stayInGoalRoom` / `destBodyIntent` / `forbidExitHold` collapse into that state’s step check.

**Delete (movement only; combat/heal/boost stay)**

| Delete or stop calling for grouped waves | Why |
| --- | --- |
| `stayInGoalRoom`, `keepInDest`, `destBodyIntent`, `forbidExitHold`, `bringIn` as post-passes | Edge policy is `enter`/`retreat` |
| `squadStep` + `derive*` **replacing** `plan` intents | One write. `squadMoveMode` can *choose* the state, not rewrite after |
| `run()` slip/kite/slidingEdge/transit phase force | Requests into `engage` / `enter` |
| `adoptDuoIfQuadRemnant` | `disband` |
| `handleSolo` `fleeHome` for committed `waitFor>1` | Controller owns remnants |
| `catchUpRoute` `shibMove` | Engine `enter` catch-up |
| `pathSquad.squadMove` / `shibSquadMovement` for longbow | Already supposed to be dead; finish it |
| `denyRoom` travel `shibMove` for grouped | Already skipped with `squadMove`; keep it that way |
| Dual `choosePhase` vs `stepPhase` | One table |

Keep: `issueOne` (single `move`), `costFor`, `searchPath` + mask, `retreatLatch`, `siegeLowTower.transitState` as a **held-travel request**, `dojoFault` / quad-move-trace, spawn `waitFor`, boost pipeline, `fireSquadCombat`.

### Migration (small PRs, passing suites stay green)

Do **not** land this as one rewrite. Each PR is a tested slice; dojo suites that currently pass must still pass.

1. **Inventory test (docs + harness, this PR’s follow-up).** Node test: for a fixture tick, at most one `move` issuer per squad id; `waitFor` writers listed. No behavior change. Unblocks saying “we stopped patching.”
2. **Membership freeze.** `syncWave` + delete `adoptDuoIfQuadRemnant`. `remnantHome`/`fleeHome` cannot run on a live wave mate. Harness: waitFor:2 leftover in W0N3 with a home-walking mate → both `disband`/`retreat`, no jam. Keep 0-def chip-when-not-overmatched.
3. **Anchor validity.** Saved reform/stage dropped unless `slotFormOk`. `pickAnchor` never returns swamp/spawn 2×2. Harness: W0N1 24–26,14–16 leaves swamp. Must not change dest engage.
4. **Collapse dest-edge into `enter`.** Remove `stayInGoalRoom` whole-squad yank and `destBodyIntent` as a second pack. One `enter` rule: y=49 always inland; y=48 inland iff rear is on y=49; depth≥3 never yanked. Tests: stage4 roll-in **and** 0-def 46↔47 **and** home y=1 regroup — all three in one harness so the next patch cannot keep one and break another.
5. **Single phase table.** Delete `run()` transit/slip overrides; slip is an `engage` option. `lowTowerTransit` is `travel`/`enter` until release, not a fourth machine.
6. **Delete leftover movers.** `shibSquadMovement` unused for longbow; `catchUpRoute` no-op for grouped; `handleSolo` remnant path gone. `multi-move` dojo assert should go quiet.

If a step regresses a green suite, revert that step — do not add a fifth rewrite.

---

## 4. Size and risks

`squadEngine.js` is ~7.7k lines today (the design note estimated 800–1100). `role.longbowSquad.js` is ~6k with combat, heal, boost, and the extra lifecycle writers. The work is **deleting and merging**, not adding a third module.

| Slice | Touch | Tests that must stay green |
| --- | --- | --- |
| 1 inventory | `test/` only | full Node 312 |
| 2 membership | `role.longbowSquad.js`, `siegeSquad.js` | remnant / hysteresis / lowtower-op-vanished |
| 3 anchors | `pickAnchor`, `squareInland`, `fileToExit` | squad-engine home form, lowtower walkable spawn |
| 4 dest-edge | `plan` dest passes, `stepPhase` | stage4 roll-in, 0-def dest, retreat regroup |
| 5 phase table | `stepPhase`, `run` tail | transit held, pullback vs exit-cross |
| 6 delete movers | role + `pathSquad.js` | catchup-route, longbow-hot-path, multi-move |

**Risks**

- **Dojo vs Node.** Node fixtures do not auto-transfer on y=0/49. Every dest-edge change needs an explicit auto-transfer assertion (already in `testDestCombatAndDoor`) or stage4/0-def will lie.
- **Duos and waitFor 2 true commits.** `disband` must not recycle a spawned duo. Gate on `committedSize > 2`, not `waitFor`.
- **Other ops.** Stronghold / borderPatrol / `role.testSquad` still mention `shibSquadMovement`. Slice 6 has to leave them a path or point them at the engine.
- **CPU.** One mask PathFinder per squad per cache miss is the budget. Do not add a room-wide search on the combat tick (the swamp “whole room” `pickAnchor` walk is already a smell; keep it form-up only).
- **Transit hold vs retreat.** `siegeLowTower.transitState` must remain one boolean the controller reads. A second depth check will re-oscillate the door (already happened).
- **Stopping mid-migration.** If we ship only slice 4, we are still in band-aid land. Either finish through slice 5 on the siege PR, or freeze #638 and do this on `dev` first.

**Not in scope:** tower math, boost labs, spawn `waitFor` 4, `SIEGE_LOWTOWER_ENABLED`, cpu-scale boost-claims, qbf boost-slow.
