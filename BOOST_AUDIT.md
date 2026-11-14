# Boost pipeline audit

Choice: **B**. One module owns the claim record, whether a lab is locked for a boost, the fill priority, the 100-tick watchdog, the optional give-up, and claim expiry. Body generation, the offensive gate, and `Memory._boostHold` stay where they are. Those stages already did their job on the dojo run: the hold armed, the solo longbow spawned, and storage kept 8000 XZHO2 and 8000 XKHO2.

Tigga's and Geir's trees were not in this workspace or on the connected GitHub accounts, so nothing was copied from them. The haul order that remains (empty a wrong mineral, then fill from the largest pile, then energy) is the order this bot already used.

## Why not another local patch

#80 changed which lab `selectBoostLab` picks. #81 changed when `_boostHold` lets a body spawn. #82 moved `findLiveBoostTask` ahead of batteries and towers. The dojo still parked the creep. Each fix added a predicate next to the old one:

- `claimIsLive` (any id or name on the array) vs `labHasLiveBoostClaim` (the id or name still resolves) vs `claimExpired` (boostUntil, and only when the clean pass runs).
- Three haul functions (`findLiveBoostTask`, `findBoostLabFillTask`, `findBoostLabEnergyTask`) plus `candidateLabFill`, each with its own `getFreeCapacity(...) <= 0` check.
- `escalateStalledBoost` logged and returned the same lab when the mineral was in storage rather than in another lab.
- `creepHasPinnedMoveBoost` treated optional MOVE as required to leave, after `expectedBoostParts` had treated it as optional to start.

A fourth copy of the capacity check would have been the same pattern. The break is that no single place both fills the lab and is allowed to end the wait.

## Dojo root cause

Hubs (17,32) and (17,33) already held XLHO2 and XGHO2, so heal and tough claimed those labs and applied. XZHO2 and XKHO2 existed only in storage, so `selectBoostLab` correctly took the empty satellites (17,34) and (18,32).

An energy-only lab publishes mineral capacity as null (`storeCapacity` cleared, or the mineral key absent). `Store.getFreeCapacity(mineral)` is then null. Three checks treated that as full:

- `null <= 0` is true, so the haul loop skipped the satellite.
- `Math.min(amount, null)` is NaN, so a batched amount collapsed to 0.
- `destFree <= 0` dropped the delivery before `transfer`.

The official energy-only shape (storeCapacity 5000) reports 3000 free and the old haul would have run. The dojo satellites did not. Storage stayed at 8000 because nothing withdrew. At t607 the watchdog logged `boost XZHO2 still short after 100 ticks`, set `boostEscalated`, and left the claim on the same empty lab. Heal and tough were already on the body. MOVE and ranged are optional in `bodySiegeBoosts`, but once they were on `requestedBoosts` the creep would not finish. It sat on the cluster through t700.

`mineralSlot` now treats a null capacity on an open mineral channel as `LAB_MINERAL_CAPACITY` (3000). A lab that already holds a different mineral is still 0, and that mineral is emptied first. If `transfer` then returns `ERR_INVALID_TARGET`, the lab is latched with `boostReject` so lab tech does not retry the same assumed slot every tick. The give-up still releases an optional claim.

## Stages

### 1. Request — what to spawn

| Piece | Owner | Stored | Writes | Reads |
| --- | --- | --- | --- | --- |
| Body pins | `bodyMilitary` / `bodySiegeBoosts` | `creepInfo.neededBoosts` (`boost`, `boostPart`, `toughBoost`, `moveBoost`, `moveFactor`), `misc.boosts` | `pinToughBoost`, `pinAvailableHealBoost`, `checkForNeededMove` | `spawnOperations.generatedBodyMissingBoosts` (heal/tough only), `optionalBoostPenalty` (RA/MOVE scored, not gated) |
| Empire wait | `siegeReserve` | `Memory._boostHold` `{room, dest, tick, since, need}` | `publish`, `clearHold`, `noteMissingBoost` | `offensiveGate.siegeAbortReason` (`boostWaitState`), `labController.productionHeldForBoost`, terminal keep |
| Queue | `spawnQueue` / `spawnBuild` | spawn cache `waveNeededBoosts`, creep memory copied in `idleReuse` | `freezeWaitForWaveBody`, `preReserveBoostLab` | body generator, `tryToBoost` |

