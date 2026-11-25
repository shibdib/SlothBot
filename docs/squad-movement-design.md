# Squad movement redesign

Design only. No movement code in this change. Base is `cursor/boost-claim-owner-a966` at `59f81df9` (PR #84). Implementation waits for review.

The current quad has several writers for the same creep in one tick: `leaderTransit` / `shibSquadMovement`, `fileQuad`, `homeExit`, follower `shibMove` / `getInPosition`, kite, and retreat. Screeps keeps the last `move()`. A raw `move()` into a wall still returns `OK`. Patching one writer keeps exposing the next.

## How the references move a formation

Sources read for this note: tigga `formationAI.js` and `snakeAI.js` (authors allowed adapting this code), geir `ai.raidHandler.js` and `traveler.js.js` (same), Overmind `src/zerg/Swarm.ts` (concepts only; the movement module behind `Movement.swarmMove` is not part of this design and is not copied).

| | Tigga | Geir | Overmind (`Swarm.ts`) |
| --- | --- | --- | --- |
| Formation path | One anchor. A 4-creep mask is `[[0,0],[1,0],[0,1],[1,1]]`, rotated for facing (`MASK_SHAPE_*`). `uncachedMoveTo` gets `movementMask`. A cell is the anchor; it is blocked unless every mask tile fits. | One anchor calls `phalanxMove` for the group. `getPhalanxMatrix` / `raidPhalanx` builds a room matrix, cached on the heap (`global.raidPhalanxCm`, a couple of ticks while the room is visible). Structure cost, exit tiles whose tower damage exceeds heal, and hostiles are painted on. Traveler drops a step when `phalanxChecCriticalDmgNextStep` fails. | One swarm object. The anchor is the top-left. `goTo` delegates to `Movement.swarmMove`. `assemble` does **not** use that: each creep pathfinds to its own slot. |
| Exit / re-form | Snake counts bodies on the edge, loosens the follow range, and pulls across the same side. Formation rotate is skipped while the group is split across rooms. There is no "all ashore, then travel" state. | Cross-room is traveler's ordinary exit step. No reform state after the hop. | `autoSiege` refuses `regroup` while anyone `pos.isEdge`. That avoids rotating on the tile. It also means a square sitting just inside the door is not told to travel. |
| 1-wide choke | Explicit downgrade. `assaultSnake` / retreat **delete `movementMask`** and call `snakeAI.moveSnake`. The snake is ordered (weapon, healer, …) and each body follows the one ahead. A duo mask is already `[[0,0]]` (single file). | Timed, not "the 2×2 search failed". `raid.snakeTravel = Game.time + 53` (or +15–40), with a 137-tick cooldown after a step that would take critical damage. When the timer is set, the phalanx path is skipped. | No file or snake. A footprint that cannot fit has nowhere to go. `regroup` searches outward for a 2×2 pad and stops. |
| Facing | `formation2x2Rotate` turns the mask toward the target. Skipped on swamp and while split across rooms. Blocked steps call `formation2x2CheckBlockedReorient` and try another facing. | The phalanx keeps a shape; facing is not a separate rotate-in-place step in the raid loop. | `pivot` / `swap` rotate the formation in place (0–3 quarter turns). Attackers sit on the front edge. `reorient` runs at the end of `autoSiege`. |
| Retreat | A withdraw flag. The mask is removed and `moveSnake(..., withdraw=true)` reverses order so the tail leads, toward `setupPos`, `setupRoom`, or home (`sR`). Forced withdraw sets `retreatTimer = 10`. Bounce control is "be less pushy", not a door latch. | A boolean inside `raidPerformTypePhalanx`. Same `phalanxMove`, with `raidFlee`, toward `fallbackPos`. The flag can clear in that same function when danger drops. | `needsToRecover` then `recover()`. `numRetreats` makes the next target search pickier (`10 * numRetreats`). No latch that forbids stepping back through the exit. |
| Stuck | Randomized `reusePath`, an `mS` stuck count, a wider `maxRooms` after an incomplete path, and a reorient when the step is blocked. `moveOrdersGiven` tries to stop a second order. Combat and movement share one ~4k-line function. | Snake timer expiry tries the phalanx again. Matrix cache drops when the structure count changes. Several creeps are still looped; the first one's `phalanxMove` is supposed to carry the rest. | `move(dir)` calls `creep.move` on everyone. If any result is not `OK`, it `cancelOrder('move')` on all of them. That is a second intent, and it cancels a legal step because a tired creep returned not-OK. |

## Choice

Use tigga's model: path the **anchor with a 2×2 mask**, and when that mask has no step, **drop the mask and snake**. Use geir's cache and "refuse the step that does not fit". Use Overmind's idea of **one object that runs once**, and do not use its per-creep assemble, its missing choke downgrade, or `cancelOrder` on a partial failure.

Do not port `formationAI.js` (~4150 lines) or `ai.raidHandler.js` (~3800). Those mix targeting, damage, and movement, which is the fight this rewrite is removing. The new code is one module and a state machine with a stored phase.

## Module

`default/modules/squadEngine.js`. The leader calls `run(role)` once per tick after combat, heal, boost, and the existing wave commit / recycle decisions. The engine writes every member's direction and is the only caller of `move` for a grouped squad.

Followers shoot and heal, then return. They do not call `shibMove`, `getInPosition`, or `move`. If a follower's role runs before the leader, it still does not move; the leader's `run` calls `move` on the other creeps later in the same tick, which the engine allows.

A heap lock `squadPlans[leaderId] === Game.time` makes a second `run` a no-op. Each member gets one engine-level intent or none (fatigue, or a hold that was chosen before any `move`). Nested `move` inside a helper counts as the outer intent, same rule as `siegeSquad.engineIntent`. There is no pass after the intent list.

`Creep.shibMove` stops redirecting `memory.grouped` into `shibSquadMovement`. Boost walks stay `forceSolo` and already return before the engine.

## States

Stored on `leader.memory.sq`: `{ phase, since, why, shape, goal }`. `shape` is `pack` or `file`. A transition is one assignment plus `dbg('squad', { from, to, why, goal })`. The phase cannot change twice in a tick.

```
assemble → travel → exit-cross → reform → travel → … → engage
engage → retreat → exit-cross → regroup → travel
```

| From | To | Why |
| --- | --- | --- |
| assemble | travel | Wave committed (`isSquadCommitted`). Commit, recycle, and boost stay in the role. |
| travel | exit-cross | The next step leaves the room, or any member is on an edge or in another room along this goal. |
| exit-cross | reform | Every live member is in the arrival room and off the exit tile, or the straggler bound (40 ticks, existing `splitWaitDone`) has fired and the majority is already across. |
| reform | travel | The square has held for 2 ticks, or 15 ticks passed (`quadTravelMode`). On timeout, `shape` stays `file` until the next room. |
| travel | engage | Anchor room is `memory.destination` and edge depth ≥ 3. |
| engage | retreat | `incomingExceedsSurvival`, or `shouldRetreat`, using the current tower model (`canTankLiveTowers` / `incomingExceedsSurvival`). The engine does not recompute damage. |
| retreat | exit-cross | Same crossing rules. The goal exit is the one toward staging (else the colony), never the forward exit. |
| exit-cross | regroup | Arrival room is the staging room or home, members off the exit tile. |
| regroup | travel | `retreatLatch` is clear **and** the squad is ≥ 3 inland. Then `shape` is pack, or file if the 15-tick reform budget expired. |

`engage` does not step back through the destination exit. `mayLeaveTarget` stays the rule: inside the target, only `retreat` may take the exit. While any member is still outside the target, the phase is `exit-cross` with why `door-hold`: bodies inside step inland and hold, bodies outside walk to the shared exit. Nobody is pulled back out to meet a straggler.

Duos (`waitFor` 2, or a quad that has dropped below 3) are `shape: file` for the whole trip. The 2×2 mask is for four live creeps. Solos stay on `handleSolo` / `role.longbow.js` and never enter this module.

## Pathing

**Pack.** Anchor is the leader. Mask is the four tiles of the current facing (the existing `QUAD_OFFSETS` set). For each anchor cell, cost is 255 if any mask tile is a terrain wall or a blocking structure (road and container stay cheap; an enemy rampart is blocking; our rampart and public rampart are open). Otherwise cost is 5 if any mask tile is swamp, else 1. Foreign creeps are painted on a **copy** each tick (fatigued creep 255, moving creep ignored). Squad members are never painted. The cached matrix is terrain + structures only, keyed by room and facing, dropped when the structure count changes.

`PathFinder` runs from the anchor to the goal anchor. The goal in `travel` is the next exit tile on the shared route (`indexQuadRoute`), range 0. It is not `RoomPosition(25, 25, room)` at range 22. In `engage` the goal is the existing work tile or breach target, at the range the role already uses (`siegeCloseRange`). The path is cached on the heap until the goal, the room, or `shape` changes, or a step is rejected.

**File.** The mask is removed. The leader paths with a 1-tile matrix (wall and blocking structure 255, swamp 5, plain 1). Followers are ordered weapon/healer and each step onto the tile the body ahead is leaving. That is the whole snake. They do not each run PathFinder.

**Downgrade.** If the pack search is incomplete, or the next step's mask does not fit, `shape` becomes `file` and the phase stays `travel` (why `choke`). Returning to `pack` requires a fitting 2×2 step for 2 consecutive ticks, in one room, with nobody on an edge. One tick of "looks square" does not clear `file`.

**Step check.** Before `move(dir)`, the landing tile is looked up. Wall, blocking structure, or a fatigued foreign creep: do not call `move`. Hold, drop the cached path, and log the tile. `move` returning `OK` is not treated as proof the tile was open.

**Exit-cross plan**, per member, same helpers the harness already locks (`quadCrossMoves`, `inlandOffDoor`):

- In the arrival room, depth < 3: step inland, off the entry column.
- In the arrival room, depth ≥ 3: hold.
- On the exit tile: step across.
- Still in the near room: step toward the shared exit tile.

A body that is across does not step back to fetch a straggler. After 40 ticks the ones already across go to `reform` and the straggler repaths on its own.

**Facing.** One rotate, only in `engage` or `reform`, only when the whole squad is in the same room and off the edge, and only when it does not replace a required travel step. The rotate is the tick's single intent (existing `planPackedRotation` idea). Swamp and a split squad do not rotate.

**Corridor W0N1 → W0N4.** Home W0N1, north exit into W0N2 (2-wide, swamp on the exit), W0N3 has a west plains gap and an east swamp choke, target W0N4. Pack cost 1 vs 5 makes the plains gap the 2×2 path. The east choke is 1-wide, so the mask is 255 there and file is used only when the plains path itself is incomplete. Retreat back to W0N1 uses the same matrix, so it leaves W0N3 by the plains gap.

## Retreat

The role still decides. `incomingExceedsSurvival` and `shouldRetreat` set `memory.retreating`. `canTankLiveTowers` stays the engage check. The engine only reads the flag.

`retreatLatch` is unchanged: stay in retreat the whole time anyone is in the destination, and for 30 ticks after leaving, until health has recovered. While the latch is on:

- The goal room is `misc.stagingRoom`, else the colony.
- The exit used is the exit toward that room.
- A body that has entered the staging room is only allowed inland steps away from that door, until depth ≥ 3.
- A body still in the destination walks to that exit and crosses. It is not given a forward inland step.
- The phase cannot become `engage` or forward `travel` until the latch is clear and the squad is ≥ 3 inland in the safe room.

## What the four dojo failures are, and what changes

All four are on PR #84 at `59f81df9`.

**(1) Door-cross / reform-after-exit.** After W0N1 → W0N2 the quad is a 2×2 just inside the south door (around y=46–48) and then no `move` is issued.

`fileQuad` returns false, on purpose, once the group is off the exit and any of `shapeReady`, `allInland`, `clusterLoose`, or 5 ticks is true (`role.longbowSquad.js`, the block that clears `fileSince` and `return false`). That hands the tick to `leaderTransit`. The transit target for a room hop is `RoomPosition(25, 25, <this room>)` with range 22. From `(24, 46)` the Chebyshev distance to `(25, 25)` is 21, so `inRange` is true and `leaderTransit` returns without a `move`. Both writers believe the other one is moving the squad.

The travel goal becomes the **next** exit (north edge of W0N2, toward W0N3), range 0. A square at the landing is `reform`, and `reform → travel` always has a step toward that exit until the anchor is on it. Fatigue is the only silent tick. "In range of room center" is not a state.

**(2) Target-door-hold.** Leader sits at `W0N2 (24, 46)` while the logged phase flips `re-form` / `transit` every tick and the followers yo-yo.

`leaderTransit` clears `fileLine` and `reformTick` whenever `formationReady && !choke`, and logs `re-form`. The followers then walk (`getInPosition` one tick, exit or `lastPos` the next), `formationReady` becomes false, and the next tick logs file or transit. Separately, `inlandOffDoor` at depth 3 with the anchor one column off the exit (x=24 vs 25) returns a sideways step, which breaks the square, which the next tick "re-forms" by stepping back. Followers issue those steps themselves.

The phase is one field with a 2-tick hold before `reform` may become `travel`, and a 2-tick hold before `file` may become `pack`. Followers do not path. The column step, if it is still needed, is one formation intent inside `exit-cross`, then `travel` stays `travel`. `(24, 46)` is not a goal tile. At the **target** door the extra rule is `door-hold`: do not enter until the group is together, and do not step back out to collect them.

**(3) Second `creep.move` after `homeExit`.** `performRoleActions` runs `handleLeader` and then `homeExit`. `homeExit` checks `_movedThisTick`, but several leader paths return "I handled movement" without setting that flag (`leaderTransit` returns true on `homeExitDue` before anyone has moved, and returns false when `inRange`). `homeExit` then `shibMove`s. Where the first path did move, `homeExit` is a second engine `move`. Last write wins. The assert tweak that treats a wrapped `shibMove` as one intent does not remove the second call.

Delete `homeExit`. The intent list is final before the first `move`. Nothing in the role runs after `run`.

**(4) Retreat oscillates across the door.** `leaveDest` sets `siegeLeave` and `shibMove`s to staging at range 22, which walks onto the exit and crosses. Next tick that body is on the far edge. `fileQuad` / `inlandDir` treat the nearest edge as "step inland", which for a retreat landing points back at the destination, while a follower still runs `catchUpRoute` / `getInPosition` toward a leader who is inside the destination. The body crosses, steps back, crosses.

Retreat has one exit, the staging exit, for the whole latch. After a body is in the staging room its only legal steps are inland, away from that door, until depth ≥ 3. No follower has a path of its own, so nothing walks back through to rejoin a leader who has not left yet. The leader's plan sends that leader out.

## What is deleted when this is implemented

Movement writers, not combat:

- `role.longbowSquad.js`: `homeExit`, `leaderTransit`, `snakeQuadTransit`, `fileQuad`, `crossAsPair`, the move calls in `getInPosition`, `walkToShape`, `gatherBeforeDepart`, `retreatSquad`, `leaveDest`, `kiteFromMelee`, `holdForSquadEntry`, `recoverUnpackedQuad`, `rotatePackedQuad`. `handleLeader` / `handleFollower` keep target selection, `fireSquadCombat`, heal, boost, `holdForWave` commit / recycle, and then call the engine.
- `pathSquad.js`: `squadMove`, `Creep.shibSquadMovement`, `shibSquadKite`, `shibSquadStep`. Tower and breach matrices stay available for the engage goal; they are not a second mover.
- `pathPrototypes.js`: the `memory.grouped → shibSquadMovement` redirect.
- `pathKite.js`: the squad branch. A kite step is an engage intent from the engine, one direction, validated like any other step.
- `role.testSquad.js`: its `shibSquadMovement` call, pointed at the engine.

Kept as they are: `siegeSquad.js` loadout, slots, boost claim, `dojoFault`, `retreatLatch`, `quadCrossMoves`, `engineIntent`. Solo `role.longbow.js` and `handleSolo`. The boost pipeline from PR #84 (solo combat boosts, and non-combat boosts for upgraders, miners, haulers). Spawn queue and `waitFor` assembly. `dojoDebug.js`.

`noteDojoWatch` and the assert codes stay: `move-stuck`, `dir-wall`, `squad-far`, `squad-lag`, `squad-still`, `phase-flip`, `multi-move` (engine-level intents only), `path-incomplete`, `boost-recycle`, `transit-stall`. `dbg('move')` on every issued intent records path source (`pack`, `file`, `exit`, `hold`), direction, landing terrain, occupant, and the `move` result. Logging still runs only when `Memory.dojoDebug === true`.

## Size

| Piece | Estimate |
| --- | --- |
| `default/modules/squadEngine.js` | 800–1100 lines. State machine, mask matrix, path cache, exit plan, snake, one intent issuer, dojo lines. Pure helpers so the unit tests do not need `Game`. |
| `role.longbowSquad.js` | On the order of 1500–2500 lines of movement removed. Combat, heal, boost, and commit stay. The file remains large. |
| `pathSquad.js` | The mover (~400 lines) removed. Matrix helpers stay or move into the engine if nothing else calls them. |
| Tests, in the implementation change | A formation-path, choke, exit-cross, and single-intent harness, plus the existing `test/siege-squad-harness.js` pointed at the engine where it currently encodes `homeExit` / `fileQuad` behavior. |

The implementation diff should be roughly +1000 / −2000. It is not a paste of tigga or geir.

CPU: one matrix build per room per facing, reused until structures change; creep costs on a copy; one PathFinder per squad when the cache misses. Dojo logging stays off unless the flag is set.

## Out of scope for the implementation change

Solo siege pathing, boost and spawn, tower math, breach target choice, and combat actions. Those keep calling the functions they call today. The only new call is `squadEngine.run` from the grouped leader, and the deletion of the other squad movers.