This layer is coherent. Required means heal and tough. Optional means ranged, move, and attack. The hold waits on warehouse stock, not on a lab being full. It is not folded into the claim module.

### 2. Lab selection and the claim record

| Piece | Owner now | Stored | Writes | Reads |
| --- | --- | --- | --- | --- |
| Which lab | `module.reactionPlan.selectBoostLab` | nothing (pure) | — | `prototype.creep.pickBoostLab`, `spawnBuild.preReserveBoostLab` |
| Take / join / bump | `module.reactionPlan.applyBoostClaim` | nothing (pure) | — | creep `claimBoostLab`, spawn pre-reserve |
| The record | **`module.boostClaim.writeClaim` / `release` / `clearClaim`** | lab memory: `neededBoost`, `amount`, `paused`, `requestors`, `preReservedFor`, `combat`, `boostUntil`, `requested`, `forceFill`, `boostEscalated`, `boostReject` | creep, spawn, clean, death sweep | lab tech haul, `isLocked`, creep `getEntryLab` |

Before this change, `writeBoostClaim` and `preReserveBoostLab` each assigned those fields, and `clearStaleBoostClaim` deleted a different subset. Spawn could leave `itemNeeded` set while the creep cleared it, or the reverse.

`paused` means the cook is stopped. `itemNeeded` is cleared when the claim is written so lab tech does not haul the boost mineral out as the wrong reagent.

### 3. Lab role (reaction vs boost)

| Piece | Owner | Stored | Conflict |
| --- | --- | --- | --- |
| Hub pair | `hubLabIdSet` / `LabManager.getLabHub` | geometry, `room.memory.labHub` | same geometry, two call sites |
| Reagent pair | `LabManager.syncReagentPair` | `itemNeeded`, `spinCap`, `room._labSpin` | used to call `clearStaleBoostClaim` on a lab it thought was free |
| Unboost lab | `markUnboostLab` | `mem.unboost` | `selectBoostLab` skips `unboost` |
| Boost lock | **`module.boostClaim.isLocked`** | the claim record | was `labHasLiveBoostClaim`, which stayed true for a creep that had already left |

`isLocked` is true only while a requestor is still in this room without `boostAttempt`, or a pre-reserved name is an egg (`Memory.creeps` but not `Game.creeps`). Reaction setup still lives in `labController`. It asks `isLocked` before it takes a lab back, and `clearClaim` when it does take one.

### 4. Fill

| Piece | Owner | What it does |
| --- | --- | --- |
| **`planHaul`** | `module.boostClaim` | One walk: empty a wrong mineral, else the shortest claim that can accept the mineral, else boost energy. `forceFill` sorts first. |
| `RoleLabTech.findLiveBoostTask` | lab tech | Turns that step into a withdraw/delivery using `pickBestSupplier` (storage, terminal, or another lab that is not itself claimed). |
| `candidateLabFill` / `allocateFillAmounts` / `executeDelivery` | lab tech | Use `mineralFree` so a null capacity does not zero the load or drop the delivery. |

Deleted: `findBoostLabEmptyTask`, `findBoostLabFillTask`, `findBoostLabEnergyTask`, `claimIsLive`, `boostFillNeed`, `boostRequestPriority`. They were a second scheduler with the null-capacity bug.

### 5. Applying the boost

| Field | Where | Meaning |
| --- | --- | --- |
| `memory.boosts.requestedBoosts` | creep, built by `buildBoostPlan` | What this body is still waiting on. Keyed by resource. |
| `memory.boosts.labs` | creep | Lab id per resource. |
| `memory.hasBoosted` | creep, on `boostCreep` OK | Resources already applied. |
| `memory.boostedFromLab` | creep | Which lab actually boosted that resource, so a shared lab is not released early. |
| `memory.boostAttempt` | `finishBoosting` | The creep may leave. Lab lock treats this as departed. |
| `memory.optionalBoostReleased` | give-up | MOVE is no longer required to finish. Heal and tough still are. |
| `memory.boosts.optionalUntil` | give-up | Deadline: 150 ticks after required boosts are on, capped by `TTL - 50`. |

`getEntryLab` still requires `requestors` to include this creep, so a cleaned lab is not reused by a stale id.

### 6. Watchdog

`escalateStalledBoost` calls `watchdog` after `BOOST_FILL_WAIT` (100).

- Another lab already holds the mineral: re-claim that lab (the #82 behavior that did nothing when the mineral was only in storage).
- Otherwise: set `forceFill` and haul. Log once: `hauling it into the lab`.
- Optional, required boosts already on, and `optionalUntil` has passed: drop the claim. A required resource never takes this branch.

### 7. Release and expiry

| Event | What happens |
| --- | --- |
| Body finishes one boost | `release`. Other owners stay. A wave with amount left keeps `paused` so the next body can join. |
| Optional give-up | `release(..., abandon)`. The lab is cleared even if mineral remains. Lab tech hauls that mineral out on the normal wrong-mineral path. |
| Creep dies | `cleanup` calls `forgetCreeps` with the name. Only claims that listed that name are touched. Unresolved requestor ids on those claims are dropped. The claim clears when nobody is left. |
| Creep has `boostAttempt` or has left the room with no `memory.boosts` | `sweep` clears the claim. An egg, or a creep still carrying `memory.boosts`, is kept. |
| No owners and `boostUntil` has passed | `cleanLabs` → `sweep({dropMissing, refresh})`. Same  pass as before, one implementation. |

## States that stranded a creep

1. **Open slot reported as full.** Satellite claim live, storage full, lab tech busy with anything else. The dojo case.
2. **Watchdog latch with no action.** `boostEscalated` suppressed the log for another 100 ticks and did not create a haul.
3. **Optional boost became required to leave.** `addAvailableOptionalBoosts` put MOVE and ranged on the plan. `creepHasPinnedMoveBoost` then refused `finishBoosting` until MOVE landed.
4. **Departed creep still locking the lab.** `requestors` held a live id after the creep left, and `cleanLabs` refreshed `boostUntil` forever. The next squad could not take the lab (`applyBoostClaim` denies a different mineral on a live claim).
5. **Leftover `paused` after a partial release.** Amount left and no owners used to keep the cook stopped until `boostUntil`. Abandon now clears it.

## What was left alone

`Memory._boostHold`, body pins, and the spawn gate are a different state machine. They decide whether a body exists. The claim module decides whether that body is still standing at a lab. Merging them would put empire logistics and a 10-lab walk in one place and would not have fixed the null capacity check.

## Dojo follow-up (real engine, head 4d405a34)

The null-capacity workaround was already in `mineralSlot`. The corridor run still failed for two other reasons.

Lab tech kept one task for the whole window: withdraw leftover XLHO2 from the heal hub into storage. The hub still held 1820, so the task stayed valid and `startNextBatch` never ran. `forceFill` sat on the XZHO2 satellite with nothing to assign it. A live mineral fill now replaces that task on the same tick, a hub that still holds the mineral for a live claim is not drained, and a haul that does not change tile or carry for 20 ticks is dropped.

The optional give-up logged once, then `addAvailableOptionalBoosts` put XKHO2 and XZHO2 back from `misc.boosts` and `neededBoosts.moveBoost`. The new XKHO2 claim was dropped the same tick (`waited` 0). XZHO2 was re-claimed every tick, so the longbow never left the boost procedure. `nextPlanAction` finishes the plan once optionals are released. MOVE is not requested again unless that part is marked required. `boostAttempt` is set and the squad can commit.

A waitFor-2 wave uses one lab in turn. The leader took XZHO2 and stayed on the adjacent tile (19,33). The follower kept the claim and sat at range 2, so pinned MOVE never landed and the 300-tick stall recycled the wave. The body that just boosted drops its share of the claim and steps off the pad. The next body waits at range 2 only while that pad is still in use. If the mineral is already in the room, the stall extends once. A second full wait, or a mineral that is not in the room, still recycles.

## Mixed bodies (corridor matrix)

A waitFor wave is not one body copied four times. `buildSiegeDuo` alternates a heal body and a weapon body. The wave plan used to be whatever the creep currently running `reserveWaveBoosts` carried. A healer has no WORK, and `resolveBoostType('longbowSquad', WORK)` returned null because only `siegeDuo` mapped WORK to dismantle. XZH2O was never a claim, so no lab was filled with it. `producingBoost` stayed on LHO2 for the whole hold: any fresh `_boostHold` froze the current cook, including when the unmet mineral was XZH2O. `planCoversExpectedBoosts` then threw away the heal/tough/move claims on the dismantle body, `tryToBoost` never set `memory.boosts`, and `holdBoostStall` sent that leader to the muster pad. Followers return immediately from `finishFormingWave`, so a pre-reserved lab never became a walk. A creep that spawned after the first claim was not on that claim.

`planWaveSupply` runs before the queue (`relaxHold` on a pull that nobody can ship) and again at each spawn. Heal and tough that are not in this room or another room refuse the queue and are cooked. Work, ranged, attack, and move that nobody has are recorded as optional on that creep (`misc.demotedBoosts`) and cooked (`_boostHold.produce`). A mineral another room holds stays required and is claimed anyway (`misc.shipBoosts`) so lab tech fills the lab when it arrives. `longbowSquad` WORK maps to dismantle. `buildWaveBoostPlan` unions every live mate, so the healer's tick still claims the dismantle body's XZH2O. Each spawn writes that creep's name onto the lab (`boostClaim`). An unboosted claim walks to the lab ahead of muster, renew, and the follower stay-put. After the boost, muster.

A dismantle wave was also freezing the first generated body. That body is the healer (`wantHealerBody` at 0,0), so waitFor 2 spawned two healers and a second spawn in the same tick copied it. Mixed loadouts are not frozen. The second spawn this tick calls the generator again, and `pendingAdds` counts the body just spawned so it is not also counted in `getSiegeDuoUnpaired` (`_eb === Game.time` is skipped there). `squadSlot` is `floor(waitFor / 2)` weapons and the rest healers.

`getEntryLab` required `requestors` to contain the creep id and deleted the map entry otherwise. Spawn only writes `preReservedFor` names, so the dismantler requested XZH2O and then lost the lab. A name on the reservation owns the claim, and `adoptClaim` adds the id. While `requestedBoosts` still has something that is not in `hasBoosted`, the squad role does nothing but boost and walk to that lab. `boostAttempt` does not cancel the walk. A forming recycle now logs `Recycling forming wave`. `countsAsForming` stays true if that creep is marked recycling, so `Unable to generate needed body` cannot unassign the op out from under the wave.

On the 24942f00 dojo trace the satellites were prefilled and the hubs were locked with `itemNeeded` LO/OH. `selectBoostLab` would not take those hubs, so XZH2O was parked on the XLHO2 satellite and the other claims cascaded onto the wrong minerals. `assignWaveLabs` keeps a lab that already holds the compound, then uses an empty satellite, then an empty hub. A dirty satellite whose mineral is another boost in the same wave is not used. In multi-tower the tech withdrew 1250 XLHO2 and still held that 1250 when the lab was back at 2000 nine ticks later. No second task delivered it. That refill is the harness restoring the prefill, not a bot transfer. `claimRejectsResource` still refuses a delivery of the wrong mineral into a lab under a live claim. A room with a short boost claim and no labTech queues the tech at hauler priority, ahead of the wave. After assemble, `tryToBoost` is the only move: the ready lab if one is ready, otherwise the next claim. Members boost as soon as they are alive. Standing on a lab that is not ready increments `boostNotReady` and logs every 25 ticks.

`finishFormingWave` then recycled that finished wave at 300 ticks. `memberHasRequiredSiegeBoosts` called `hasRequiredSiegeBoosts` when the mate had the method, and otherwise treated any leftover `neededBoosts` as incomplete. The pins stay on the creep after the boost lands, so a mate without the prototype method never looked ready, `requiredReady` stayed false, and the stall logged `Recycling forming wave`. `boostComplete` reads `hasBoosted` against the pins this body actually carries, then drops the pins it satisfied. The leader uses that for every mate. A wave that is complete, paired, and `live >= waitFor` commits on that tick. The stall recycles only members that are still missing a compound, and the log names the member and the compound. Parking a finished healer no longer clears `waitFor` on the weapons that stay.

`holdCookTarget` reads `_boostHold.produce` only. A hold that is just pulling a mineral still leaves the current cook alone. A mineral nobody can ship is on `produce`, and the lab controller switches to it (or its precursor) instead of staying on LHO2. Hubs that already hold a live boost claim are left alone.

A forming wave is not removed by a soft cancel (no intel, stale, not a threat, over the siege cap). `abortFormingTarget` keeps the target and logs `Keeping ... a wave is still forming.` A stall, body, or loss timeout still deletes it, and logs `Aborting forming wave` first. That is the W0N4 delete: high command, not a silent memory trim. `Unable to generate needed body` still only unassigns the spawn room, and it already returns when `hasUncommittedWaitForWave` is set.

The 6ac8a82e dojo got mixed duos into W0N4, then stuck them on the door. One body was on the W0N4 south edge and the other on the W0N3 north exit, and the snake re-formed across that tile. A committed pair now crosses one body per tick and both walk at least two tiles inland before any re-form. Press longbows (`assignment` `press:W0N3`) and harass longbows whose target is the room they are already in do not camp that exit, and any of them within range 4 of a squad creep yields. An idle body does the same. An uncommitted wave does not leave the home room. A four-creep dose that is larger than one lab (3000) keeps the claim and refills the next body that still needs that compound; a healer is not counted against a dismantle claim. `countsAsForming` stays true while `requestedBoosts` is still open, so the op is not unassigned out from under a wave whose `waitFor` was cleared.

On bf89d100 the pair crossed and re-formed, then sat on the door. A duo's `needsSquadFormation` is false, so the leader called `transitToOpTarget` at range 22 of 25,25, which is already true at the south edge, and no attack move was issued. In dest a room-denial duo now uses the same breach/advance path as a quad. The inland hold stops once both bodies are off the exit tile. A retreat sets `siegeLeave` and steps out one body at a time; it does not hop back in. A booster who is done steps off a lab a mate still needs, and the claim stays named for the next body that still has that part, with `forceFill` so the lab is refilled past one dose. Heal, work, and tough parts stay incomplete until that compound is in `hasBoosted`. After 300 ticks with no new boost, the bodies that are done launch and the rest are dropped. A defender room whose ranged chain is not covered queues dismantle or melee instead of leaving only a scout. A fresh `_boostHold` blocks `Unable to generate needed body` from unassigning the pad.

On ee84617e the duo left the door and dismantled ramparts, but a covered tower shared a band with extensions, so the nearest wall won and the spawn was never reached. Any tower now outranks those structures, and a blocked step chips the lowest-hits rampart that is toward the tower or the spawn. A wave already inside the room keeps its spawn assignment when the room looks "not combat ready". Three towers (`dump >= 1800`) queue a quad; a duo whose heal parts cannot cover that dump is `heal does not fit` and is not launched. A retreat heals in the adjacent room and crosses back in once every member is above the recovery threshold. The 150-tick form abort is gone. A boosted quad commits on a touching cluster within chebyshev 2 (the 19,32 / 19,33 / 19,34 / 20,34 blob), and one 300-tick clock is the only form recycle. `stocksOf` also reads `room.store` so a ranged hold is not stuck when the minerals are on that bag rather than only in storage.

On ad1e2737 the quads committed and left home, then one body crossed the W0N2 north exit and sat on the far tile while the other three re-formed a 2×2 that cannot fit a 2-wide swamp door. A quad now files through that door after 12 ticks. Bodies already across walk two tiles inland and hold. The rest follow, and the cluster re-forms only once all four are inland. A packed step that would enter a room farther from the target is dropped. Commit writes `launchTick`, and a sealed squad keeps the operation against a soft cancel. An orphan clears `destination` before it recycles, so it cannot follow a cached path out the west exit. `Memory._siegeQueueWhy[dest]` is the last reason `readyToQueue` or the room-denial spawn branch did or did not queue a wave.
