---
apply: always
---

# MyScreepsBot Context

**Base Organization:** Inspired by SlothBot[](https://github.com/shibdib/SlothBot)  
**Default branch in reference repo:** `dev`  
**Code location:** `default/` folder contains the runnable bot code

## Overview & Strategic Goals

**Primary objectives (in priority order):**

1. Reach **RCL 8** in rooms as quickly and safely as possible.
2. Maintain **strong, reliable defenses** (static + active).
3. Keep a **stable and resilient energy economy**.
4. Achieve **excellent CPU efficiency** and bucket management.
5. Field **effective duo and quad combat units** for both offense and defense.

The bot should be entirely autonomous while supporting optional flag-based guidance. It favors efficient small-unit
tactics (especially duos and quads) over large zerg-style armies.

## How to Use This Document with AI

When helping with this codebase:

- **CPU impact is the top priority.** Evaluate cost of every suggestion, especially in combat and hot paths.
- **Avoid overcomplicated systems** Overcomplication leads too difficult to diagnose edge case failures.
- **Prefer duo and quad compositions** for combat tasks unless the situation clearly requires larger forces.
- Reference existing patterns from the `roles/`, `modules/`, `operations/`, and `prototypes/` folders before inventing
  new systems.
- When multiple approaches are valid, recommend the one that best follows the priority order above.
- Be explicit about memory usage, squad coordination, and traffic management where relevant.
- Proactively suggest caching and PathFinder improvements.
- Limit use of the 2MB memory as it costs CPU
- **Default to the smallest change that fixes the stated problem.** Do not refactor, restructure, or "improve
  architecture" beyond the request unless the user asks or the current code is clearly blocking the fix.
- **Extend before you extract.** Prefer patching the existing role/module/prototype flow over creating new files, state
  machines, colony-level passes, or helper layers — especially for localized behavior (movement, towing, spawning
  tweaks).
- **Working simple code beats elegant complex code.** A direct 20–40 line solution in the file that already runs the
  behavior is usually better than spreading the same logic across several modules with caches, assignment passes, and
  timeout state — unless reuse or CPU clearly demands it.
- **Add complexity only with a concrete payoff:** less CPU, fewer edge-case failures, or real reuse in 2+ call sites.
  "Might be cleaner someday" is not enough.
- **Bug fixes are patches, not redesigns.** When something regresses, trace and fix the broken path first; resist
  rebuilding the subsystem unless the user wants a rewrite.

## Directory Structure

The bot follows the SlothBot layout:
default/ ├── main.js # Primary entry point ├── main.colony.js # Colony management (includes traffic management)
├── main.world.js # World-level operations ├── configs/ # Configuration files (including config.default.js)
├── roles/ # Individual creep role logic (many combat + economy roles)
├── modules/ # Shared modular functionality ├── operations/ # Higher-level operational logic ├── prototypes/ # Prototype
extensions └── misc/ # Miscellaneous utilities

**Key observations from SlothBot structure:**

- Heavy use of dedicated role files in `roles/`
- Separation of colony-level and world-level logic (`main.colony.js` / `main.world.js`)
- Existing combat roles include `role.siegeDuo.js`, `role.longbow.js`, `role.longbowSquad.js`, `role.attacker.js`,
  `role.defender.js`, etc.
- Quad combat code was noted as in-progress work in the original project.

## Architecture Overview

Hybrid **role + manager/operations** architecture:

- Creeps are primarily **role-driven** via `creep.memory.role`.
- Higher-level logic lives in `main.colony.js`, `main.world.js`, `operations/`, and `modules/`.
- `prototypes/` is used for extending built-in objects.
- Duo and quad squads have dedicated role support (`role.siegeDuo.js` and squad-style roles exist in the reference).
- Traffic management and sorted creep operations have been added to colony logic.

## Prioritization Framework

When designing or modifying features, evaluate in this order:

1. **CPU cost & bucket safety**
2. **Room / colony defense & survivability**
3. **Energy economy stability**
4. **RCL 8 progression speed**
5. **Code clarity and long-term maintainability**

Simplicity and maintainability matter, but they are **not** a license to reorganize working code. Favor readable, local
solutions; introduce new layers only when the problem is genuinely hard to reason about in place or when the user
requests a structural change.

## Key Systems

### Colony room roles

Owned rooms are classified in `module.colonyProfile.js` (HUD: CORE / FRNT / LNCH / OUTP). Geography is sticky for one
creep lifetime so a room does not flip every tick; capability (RCL, terminal, labs) is not. Override with
`colonyRoles(roomName, 'core'|'frontier'|'launch'|'outpost'|'auto')` or `room.memory.forceRole`.

These are **jobs**, not layout types. A launch room still mines and upgrades. A core still defends.

| Role         | Who gets it                                                                                                                                                   | Intent                                                              | Keep / logistics                                                                                                                         | Military                                     |
|--------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------|---------------------------------------------------------------------|------------------------------------------------------------------------------------------------------------------------------------------|----------------------------------------------|
| **Outpost**  | RCL &lt; 6                                                                                                                                                    | Growing room. Not a warehouse, not a combat pad.                    | Working stock only.                                                                                                                      | Last choice to spawn ops (penalty 4).        |
| **Frontier** | Convex-hull / leaf, or ≤3 hops from a hostile, or remote/intel pressure ≥ 15. Not chosen as a launch pad.                                                     | Border: see the enemy, feed remotes, do **not** hoard empire stock. | Operational boosts only. 1k bars. At ≥80% storage, evacuate surplus to the nearest core. Energy target ×1.15.                            | Prefer over core for spawning (penalty 1).   |
| **Launch**   | Thinned subset of RCL6+ rooms with terminal + labs. One pad per nearby hostile contact and per hot incapable outpost; neighbors of a pad are not also launch. | Combat door: waves spawn where the T3 is.                           | Combat T3 working stock 3k–10k. Other boosts operational. 1k bars (not a bar warehouse). Energy target ×1.25. Surplus still dumps to cores. | First choice to spawn ops (penalty 0).       |
| **Core**     | Interior: not hull, not launch, RCL ≥ 6.                                                                                                                      | Safe shelf: hold empire minerals/boosts, supply hungry rooms.       | Non-combat boosts at `BOOST_AMOUNT`. 10k of each compressed mineral (50k mineral-eq). Do not dump into other cores.                      | Spawn ops only if closer/better (penalty 3). |

**Market hub** is not a fifth role. It is a **job** on one room: `Memory._banker.marketHub`. Buy/sell orders, ally
segment publish, and credit logic live there so we do not bid against ourselves. Crossed-book buys are capped by
`Memory._banker.arbCycle` (`{tick, spent}`) and `ARB_CREDIT_RESERVE` / `ARB_CYCLE_CAP`. The hub **must be a core** when any
core exists (scored by energy, RCL, storage headroom, distance from hostiles). If the empire is all frontier, the hub
falls back to the best available room and that room temporarily gets warehouse keep.

**RCL funnel** is also a job, not a role: `Memory._funnelRoom`. One owned room below controller RCL 8 at a time is the empire energy
sink until that controller hits 8. Prefer a room that can receive (has a terminal). The job sticks until the controller is RCL 8 or the room can no longer take the energy. Spawn energy level does not keep it. Clearing the job stops that room's factory from unpacking batteries for the sink. A finished RCL 8 room keeps that hold while empire free liquid is negative and refills from its own harvest. While free liquid is below the reserve, the sink does not unpack batteries and holds upgrade spend at 1 WORK. Batteries stay at least the energy reserve divided by unpack yield, and never under 5000. A room with storage
or a terminal and under 50k liquid energy stays the sink even when a source pad is backed up or a miner is off the pad.
Above that pile, full pads still drop it. Near 90% of the CPU limit, or while the energy governor is off, that room keeps one upgrader. While that sink exists, each RCL8 upgrader stays 1 WORK. With no funnel, the governor on, the room at its raw target, and spare income positive, that same creep sizes WORK to spare income, capped at 15/tick. RCL7 still caps the controller link at 5 WORK while short and 12 while recovering. Cores donate
energy (batteries when the fee is steep). That room scales upgraders off inbound stock and holds remotes while an RCL 8
terminal exists. While any owned room is below RCL 8 and rolling CPU is above 80% of the limit, expansion holds the
next claim. Unused GCL may convert a 2-source own remote (score penalty vs greenfield).

**Pre-terminal support** is a job, not a role: `Memory._preTerm`. An owned room at RCL 1–6 with no working
terminal is sponsored by one nearby healthy RCL 7–8 parent (linear distance at most 8, a cached path at
most 10 crossings, not in `Memory._energyRecovery`, not under siege, not low on energy). That parent
spawns cross-room haulers into the young room's storage, containers, or workers, and boosted workers when
it holds surplus carry, build, and move compounds. Haulers and workers pause while `Memory._energyGov` is
off, rolling CPU is above 90% of the limit, or the bucket is under 5000. A pre-terminal room that is short
of its tower cap or a rampart gets longbows from that parent while hostiles or a decaying threat are up.
Haulers, workers, and those guards stop once the terminal is up, and `planFunnelEnergy` feeds the room
from there.

**How stock is supposed to move**

1. Frontier/outpost keep only what they are using. Extra bars and idle boosts load into the terminal and ship.
2. The funnel room (RCL &lt; 8) pulls empire energy next, ahead of core warehousing.
3. Hungry rooms (labs, launch T3, core keep) pull first among minerals — bars count as mineral supply and are planned
   before raw minerals.
4. Whatever energy is still extra goes to the **nearest core with space**, not only the market hub.
5. Cores fill each other via normal demand (keep), not via “everything piles in one room.”

`isFrontierRoom()` is a helper that is true for **frontier or launch** (anything on the border). Do not treat it as a
fifth role.

**Do we need more types?** No. Do not add `hub`, `warehouse`, `factory`, or `lab` as colony roles.

- Hub is a job on a core (above).
- Funnel is a job on one RCL&lt;8 room (`Memory._funnelRoom`).
- Warehouse **is** core.
- Combat pad **is** launch.
- Factory/commodity assignment is already per-room mineral (`commodityProduction`), not a geography role.
- Power processing and SK mining are room features, not empire roles. SK rooms
  are scored with normal remotes out to about 2 route hops (4000-energy sources,
  keeper tombstone credit, guard and haul cost, no reserver). RCL 7 keeps one
  and RCL 8 a second when CPU, bucket, and energy allow (`SK_MINING_MAX_ROOMS`
  is a ceiling). Power bank ops scale
  with RCL 8 origins (2–4). The squad is the fewest attackers (two healers each)
  that finish before decay at the stocked ATTACK/HEAL tier, capped by open tiles
  and 3. Banks past the highway sweep (8 rooms) under 2000 power are skipped.
  New banks are skipped while empire power is at the sink warehouse cap
  (`POWER_STOCK_TARGET`, 300k) and resume below half that. Surplus above keep is
  sold when `SELL_POWER`.
- Power operators (GPL): first eco sits on a **power spawn** and takes `OPERATE_POWER` before more are minted.
  Every room whose stationed eco has `OPERATE_POWER` holds empire power and runs `processPower` once it has liquid
  energy at the operating target (`usableEnergyState >= 2`). Unbuffed spawns do not process as a fallback while an
  `OPERATE_POWER` station exists. Then one operator per **launch** room (`OPERATE_SPAWN`).
  Extra existing ecos regen leftover rooms. Labs after spawn/power coverage. Factory only for an uncovered factory
  level.   Operators deposit ops at 90% carry (keep half) and stop `GENERATE_OPS`
  once the room holds 2000 and the creep is half full, so the terminal walk does
  not drop spawn, power, and source buffs. `OPERATE_TOWER` follows live
  `threatLevel`: 3 or higher always, 2 only when the invaders are not a
  low-risk cleanup (`waveIsLowRisk`). At 3 or higher the operator stops
  depositing ops, withdraws up to a 200 carry reserve, and does not spend
  200 on `OPERATE_POWER`. `OPERATE_SPAWN` still runs. Idle, threatened
  (level 2+), or under half hits, the operator stands on an owned rampart,
  preferring an interior tile off the wall line, roads, the spawn apron,
  and hostile range 3. A threatened renew paths around armed hostiles.

A fifth role would overlap these four and make keep/spawn/routing branch on two flags for the same room. If a room is
misbehaving, force its role or fix the keep/routing rules — do not invent a new type.

Code: `default/modules/module.colonyProfile.js`, keep in `termKeep.js`, hub pick in `termMarket.js`, routing in
`termTransfers.js`, spawn origin in `spawnOperations.js` (`COLONY_ASSIGN_PENALTY`).

### Economy & Harvesting

Stable source mining and hauling with good support for both local and remote operations. Focus on reliable energy flow
to spawns, towers, storage, and upgraders.

### RCL Progression

Prioritize upgrading once basic defense and economy are functional. Avoid over-building early structures.

### Spawning & Creep Management

Dynamic spawning driven by colony needs. Role-specific body compositions. A creep
that throws stays inside its own try/catch. After ten errors it parks for an
exponential cooldown (16, 32, 64, 128 ticks) and is retried; a clean tick forgets
the streak. Suicide or recycle happens only after four cooldowns still throw.

Before a spawn spends energy on a new body, it can hand the job to an idle creep of a compatible role. The body must match (live part counts and boosts, including tier) and `ticksToLive` must cover the plains trip plus time to work. Donors are haulers, remote haulers, remote harvesters, shuttles, drones, builders, wallers, and mineral harvesters. A colony hauler does not fill a remote haul: that body is sized from `yieldPerCPU`. A miner or remote hauler that still has a source assignment stays there, including the burst sleep between refills. A creep whose colony is in low power stays there too, unless it is already recycling. A recycling one can take a new job only when its part counts match the body that yield would spawn. Defense, squads, operations, upgraders, lab techs, and stationary harvesters are never taken. A 5-tick pause between loads is not idle; the creep has to have been idle for 25 ticks, or be on its way to recycle. The idle list lives on the heap and is updated from `idleFor` / `recycleCreep`, so a spawn request does not scan `Game.creeps`. `creep.memory._reuseTo` is set only while that creep still has to walk to the job room, then deleted. A remote that has shown 0 income, a lost reservation, or has been hostile or denied for 500 ticks stops spawning haulers and builders until it produces again. An active claim keeps one of each. Reservers stay when a reservation would restore income. Defenders stay while the room is hostile. Harvesters are unchanged. The timer is a heap row updated from the existing remote spawn pass.

Reservers, remote haulers, and remote builders are gated on a live remote harvester for the room (`remoteBudget.netHeldBlocksRole`, per-tick map from `energyTracker.liveRemoteHarvesterRooms`). `remoteCpu.unstaffedSpawnCount()` counts any non-miner remote spawn that still lands in an unstaffed room.

### Defense

Combination of tower focus, rampart planning, and active defensive creeps (`role.defender.js` style). Proper threat
response and safe mode usage. Live `threatLevel` still clears once hostiles are gone. Safe mode,
towers, and the waller priority read the decayed level: the last confirmed peak falls in a straight line to 0
over 200 ticks, and a new hostile snaps it back the same tick. Defender spawn does not. A lone unboosted
invader that one tower volley out-damages is left to the towers. An Invader in a room we do not own is
intel, or a sized remote patrol when that room is an active remote, not a defender queued at home.
A player on the exit is still a picket. The remote patrol is skipped when the hostile dies before the
walk plus a 50-tick spawn lead, and an existing patrol that already outguns the wave is reused. Players
and threat 3+ keep a squad. One small NPC invader is a solo longbow. A 2–3 invader group with a
healer is a duo even when the military gate is up; a solo flees that fight. Invader reservations still
stamp threat. Assigned remotes stamp even past linear 2. Live hostiles skip the empty-room
`invaderCheck` wait, leftover `invaderTTL` / cores still refresh intel so an empty look can resume,
and observers run `invaderCheck` on the observe tick. L0–1 Invader cores with no towers get an
attacker; L2+ or towers skip and the remote suspends. The patrol queues on the 5-tick remote pass. The local defender is not boosted; the neighbor rambo is. A player warning
next door keeps a home defender for 25 ticks, not the 200-tick tower line. Towers keep a 25-tick edge-dancer history and skip a border creep that keeps
stepping out, unless the volley kills them before they leave or they are on a structure. When several
hostiles are in the room, non-kill scores get ±10% noise and a target whose hits are falling stays
sticky for a few ticks, and stays sticky through that decay if the same hostile steps out and back.
A player whose healers top someone else first is remembered in `Memory._hf`,
and those full healers are focused. Towers above 650 energy sometimes split a short bait volley when
the current target is not losing hits. A kill shot skips the noise, the sticky target, and the bait.
Safe mode scores each tower's real falloff against the threats. While safe mode is up, rampart targets
rise by what half the surplus energy can repair, and the operating reserve is left alone. While hostiles
are in the room, ramparts record hits lost (`room.memory._rp`, sampled every 10 ticks). The hit snapshot
is kept while the decayed threat is still up, so a one-tick exit does not start a new baseline, and it
is dropped when that line reaches 0. Wallers then
prefer dug ramparts, weak tower coverage, and tiles by an exit, once the seal is above the safe floor.
A rampart that has lost more than 50k hits gets one extra rampart on a buildable tile closer to storage.
A nuke's blast is repaired to 10M on the impact tile and 5M within range 2, plus decay until impact
and a margin when nukes stack. Wallers are spawned toward those tiles before impact.

Defenders stand by threat, not by the nearest open rampart. Attack, ranged, heal, and dismantle
are scored with boosts, then by how close that hostile is to the rampart line and to spawns, storage,
and towers. Melee takes a range-1 rampart on the highest-scoring breach. Ranged takes the rampart
that covers the most threat inside range 3 and stays there instead of stepping off. They leave the
ramparts only when the room has none, or the contact is a low-risk cleanup. A heavy or boosted breach
that outguns local towers, defenders, and spawns asks the nearest healthy RCL 7–8 neighbor for one
boosted rambo. That neighbor is skipped while it is in energy recovery, already sending the creep,
under attack, or out of attack and heal boosts. A player on an exit, or just outside it where towers
cannot shoot, gets one fast picket; a swarm on that edge is left alone. An Invader outside the room
does not. A CLAIM creep within 5 tiles
of an open or breached controller activates safe mode while a charge is ready and the cooldown is
clear. A safe-walled controller does not.

### Combat (Duo & Quad)

Duo and quad units are preferred combat formations.

**Desired behavior:**

- Coordinated movement and formation logic
- Smart healing priority within squads
- Clear target selection and focus fire
- Ability to engage, kite, or disengage intelligently
- Shared squad memory or leader-based coordination
- CPU-efficient pathing (leverage existing traffic management patterns where possible)
- Support for both offensive and defensive squad usage

**roomDenial (RCL 7+):** one `longbowSquad`. Ramparts use `misc.loadout = 'dismantle'` (WORK+HEAL, XZH2O) unless
attack's boost tier is two above dismantle, in which case the loadout is `melee`. A room full of creeps stays
ranged. waitFor 2 vs 1–3 towers / waitFor 4 vs 4–6. Same 2×2 hop. RCL 6 stays ranged-only. Stocked XZHO2 is
required and the body is 10 MOVE. Healers spawn first and the wave does not leave until each weapon has a
healer adjacent. Unboosted longbows pressure dest remotes. Leftover `siegeDuo` creeps still run until they die.
Nuke hold is scouts; 1500 ticks before impact `beginNukeFollowUp` resets waves and the same close squad forms.
When the controller drops, queue a 2-source claim/rebuild instead of walking away.

Note: The reference repo already contains `role.siegeDuo.js` and squad-style roles. Quad work was listed as ongoing.

### CPU Optimization

Aggressive caching, traffic management (as seen in recent `main.colony.js` updates), and bucket-aware behavior. Minimize
expensive operations in frequently called code.

## Screeps Constraints & Gotchas

- Respect **CPU bucket** at all times — scale behavior accordingly.
- Keep **Memory** lean due to size limits.
- Prefer `PathFinder` + caching over repeated `moveTo()` in performance-sensitive areas.
- Code must handle creeps and structures dying at any moment.
- Limited globals in the Screeps sandbox.
- Room visuals have CPU cost — use intentionally.

## Coding Conventions

- **Roles**: Clear `role` in `creep.memory`. Dedicated files in `roles/`.
- **Managers / Operations**: Higher-level coordination lives in `operations/`, `modules/`, `main.colony.js`, and
  `main.world.js`.
- **Naming**: Descriptive and consistent with existing roles (e.g. `role.hauler.js`, `role.siegeDuo.js`).
- **Performance**: Cache aggressively. Leverage and extend existing traffic management patterns.
- **Memory**: Follow established patterns. Document new keys.
- **Combat squads**: Use shared memory or flags for coordination between members.

## Memory Schema (High-Level)

- `Memory.rooms[roomName]` — room state, sources, defense status, threats
- `INTEL[room].threatLevel` — live classification while hostiles are in the room. Clears on the
  existing invader check once they leave (unchanged for remotes, pathing, and the market).
- `INTEL[room]._tp` / `_tt` — peak level and the tick it was last confirmed. `readThreat` is
  that peak falling linearly to 0 over 200 ticks. Deleted when the line reaches 0.
- `room.memory._ed` / `_edT` — confirmed edge-dancer creep ids (comma-separated) and the tick that list was
  saved. The 25-tick presence bitmask stays on the room heap. Expired on the next hostile tick.
- `Memory._hf` — username → 0..1. Share of melee heals that player's healers put on someone else
  while they were full, instead of on themselves. Invaders are not stored. At 0.75 or above, towers
  add a flat bonus to that player's full healers when another hostile is in range 3.
- `room.memory._rp` — rampart id → `[hitsLost, tick, placed]`. Hits lost while hostiles are in the
  room. Drops of 300 or less (decay) and 1M or more (a nuke landing) are ignored. `placed` is 1
  after one inner rampart has been queued. Entries older than 20000 ticks are dropped. The hit
  snapshot itself stays on the room heap and is cleared when the hostiles leave.
- `room.memory._rambo` — `{from, tick}` of the last neighbor rambo request.
- `room.memory._picketOrder` — exit sweep `{room, x, y, home, hx, hy, until}` copied onto the picket.
- `creep.memory.picket` — that sweep while the creep is on it. `operation: 'rambo'` is the neighbor
  assist. `operation: 'picket'` is the fast exit body. `assignedRampart` is the threat-scored station.
- `room.memory.colonyProfile` — `{role, hull, hostileHops, pressure, launchEligible, forced, tick}`
- `room.memory.forceRole` — optional sticky override (`core`/`frontier`/`launch`/`outpost`)
- `Memory._banker.marketHub` — single market-desk room name (a core when any core exists)
- `Memory._funnelRoom` — single RCL&lt;8 energy-sink room (sticky until 8 or attack)
- `Memory._gclSink` / `room.memory.gclSink` — the funnel room while empire
  liquid energy is rich and the trend is not negative. Liquid is storage plus
  terminal raw, plus batteries at unpack yield (10). On around a 650k average,
  or under 50k storage free. The 300k hold does not keep the sink while the
  empire trend is negative. RCL8 is not a sink (15 energy/tick). A new claim
  becomes the sink once it is the funnel. `lowPower` is cleared on this room
  so a full sink still feeds the controller. The sink also stays off while
  `Memory._energyGov` is off.
  Intel `commodityUntil` is the tick a seen deposit decays.
- `Memory._energyGov` — `1` while discretionary empire drains are open. Deleted
  while shut. Free liquid is owned raw energy above each room's `rawEnergyTarget`,
  plus batteries at factory unpack yield (10 energy each, filling a local deficit
  before they count). An empire reserve of 5% of the summed raw targets (at least
  50k) comes off that sum. The flag turns on only after the pool reaches the
  on-band (another 5%, at least 50k) and turns off under the off-band (0, or half
  that gap when the energy-tracker trend is below −1 energy/tick). While off:
  funnel sends, the GCL sink, battery packing, commodity surplus burns, and new
  offensive launches pause. Defense, safe mode, evacuation, balance fills to a
  short room, and essential spawns keep running. A flip logs one line.
- `Memory._energyRecovery` — room name → `1` while that room is in named
  0-energy recovery. Deleted when no room is in it. Armed only when the
  room has a storage or a terminal. Enter when storage and terminal energy
  together are at or under 10k, or the spawn itself is under its 300 regen
  and that combined pile is under the 25k lab reserve. A spend grade of 0
  is not an enter: at RCL 8 that grade is still 90k–160k. A combined pile
  at or above 60k never enters, and it clears a latch that was already on.
  Exit once the pile reaches 50k. Do not wait for usable energy at
  `rawEnergyTarget` or for positive flow spare. A 5k rescue does not clear
  it. While on: unpack batteries, request a terminal rescue, do not pack,
  do not spawn non-essential military, the upgrader is the 1-WORK downgrade
  drip, and the room does not hire the burst extension hauler. Remote
  miners and haulers keep spawning when the room can still pay for them
  (spawn bank above regen, or combined energy at or above 10k). A
  spawn-level collapse only hauls miners already on a pad. A hauler counts
  toward that working set only when it can move one spawn load (300 energy)
  per trip; a 3C reboot body does not. While the latch is on and the spawn
  bank is under a quarter of capacity, the room is in spawn recovery.
  Starving rooms cap economy, remote, and utility bodies at
  `min(capacity, max(550, energyAvailable))` and never below the 300 reboot
  body. Lab techs and reservers wait. One affordable remote hauler is
  queued before any near-max extra. If the queue head stays unaffordable
  for 10 ticks and the bank is not rising, that body is rebuilt to fit.
  The hub and the lab tech may spend terminal energy down to a 1k fee
  reserve while the room is latched, storage is under 1k, or the spawn
  bank is short. Rescue sends go to the lowest liquid energy first, and a
  room at or above 20k does not take one while a poorer room is asking.
  Segment 30
  counts the rooms at `empire.energyRecovery` and `rooms.<R>.energyRecovery`.
- `room.memory.lowPower` — `1` while an RCL 8 room's storage and terminal are both near
  capacity. Enter: storage free under 100k and terminal free under 50k, energy at the
  operating target. Exit when either store opens past the next band (200k / 100k free),
  or energy drops below that target. The funnel room and the GCL sink never set it.
  Remote miners and haulers idle; the room does not replace that fleet or its shuttles.
- `Memory._campaign` — sticky war campaign `{user, sector, rooms[], phase, focus, started, reason}`. One
  user + highway 10×10 until that cell is clear. Diplomacy still ranks `WAR_TARGETS`; high command
  prosecutes this object. `reason`: `manual` / `holdSector` / `worthy` / `opportunistic`. `phase`:
  `strip` / `siege` / `occupy` / `claim` / `hold`. In-sector hostiles (`HOLD_SECTOR`) beat a far raid.
  Strip (and any `remoteDenial`) picks one pressure mode per enemy remote.
- `Memory._rpress` — remote pressure, keyed by the enemy remote. `{m, own, t, cd, sd, ek, rs}`.
  `m` is `k` claim, `d` decon, `r` raid, `c` camp. `own` is the enemy room that remote serves.
  `cd` is the tick a stronger defender keeps us out. `sd` / `ek` / `rs` are structures destroyed,
  enemy creeps killed, and reservations stripped. Capped at 16. The parent op mirrors the totals
  on `targetRooms[own].rp`. `console.campaign()` prints a line from this object.
- Segment 30 — Grafana / PandaScreeps stats JSON (`GRAFANA_STATS`, `module.grafana.js`). Numbers only;
  written every `GRAFANA_INTERVAL` ticks. Reserved: 0–3 intel, 69 path, 70 routes, 90 ally, 30 grafana,
  31 terminal transfers, 32 compact monitor (`GRAFANA_MONITOR_SEGMENT`). Ten active segments is the cap.
  Extra keys (write tick): `cpu.lowPower` (rooms in low-power mode), `rooms.<R>.lowPower`,
  `cpu.byModule.*`, `cpu.heap`, `cpu.globalAge`, `empire.roles.*` /
  `rooms.<R>.roles.*`, `rooms.<R>.spawnUtil` / `spawnQueue`, `rclPct` / `rclEta`,
  `rooms.<R>.minerals.*` / `empire.minerals.*`, `rooms.<R>.defense.*`, `repairBacklog`,
  `rooms.<R>.energySpend.*`, `empire.gclRate` / `gplRate`, `market.energyPrice` (history cache only),
  `empire.gclSink` / `empire.gclSinkEnergy`, `rooms.<R>.gclSink` / `gclSinkEnergy`
  (controller progress per tick, which is energy per tick below RCL8).
  `empire.energyGov` is 1 while discretionary drains are open. `empire.freeLiquid`
  is the pool after the reserve (can be negative). `empire.energyRecovery`
  is how many owned rooms are in named 0-energy recovery.
  `empire.liquidFreeFall` is 1 when that slide trips `empireCritical`.
  `cpu.pathing.*` is the per-tick average over the stats window: PathFinder.search
  CPU and call counts (the existing cpuWatch wrap, including roomCallback),
  plus integer counters for cache hits/misses, native findRoute calls, stuck
  repaths, live matrix clones, in-range arrivals, fixed-haul hits /
  invalidations (`hauledPathHits`, `hauledPathInvalidations`), and squad
  attack matrix builds (`towerMatrix`, `breachMatrix`). No extra getUsed.
  `cpu.remoteBudget`, `cpu.remoteCpu`, and `cpu.yieldPerCPU` are the fixed
  empire remote budget, the CPU of the remotes that fit, and the energy per
  CPU of the best remote that did not fit.
  `cpu.militaryBudget`, `cpu.militaryUsed`, and `cpu.militaryGated` are the
  15% military CPU budget, the rolling average of the military phase, and
  whether offensive, stronghold, and patrol escalation is held.
  `rooms.<R>.energySpend` also reports `link`, `factory`, `terminal`
  (send fee plus market energy/battery cargo), `boost`, `nuke`, `power`,
  `attrition` (spawn cost a body did not live to amortize), and `renewal`.
  `empire.energySpend` is the sum. `empire.offensiveGatedRooms` is how many
  owned rooms are below the offensive energy or rampart gate.
  `empire.denialBackoff` and `combat.denialBackoff` are the no-wave siege
  cooldown. Combat targets include `routeLosses` and `backoff`.
  Further: `events.*`, `rooms.<R>.alerts` / `empire.alerts`, hostiles, combat target
  progress/assigned/losses, expansion, labs/factory/power, terminal queues,
  remotes reserved/haulerUtil, `remotes.<room>.cpu` / `.energy` /
  `.energyPerCpu` (creep CPU, net of amortized spawn, over a long window),
  `remotes.<room>.estNet` / `.estCpu` / `.estEpc` (pre-harvest estimate,
  blended with the live window as it fills),
  `trade.*`, `allies.*`, `requests.*`, `market.book` /
  `dealsToday` / `prices` (cached history). Player and resource keys sanitized to `[A-Za-z0-9_]`.
  Lifetime trade totals live in `Memory._grafana` (last transactionId + counters).
  Zero mineral and role counts are omitted, and `market.book` keeps the 12
  largest orders per side, so 25 rooms plus remotes, combat targets, and trade
  stay under the 99KB segment. `rooms.<R>.labs` adds `reaction` (string),
  `boosts` (compound counts), and `deficit`. `empire.boostsMissing` /
  `boostsShort` count the eight critical T3 boosts at zero and under 1000.
  `rooms.<R>.factory` adds `product` (string), `cooldown`, and `state`
  (0 idle, 1 cooldown, 2 ready). `rooms.<R>.nuker` is
  `{ready, ghodium, energy, cooldown}` and `rooms.<R>.powerSpawn` is
  `{power, energy, processing}`. `events.creepsLostByRole` /
  `creepsLostByRoom` and `rooms.<R>.creepsLost` cover the stats window and
  reset with it.
- Segment 31 — JSON array of terminal transfers since the last stats write (`GRAFANA_TRANSFER_SEGMENT`, default 31).
  Newest 200 from
  `Game.market.incomingTransactions` / `outgoingTransactions`, also capped at 100KB.
  Each entry:
  `{t, dir:"in"|"out", player, resource, amount, from, to, order:0|1, desc, fee}`.
  `fee` is the terminal energy from `Game.market.calcTransactionCost` (or `tx.fee` when the row already has it).
  Same tick and transactionId cursors as the segment 30 trade totals.
- Segment 32 — compact health JSON (`module.monitor.js`, `v` always `"m32"`), written from
  `module.grafana.publishMonitor` on the segment 30 tick. `segments.pinActive()` keeps it
  in the active set. `noEnergy` is storage+terminal energy under 35% of `rawEnergyTarget`
  while `energyState < 2` (not `energyState === 0` alone). Unhealthy rooms include `est`
  and `need`. Remote `src` active counts on-site `remoteHarvester` creeps by
  `memory.other.source`; `haul` counts haulers by `memory.other.remoteRoom`. `lastSp` is
  omitted until a spawn has been seen busy. RCL8 does not raise `noUpgrader` while
  `energyState <= 1` (that upgrader is not fast-tracked). Payload stays under 9KB.
  `sg` is the siege flight recorder, one object per destination (at most 8). Omitted
  when empty. Fields, all optional: `op`, `formed` / `formedT` (wave committed),
  `launch` (tick the squad left the form room), `arrive` / `ttl` (first tick in the
  destination, and TTL then), `boost` (weakest tier on the wave: `h1t3m0r3` is LO
  heal, XGHO2 tough, plain move, XKHO2 ranged; letters `h t m a r w`, digit 0–3),
  `hps` / `inc` (squad heal and tower damage at the leader's tile), `dmg` (damage
  dealt, from the room event log), `idle` (`forming`, `renew`, `boostWait`,
  `moveBlocked`, `cannotTank`), `dead` (up to 4 `room:x,y`), `deadN`, `fail` /
  `failN` (last body-generation reason, e.g. `no heal boost in E37S16`),
  `abort` (`losses`, `stall`, or `body` once the op is dropped or downgraded). Death
  lists and idle counts are dropped before room health if the JSON would pass 9KB.
  `emp` is the empire snapshot: `raw` (storage+terminal energy), `bat`, `gov`
  (`1` while `Memory._energyGov` is on, or `.on` when that flag is an object),
  `trend` when the tracker has one, `rec` (rooms in `Memory._energyRecovery`,
  via `energyGovernor.recoveryCount` when that module is loaded), `t3` (non-zero critical boosts, rounded),
  `ops`, and `bh` (boost hold). Dropped only for the emergency stub.
  `pi` is at most three enemies from `Memory._pi`: `u` (12 chars), `h` hate,
  `n` rooms, `e` energy in thousands, `b` recent boost sightings, `x` rooms
  we keep failing to crack. Omitted when empty. Dropped before `emp` if the
  JSON has to shrink. The block stays under 200 bytes.
- `Memory._slog` — the same siege rows, so a global reset does not wipe the last
  reason. Updated when the reason, a wave, a launch, an arrival, or a death
  changes, and on the segment 32 write. Idle ticks and damage stay on the heap
  between those writes. Not a combat decision.
- `Memory.noClaim` — room-name array; manual `abandonRoom` / abandon flag. Expansion will not auto-claim these. Remove
  flag or delete the entry to allow reclaim. Manual claim flags still work.
- `Memory._remoteBudget` — empire remote CPU pick, refreshed about every 1000
  ticks: `{tick, budget, used, yieldPerCPU, rooms[], closed, low}`. `rooms` is the
  set that fit. `yieldPerCPU` sizes harvesters and the extra price on a second
  hauler. `closed` blocks new remotes until the next pass. `low` is 1 when
  the bucket was under 7000, and the share drops from 0.35 to 0.2. Exit-neighbor
  and keeper rooms use the same estimate and floor as every other remote.
  `Memory._cpuDrop` and `room.memory.cpuOverage` are still the
  reactive backstop.
- `Memory._netPark` — remote rooms parked for a negative net or energy-per-CPU
  floor over the 1500-tick sample (`{probe, reset, floor, reason}`). Net is harvest in
  minus spawn, haul, and defense. A room comes back only when a later full
  sample is at or above 2 energy per tick, or blended energy per CPU at 2.0.
  Exit-neighbor and keeper rooms use the same park as every other remote.
  A parked keeper room does not queue an SKAttacker; the guard is admission of
  an economic remote. `reason` is `floor` or `staff` (staffing never reached
  first harvest). `dropUnchosen` writes a floor hold once and does not extend
  an existing floor probe.
- `Memory._skLife` — keeper remote state machine next to `_netPark`:
  `{state, staffingSince, firstHarvestTick, windowStart, parkReason, guard}`.
  States: `candidate` → `staffing` (guard + miners + haulers together) →
  `measured` → `kept` | `parked`. The budget window starts at
  `firstHarvestTick` (first tick a harvester works a source with the guard
  on site). Published per SK room on seg30 (`skState`, `staffingSince`,
  `firstHarvestTick`, `parkReason`, `guard`) and seg33 digest bits.
- `Memory._commodityPause` — commodity rooms paused for a rising loss count or
  a negative net return. They stay paused until losses are quiet and, when a
  net is known, that net is at or above the same restore line.
- Military CPU — `CPU_TASK_LIMITS.military` is 15% of `Game.cpu.limit` and is
  read by `militaryBudget`. A 25-tick average of the military phase and a cap
  of 16 `longbowSquad` creeps live on the heap (not Memory). Below bucket 7000,
  above 95% of the CPU limit, or over that budget, new offensive / stronghold /
  patrol waves stay duos (or are not queued). A stronghold does not queue
  another wave while a committed group for that target is still alive. Owned
  rooms under attack still spawn defenders.
- `creep.memory` — role, target, squad info, working state, traffic data
- `creep.memory._faultRetire` — set when a creep is being recycled after repeated
  faults. Cleared if that recycle cannot run and the creep is suicided instead.
- `creep.memory._reuseTo` — room name set when an idle creep is given a spawn
  job in another room. Deleted on arrival. Heap would lose it on a global reset.
- `creep.memory._noUnboost` — retiring combat creep skipped unboost (under attack,
  TTL, or no free lab). Recycle does not retry the walk every tick.
- Lab structure memory (`_structureMemory[id]`): `boostUntil` is the tick a
  boost reservation expires. A live `preReservedFor` or requestor refreshes it.
  `combat` is 1 for a combat claim. A combat claim may replace a civilian
  reservation only after `boostUntil`, and it does not clear a live wave's
  `neededBoost` / `preReservedFor`. `unboost` is 1 on the output lab kept for
  `unboostCreep` when the room has 10 labs. `spinCap` is the reagent fill cap
  while a slow reaction is rotating input pairs. The pair choice itself is
  heap (`room._labSpin`); a global reset reads `itemNeeded` and falls back to
  the anchor hub.
- `creep.memory.idleMil` — tick a military creep was parked for reuse. Boosts stay
  on the body. Cleared when a combat spawn claims it. Not used for economy roles.
- `Memory._idleMil` — names of those parked military creeps (cap 8).
- `Memory.targetRooms[room].stick` — `{id, x, y, tx, ty, hot}` the structure a
  quad is dismantling and the flush 2×2 beside it (`tx`,`ty` is the work-tile
  anchor). Kept until that structure dies, a fizzle clears it, or `hot` (the
  tick incoming on the tile first beat heal) is 10 ticks old. `workTile` is
  that flush tile while the stick is set.
- `Memory.targetRooms[room].esc` / `escAt` / `escSeen` — wave escalation level for
  that target, the tick it last decayed, and the tick it last stepped up. Shared
  by every source room. `INTEL[room].esc` / `escAt` keep it after the op ends.
  One level decays every 1500 ticks.
- `Memory.targetRooms[room].routeLosses` — creeps that died on a room-denial or
  stronghold before a wave was recorded in the destination. Eight with zero
  waves aborts the op.
- `Memory.targetRooms[room].launchTick` — tick a room-denial or stronghold
  squad left its form room. Set once. With `waves` / `lastWave`, it means the
  siege launched and the stall abort does not apply.
- `Memory.targetRooms[room].bodyFails` — how many times siege body generation
  failed for that destination. Copied from the flight recorder when high
  command checks the op. Twenty with no launch aborts it.
- `Memory._boostHold` — the one staging room pulling a siege wave's T3
  `{room, dest, tick, since, need}`. `need` is mineral amounts (a duo is half of the
  4-body wave). The wave is queued only when that room holds them. A second
  destination waits while the hold is fresh. The tick is extended while the
  pad is still short, so the hold does not expire on the stall check. `since`
  is the tick a missing heal or tough boost started this wait and does not
  move. That miss does not increment `bodyFails` while another room holds
  the mineral. The spawn stays assigned so the terminal can deliver. An
  owned room that already holds a wave and is within 6 linear rooms becomes
  the spawn instead. The op aborts (`body`) when `since` is 3000 ticks old
  and the pad is still short. A miss while the empire has none still counts
  toward the 20-failure body abort. A pad that has received the boost does
  not abort on the stale miss count. Other staging rooms, and a launch pad
  short of combat T3 during a live siege,
  still pull one wave from the hub even when the hub is under the global
  combat setpoint. Cleared when the siege aborts for a reason other than
  waiting on stock the empire can already ship. `getRoomKeepAmount` raises
  that room's keep so the terminal pulls.
  A fresh hold is the fast lane that may send combat T3 below a launch room's
  working stock. It is not the only lane: surplus above the 3k–10k working
  stock is exportable anyway. The staging room (hold room, or a room-denial /
  stronghold `assignedRoom`) also keeps that two-wave stock when it is not a launch pad.
  While any staging or launch room is in a wave or short of that wave's combat
  boosts, market sales keep the chain feedstock (`G`, `O`, `H`, `L`, `K`, `Z`,
  `X`, and the intermediates) even after the empire total passes one wave.
  Factories do not compress those minerals into bars or commodities while a
  live reaction, the assigned lab plan, or that hold still needs them, and
  the commodity room picks the recipe up again once the demand is gone.
  Nuker ghodium is a 1000-unit cook after combat T3 and before a ghodium melt
  or an optional T3, when a nuker is short and energy and the G reagents are safe.
- `room.memory._labAssign` — compound the empire reaction governor last gave
  this lab room. One room, one compound. Logged when it changes.
- `room.memory.labProductionWaiting` — `{boost, since, until}` while a chosen
  cook is waiting on reagents. `itemNeeded` is written before those reagents
  are in the room. The target is not flipped until `until` (one terminal
  send, 20 ticks unless `TERMINAL_COOLDOWN` is set). Cleared when the inputs
  arrive or a different cook starts.
- `INTEL[room].denialUntil` / `denialStep` / `denialWhy` — tick the no-wave
  abort may be retried, the delay used last time (1500, then double, cap
  24000), and why (`losses`, `stall` = no launch in 3000 ticks, `body` = 20
  body-generation failures). Cleared when a wave lands.
  `Memory._denial[room]` is `{u, l, w, s}` for the same cooldown so segment 30
  does not walk intel. A room-denial stall with an unowned neighbor becomes
  `remoteDenial` instead of deleting the op. The waiting incomplete wave
  recycles.
- `INTEL[room].invaderCoreLevel` — invader core level while the core is up.
  L0–L2 squads stay a duo for two waves. L3 does not promote. L4+ keeps the
  tower duo/quad and stops at four waves.
- `creep.memory._ec` / `_eb` / `_el` — body energy, the tick it was spawned,
  and the life that cost amortizes over. `_el` is `CREEP_CLAIM_LIFE_TIME`
  (600) on a CLAIM body; other bodies omit it and the write-off uses
  `CREEP_LIFE_TIME` (1500). On death the unlived share is an `attrition`
  energy expense. `memory.recycling` writes off nothing. Omitted when the
  cost is 0. `_eb` also picks the newer colony hauler when two are alive.
- `creep.memory.tender` — `1` on that newer hauler while it is the burst
  body refilling a drained spawn bank. Cleared when it is the only hauler.
  Once the bank is no longer lagging, that body recycles. A renew does not
  swap which one leaves, because the age is `_eb`.
- Creep heap `fillQ` / `fillG` — ordered structure ids for the extension
  pocket a hauler is filling, and the left/right group stamp. The head is
  dropped when it is full, gone, or covered by the hub manager. A global
  reset rebuilds the pocket. Those keys land on creep memory only when the
  creep heap is missing.
- `INTEL[room].safeModeCooldown` — absolute tick when that controller can safe
  mode again. `storageEnergy` / `terminalEnergy` are 0 when the structure is
  empty; the key is omitted when the structure is absent.
- `INTEL[room].easeC` / `easeV` — cost to crack versus stored-energy value for
  an enemy room. Written on the light scan and again when heavy intel refreshes
  ramparts. Target selection does not read them yet. `towerEnergy` is the sum
  of tower energy from the same tower walk. `breach` / `breachAt` are wall plus
  rampart hits two tiles in from the chosen exit, and only when that search
  finished inside its CPU budget. `rampartMinHP` is the weakest rampart from
  the heavy pass. `boostedDefense` is 1–3 for the owner's combat creeps.
  `defSeen` counts distinct defense sightings, capped at 15. `raidAt` is the
  tick an armed creep who does not own the room was there. Owner room-count
  and GCL floor stay on `Memory._pi` (`n`, `g`). Terminal minerals stay on
  `Memory._pi[user].sm[room].stk`.
- Intel freshness is one stamp per pass, not a tick on every key.
  `lastObservation` is every visit (safe mode, power). `microUpdate` is the
  light scan (towers, tower energy, RCL, spawns, stores, ease, defenders).
  `cached` is heavy (minerals, ramparts, tower positions). `attackAt` is the
  exit and its tower damage. `breachAt`, `armedHostile`, and `raidAt` are the
  ticks for those fields. A portal's `until` is the absolute decay tick. Older
  portal rows still store relative `ticks` and age from `microUpdate`.
- `Memory._pi` — per-player intel, at most 8 users. Refreshed on the intel
  light scan and on war-target rebuild, not every tick. `h` hate 0..100
  (attacks, kills, remote harassment; −1 per 3000 quiet ticks), `k` kills,
  `r` remote hits, `n` owned rooms, `g` GCL floor (rooms seen), `rcl`
  highest-first controller digits, `e` stored energy in thousands, `eco`
  sources×level, `b` boosted creeps recently seen, `lab` / `stk` / `term`
  from rooms actually looked at. `sm[room]` is safe mode (`c` charges, `d`
  cooldown-until, `u` last use) for at most 6 rooms. `x[room]` is struggle
  history for at most 4 rooms: `f` failures, `l` losses, `a` aborts, `y`
  reason (`b` body, `s` stall, `l` losses, `w` waves, `c` casualties), plus
  the charges, cooldown, and rampart millions at that failure. Two failures
  keep the room out of the war list until T3 heal and tough are stocked, a
  safe-mode charge is spent, or median ramparts drop by 30%. Quiet records
  drop after 100k ticks.
- `Memory._px` — the same struggle row for a room with no player (invader
  strongholds). At most 8, dropped after 50k ticks.
- `INTEL[room].nukeWatch` — one incoming nuke `{id, land, hits0, n0, hits, n, seen}`.
  `Memory._nukeFix[player] = 1` once ramparts under that nuke were reinforced.
- `creep.memory.squadBreach` — id of the wall or rampart a squad path is
  waiting to break. Cleared when the step is open. Tower and breach cost
  grids live on the heap, not in Memory. The attack overlay cache key includes
  an HPS band (`|h0`..`|h8`, 400 heal each) so a T3 quad and a weak remnant
  do not share a tower-cost grid.
- `Memory._quadFace` — set to `1` to say and draw a packed quad's facing
  (`cw` / `ccw` / `flip` / `face` / `back` / `pad`). Not a combat decision.
  The last inland square used to reform after an unpack is on the heap.
- `Memory._cpuDrop` — `{roomName: {until, since}}` far remotes dropped for poor
  energy per CPU. Spawn skips them and haulers/miners recycle. A full bucket
  (≥9000) clears the map immediately. Holds do not extend past `2 * HOLD_TICKS`
  from `since`. Legacy `{roomName: untilTick}` entries have no `since` and are
  dropped on the next refresh. Not the manual `avoidRemotes` list.
- Haul paths — `global._haulPaths` only (packed `dirs~origin~rooms~hash` lifted
  off `Memory._haul`). A leftover `Memory._haul` is copied once and deleted.
  A global reset rebuilds a path when CPU headroom allows. Invalid when the
  route's road/rampart/wall hash changes, or a keeper, stronghold, or hostile
  shows up, or the hauler is stuck. Capped at 48.
- Memory stringify — `tryInitSameMemory` keeps the parsed object on the heap.
  Hot ticks (CPU above 85% of the limit) delete `RawMemory._parsed` so the
  driver does not stringify that tick. A save still runs at least every 5
  ticks, and on cold ticks, bucket under 2000, pixel generation, CPU cooldown,
  and the segment 30 stats tick. A global reset in a skipped gap reloads the
  last saved string. Null fields on `room.memory.plan` are dropped; the layer
  objects stay. Segments 30–32 are not part of this.
- `room.memory.breachEvac` — tick a breach evacuation started. Set when a
  player is on a damaged spawn, storage, or terminal and the room has no
  safe-mode charge, or when a nuke inside 1500 ticks will crack one of
  those structures. Cleared when safe mode is up (player breach), the nuke
  is tanked or gone, or the contact has been quiet for 150 ticks.
- `room.memory._brCreep` / `creep.memory.breachLoad` — the carry creep
  loading storage onto the terminal while `breachEvac` is set and no hub
  manager is alive. The hub manager does that load itself when it is up.
- `room.memory._crc` — remote name → tick. Set when a contested-remote
  `longbowSquad` (`operation: 'contestRemote'`) recycles or the contest
  aborts on casualties. That colony does not queue another body for the
  remote until the tick. 1500 ticks. Expired entries are deleted.
- `room.memory._smCreep` / `creep.memory.safeModeJob` — one carry creep is
  walking ghodium to the controller until `safeModeAvailable` is 2.
  `creep.memory.safemodeCheck` is set with the job so the one-tick remote
  hauler attempt does not start a second withdraw.
- `INTEL[room]._dm` — defender model for a room a siege squad is fighting.
  One comma string: samples, focus scores (low hp, closest, healer, last,
  spread, alternate), rampart repair per tick and the rampart x/y, defender
  attack/heal share and range, melee and ranged dps, tower shot-vs-repair
  share, energy drain, and the tick. Written when it first becomes usable
  and about every 100 ticks. Ignored and deleted after 8000 ticks. The same
  string is kept on `Memory.targetRooms[room]._dm` while that op exists.
  No row, or fewer than 6 agreeing samples, leaves the raw tower dump in
  place. Heap holds the live averages between writes.
- `Memory._twr` — compact tower habits `{p:{player:"closest,last,healers,hold,n"}, r:{room:same}}`.
  Integers are 0–100 except `n` (samples, max 99). `hold` near 0 means they
  stop shooting to heal a damaged defender. Heap keeps the live averages,
  the last shot id, and the rampart-defender heatmap (not written here).
  Capped at 6 players and 8 rooms. Flushed every 100 ticks.
- Creep names — `{rolePrefix}{rcl}{100-999}` (unique 3-char role codes in `ROLE_NAME_PREFIX`; not operation). Collision
  retry in `generateCreepName`.
- Squad/memory coordination for duos and quads
- Global configuration via `configs/`

(Expand with exact keys as the implementation is explored.)

## Build / Deployment Notes

- Code in the `default/` folder is what gets uploaded to Screeps.
- Original project uses **Grunt** (`Gruntfile.js`) for automated uploads (recommended workflow).
- Configuration is handled via `config.default.js` (copy and customize).
- Local development uses Docker + Steamless client setup.

## Seasonal Specific information

Active season for upcoming seasonal-shard work: **Season 11**. Treat this section as the source of truth when adding or
gating season-only code. Persistent-world / MMO assumptions (market, portals, GCL-scaled CPU) do **not** apply on this
shard.

### Season 11 — Thorium Reactors (Season 5 rules + uneven map)

Season 11 reuses **Season 5** mechanics with one map change: Thorium is **not** evenly distributed. Density increases
toward the **upper (north) part of the world**. Deposits also contain **less material than Season 5**.

**Win condition:** deliver Thorium to sector-center Reactors and keep them claimed and continuously fed. Highest score
wins.

#### Environment (all seasons, including 11)

| Constraint                               | Effect on the bot                                                    |
|------------------------------------------|----------------------------------------------------------------------|
| Constant **100 CPU**                     | No GCL CPU scaling. Bucket still matters; do not assume "unlimited." |
| **Market disabled**                      | No NPC/player orders. Energy and minerals must be produced or taken. |
| Terminals send **only to own terminals** | Own-network logistics still work; no trading with others.            |
| **No portals** (Season 11)               | Single shard. No intershard movement or portal scouting.             |

#### Thorium (`RESOURCE_THORIUM`)

- Finite mineral. **Does not regenerate.** Once a room's deposit is mined out, it is gone.
- Present in controller rooms (Season 5 layout); Season 11 amounts are lower and **skewed north**.
- Harvest like a mineral (extractor + WORK). Do not assume mineral regen timers apply.

**Tile hazard — accelerated decay / aging**

Anything on the same tile as Thorium ages/decays faster. Thorium counts whether it is in a **creep carry**, a
**structure store**, or **dropped**. Multiplier:

```
decayBonus = Math.floor(Math.log10(totalThoriumOnTile))
```

Applies to **creep TTL** and decay of **roads** and **containers** on that tile.

| Thorium on tile | Extra decay/aging per tick |
|----------------:|---------------------------:|
|             0–9 |                          0 |
|           10–99 |                         +1 |
|         100–999 |                         +2 |
|     1,000–9,999 |                         +3 |
|   10,000–99,999 |                         +4 |

Do not park loaded Thorium haulers on roads/containers. Avoid storing large Thorium piles in containers. Prefer
storage/terminal/reactor, then keep the carry moving.

#### Reactors (sector center)

- One Reactor in the **center room of each game sector**.
- Claim with any creep that has a **CLAIM** body part. Ownership can flip at any time.
- A claimed Reactor consumes **1 Thorium per tick** and scores for its owner.
- Score per tick while operating:

```
points = 1 + Math.floor(Math.log10(ticksOfContinuousOperation))
```

| Continuous ticks | Points / tick | Thorium → points efficiency |
|-----------------:|--------------:|----------------------------:|
|              1–9 |             1 |                           1 |
|            10–99 |             2 |                           2 |
|          100–999 |             3 |                           3 |
|      1,000–9,999 |             4 |                           4 |
|    10,000–99,999 |             5 |                           5 |
|  100,000–999,999 |             6 |                           6 |

- If the Reactor **runs out of Thorium**, the continuous-operation bonus **resets to 0**. Uptime is worth more than
  burst dumps.
- API shape from Season 5 (confirm against `https://docs-season.screeps.com/api/#Reactor` when the shard is live):
  - `FIND_REACTORS` / `STRUCTURE_REACTOR`
  - `reactor.store` — Thorium cargo (`REACTOR_THORIUM_CAPACITY` exists in Season 5 constants)
  - `reactor.continuousWork` — ticks of uninterrupted operation
  - `reactor.my` / `reactor.owner`
  - Transfer Thorium in; CLAIM to take ownership

#### Season 11 vs Season 5

- Same scoring, claiming, decay, CPU, and terminal rules.
- **Uneven Thorium:** richer toward the **upper/north** map. Where and when to expand is a season-defining choice.
- **Smaller deposits:** less Thorium per room → logistics and room-cycling matter more; do not treat every claimed room
  as a long-term mine.
- **No portals.**

#### Bot implications (use when implementing)

1. **Expansion:** scout and prefer northern rooms for Thorium yield; do not expand only by distance-from-spawn.
2. **Economy:** Thorium mining + haul-to-reactor is a first-class pipeline, not a mineral side job. Terminals are for
   **own-empire** Thorium (and energy) routing only.
3. **Reactor ops:** keep a claimed Reactor continuously stocked. Track `continuousWork` and treat empty-store as a score
   emergency. Defend / re-claim sector centers; CLAIM creeps are offensive tools.
4. **Pathing / structures:** Thorium on a tile taxes roads, containers, and the carrying creep. Minimize dwell time;
   skip container-mining patterns for Thorium.
5. **Combat:** reactors are contestable objectives. Duo/quad work around sector-center rooms is more valuable than
   random room fights.
6. **Do not assume:** market buys, portal travel, regenerating Thorium, or GCL CPU. Gate season code so MMO shards are
   unaffected.

#### Confirmed from live `docs-season.screeps.com` + Season 5 engine (2026-09-02)

- `FIND_REACTORS` = `10051`. `LOOK_REACTORS` = `"reactor"`. Reactors are **custom objects**, not `FIND_STRUCTURES`.
- `RESOURCE_THORIUM` = `"T"`. Reactor store capacity **1,000**.
- `Creep.claimReactor(reactor)` — CLAIM part, adjacent. Instant ownership flip; no GCL cost. Cannot withdraw Thorium
  from a reactor.
- Thorium is a **second mineral** in every controller room, spawned in a wall with at least one walkable neighbor. When
  mined out the mineral object is **removed**.
- Season 5 density table (Season 11 amounts may be lower, but same shape): 10k / 22k / 45k / 67k.

## Current Implementation Status

**To be filled as we map the current codebase:**

| System                   | Status | Notes                                                                                                                                                               |
|--------------------------|--------|---------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| Core roles               | TBD    | Many roles exist in reference (harvester, upgrader, hauler, defender, siegeDuo, etc.)                                                                               |
| Colony management        | TBD    | `main.colony.js` with traffic management                                                                                                                            |
| World operations         | TBD    | `main.world.js`                                                                                                                                                     |
| Economy / Harvesting     | TBD    |                                                                                                                                                                     |
| Defense systems          | TBD    |                                                                                                                                                                     |
| Duo combat               | TBD    | Reference has `role.siegeDuo.js`                                                                                                                                    |
| Quad combat              | TBD    | Listed as in-progress in original project                                                                                                                           |
| CPU / Traffic management | TBD    | Recent improvements in colony logic                                                                                                                                 |
| Prototypes & Modules     | TBD    | `prototypes/` and `modules/` folders exist                                                                                                                          |
| Season 11 Thorium        | Live   | Season 10 score pickup removed. `module.season.js` claims/feeds reactors, mines Thorium without containers, terminals route to a feeder room. Gated by `IS_SEASON`. |

## Development Notes

- Keep the bot efficient and maintainable while pushing toward RCL 8 and strong combat capability.
- When adding or modifying features, update this document so future assistance remains consistent.
- Prefer extending existing patterns (roles, traffic management, squad roles) over creating entirely new systems when
  possible.
- When proposing a change, briefly state **why** added complexity is worth it (CPU, correctness, reuse). If it isn't,
  keep the diff small.

## Changelog

- **2026-12-26** — The previous low-tower pass did not meet done-when: `ship-b542` held because `siegeLowTower.js` was still absent from `origin/dev`; a local harness pass could not satisfy that merge target. This follow-up keeps the required stage-2 file and its regression coverage in the change set. `siegeLowTower.handoff` is the single escalation/abort decision: two independent fresh failures are required for a committed wave, stale intel breaks the streak, auto ops escalate only when a stronger tier can launch, and manual or unavailable-tier failures abort. High command acts on that verdict and retires the old unboosted bodies through the existing recycle path. Crossing suppression is separate from live dest combat and from the cover snapshot. Low-tower muster now uses the forming abort path and a 12-tick spawned-wave fallback; stale exit lanes replan after 12 ticks instead of holding a quad immobile. Transit release still requires the centralized inland-square check. Harness expectations require genuine escalation/abort and add stale-intel and tier-availability cases; no dojo assertion was relaxed, and the dojo suites still require a fresh validating run. `test/siege-lowtower-harness.js`.

- **2026-12-26** — Low-tower escalation is a single handoff in `siegeLowTower.handoff`: a not-yet-sustained committed read holds, a sustained tower/cover failure escalates an auto op to the boosted tier (manual ops abort with backoff). `hcManageMilitary` acts on the sweep verdict verbatim; transit protection lives in the handoff, not a second guard. Transit release is latched per wave and ends when the quad is across (all in dest, off the arrival ring), separate from the latched cover snapshot (commit-time only; the sweep re-reads fresh). Muster release falls back after all bodies are spawned so a pad-geometry stall cannot hold the wave at the apron. `test/siege-lowtower-harness.js`.
- **2026-12-23** — Low-tower abort: uncommitted stamped ops still drop on tower growth or cover fail. A committed wave (`initialFormUp`, `committed`, or `waves > 0`) needs the condition on two consecutive sweeps (`lowTowerStrike`) before abort; `handoff()` is the stage-3 plug. Stamp stays sticky. `test/siege-lowtower-harness.js`.

- **2026-12-22** — Siege stage 2 (SB-64), behind `SIEGE_LOWTOWER_ENABLED` (off by default). Hostile rooms with 0–1 towers that an unboosted quad can out-heal may open a `roomDenial` while the general siege pause stays on. Auto-pick is one-tower only (towerless rooms stay occupy/guard); spawn queues an unboosted `longbowSquad` of 4, never `assignBoostTier`. Cap 1, 4 waves. Stamped ops sit outside `SIEGE_LIMIT`. `test/siege-lowtower-harness.js`.

- **2026-12-14** — Terminal Nodes (live 16 Dec 2026, already on season). `termNodes.js` checks `Game.map.hasTerminalConnection` before `StructureTerminal.send` and `Game.market.deal` on **both** shards, not only shardSeason. A miss backs off exponentially (50–5000 ticks, node regen is ~4999). Planned sends hop through an owned terminal that is on the chain. Market loops skip unreachable order rooms. One defender may spawn to an orthogonal neighbour of an owned terminal when a hostile is on that node. No-op until the API exists. `test/terminal-nodes-harness.js`.

- **2026-12-10** — Remote non-miner spawn gate. Reservers, remote haulers, and remote builders are gated on a live remote harvester for the room. The gate now uses the real role names (`remoteHauler`, `remoteBuilder`, `roadBuilder`), which were missing from the old list. Live-harvester lookup uses a per-tick map from `energyTracker.liveRemoteHarvesterRooms`. `remoteCpu.unstaffedSpawnCount()` counts gate leaks.

- **2026-12-01** — After a new layout is produced, `planValidate` runs the
  hop-12, seal, lab range-2, traffic unique-cut, and key-path checks once
  per plan (cached). A fail tags `room.memory.planFallback` / `plan.meta.fallback`,
  logs, and writes a report-segment line. The room keeps that family; a
  live rebuild (`forceFastfill`) does not destroy existing built structures
  unless the new plan passes. Construction-direct scores a room whose only
  failures are those redesign self-checks as `PASS-fallback`.
- **2026-12-01** — Dual-square fastfill only. Rooms that cannot fit both
  squares fall back to the existing dynamic extension layout (no compact
  / ring pack, no trim-to-17). `planTemplates.fastfillFit(room)` is the
  layout-quality score; `calculateRoomScore` subtracts 1500 when
  `INTEL.fastfillFit === false` or the sample fit misses. Hub extras stay
  on seat-adjacent cluster tiles or through-roads — nothing packed
  against storage/terminal. Checker `no-enclosed-roads`: every road 8-
  connects along roads to the storage net. Dynamic gets the same key-
  path / enclosed-road / 60-extension bar plus unfilled road spurs.
  Relocate extras off key corridors; extra spur roads are not
  `requiredFit`. Unfilled extras/spawns get storage-net roads. 60/60 is
  hard: extras fill any storage-net road-adjacent tile (not the stamp
  pool / Chebyshev-14 / 24-candidate cap), extending spur roads as
  needed; key-path trim relocates instead of dropping. Dynamic specials
  (factory / observer / nuker / powerSpawn) take hub extension slots at
  RCL 8; displaced extras land elsewhere.   Harvest roads behind the wall
  ring are pruned. Nuke replan keeps `plan.anchors.hub`. 1-source rooms
  expect 5 links (not a padded 6th). Skinny dynamic rooms still place
  6 links / 10 labs / 6 towers. Exit corridors stay 2-wide (gen-tiny N).
  Storage-net roads follow each exit-side key path (not only remote/owned
  neighbors). Checker `exit-roads`: a key-path exit side must touch a
  storage-net road; that road also satisfies `key-paths-open` for the
  side.   Stamp extras skip any tile whose geom-road neighbor is past hop 12.
  The south hub apron stays a through-road (powerSpawn sits at (1,2)) so
  the core haul lane is 2-wide. Filler seats are not through-tiles: haul
  bypasses them. Hub pick treats stamp extras as obstacles on key paths
  and hard-rejects a stamp that boxes a source, mineral, or controller.
  Hub search slices on a tile cap, not wall-clock CPU; construction-direct
  (`Memory.constructionCheck`) does not skip lab/seal work on getUsed.
  Fastfill still fills a missing economy link off the road net. Generated
  harvestables keep a walkable adj tile. Every extra stays inside the seal
  and within 12 storage-net road hops. Rooms that cannot pack 60 keep at
  least 40; 40–59 is legal only when no hop-12 in-seal storage-net tile
  remains. Checker `extension-fit` reports the count. Hop 12 and the seal
  stay hard — extras do not overflow past the walk cap.
- **2026-11-30** — Fastfill unfilled extras are road-lined stamps (plus /
  diagonal fields, ≤6 extras per road, plus-road spurs if short). Seat-
  adjacent cluster tiles skip the hauler hop filter. After extras land,
  `keepFastfillKeyPaths` drops any that cut or lengthen core walks to a
  source, mineral, controller, or exit past slack 12
  (`planAccess.keyPathsStayOpen`; 8-connected, no walking through
  structures). Seal-safe backfill is road-adjacent only. Checkers:
  `unfilled-hauler-access` (unfilled spawn/extension must touch a
  storage-net road within 12 hops), `key-paths-open`. `hauler-access`
  skips filled tiles. Offline design compare:
  `test/fastfill-design-compare.js`.
- **2026-11-30** — Fastfill square redesign. The stamp is two link-centered
  squares flanking a 10-lab pack plus a storage hub fill (RCL8: 60
  extensions, 3 spawns, 6 towers, 10 filler seats). Square-center links
  and their containers generalize the battery-link feed: haulers fill
  every hungry buffer, `linkController` never drains square receivers
  and tops the hungriest after the controller drip, hub/square links
  stay bound in `room.memory.squareLinks`. Convert/`forceFastfill`
  keep-alive is unchanged. Core standoff 4 / outer 3; no outside-seal
  extension backfill; hauler walk from storage ≤12. Checkers:
  `inside-seal`, `rampart-standoff`, `hauler-access`. Render:
  `test/layout-render.js`. Includes the energy-feed work from PR #311.
- **2026-11-30** — Fastfill energy feed. Hungry fastfill containers and the
  battery link are hauler sinks (storage withdraw when the spawn bank is
  short). Seat-covered spawn/extension skip is gated per seat: a seated
  filler *and* an adjacent buffer with energy. `linkController` binds
  `room.memory.batteryLink`, never treats it as a source, and tops it from
  the hub after the controller link is fed. `room.memory.forceFastfill` plus
  `planner.convertToFastfill(roomName)` converts an existing owned room; the
  planner keeps at least one spawn, storage, terminal, and the controller
  container until on-plan replacements exist. `test/fastfill-feed-harness.js`,
  `test/fastfill-layout-harness.js`.
- **2026-11-28** — Remote NPC invader defense. Detection no longer waits on a fresh 150-tick intel window or the 15-tick empty `invaderCheck` cooldown; Invader reservations still stamp; assigned remotes stamp past linear 2. A healer-backed invader wave is a duo (including gated), not a solo that flees. Part counts stamp on INTEL so sizing survives after civilians leave. Observers run `invaderCheck` so a gone wave or a dead L0 core can resume. L1 cores with no towers are clearable; L2+ still skip. Patrol queues on the remote pass. `test/remote-invader-defense-harness.js`.
- **2026-11-17** — Room planner keeps a walk to every source, mineral, controller upgrade tile, and exit that open terrain could reach. The hub stamp is rejected when it sits on a harvest tile or walls those paths off. A fastfill stamp within two tiles of 60 does not scan for backfill. A shorter stamp collects candidates once and checks that batch once, after roads exist, replacing tiles a tower, link, or the map edge will never build. Owned roads are a single lane again so the global road placer is not walking a doubled net. `plan.meta.extensionBackfillShort` is updated only when the extension count changes. Walkways do not replace a planned extension, and widening a road no longer deletes one. Rampart seeds are the fastfill footprint plus template extensions. `report.profile` accumulates PathFinder searches, ops, floods, and min-cuts per room across every `buildRoom` return, including throttle skips. `test/construction-direct/` is the official-engine checker. `test/planner-access-harness.js`.
- **2026-11-15** — Defense spawns. An Invader in a neighbor that is not an active remote no longer queues a home defender or a picket. Home defenders spawn for hostiles in the room; towers keep a lone unboosted invader they out-damage. Remote patrols are sized to parts, boosts, and time-to-arrival, and a stale `threatLevel` without a live body or `invaderTTL` does not keep one queued. Towers shoot a player the volley is actually damaging. `test/home-defense-harness.js`, `test/defense-harness.js`.
- **2026-11-14** — Intel audit (`docs/intel-audit.md`). Enemy light scans now record tower energy, RCL, spawn count, defender boost tier, defense sightings, and a cost-versus-value pair (`easeC` / `easeV`). Exit barrier hits are sampled only when the existing face search finishes inside its CPU budget. Dead keys (`shardName`, `extensions`, `roadCount`, `pathingPenalty`, `alertEmail`, `claimClear`) are no longer written. Portal decay is an absolute tick. Target selection is unchanged.
- **2026-07-10** — Version 4 (Completed): Incorporated actual SlothBot folder structure (`default/`, `roles/`,
  `operations/`, `prototypes/`, `main.colony.js`, `main.world.js`, etc.), existing combat roles (including siegeDuo),
  and aligned all sections with user goals.
- **2026-07-14** — Added simplicity / change-discipline guidance: smallest fix first, extend before extract, complexity
  needs concrete payoff.
- **2026-08-27** — Documented Season 11 (Thorium Reactors, Season 5 rules + northern density skew, no portals) under
  Seasonal Specific information.
- **2026-08-27** — Documented colony room roles (core / frontier / launch / outpost) and the market-hub job. No extra
  role types; hub is a job on a core, warehouse is core, combat pad is launch.
- **2026-09-02** — Season 11 implementation: removed Season 10 `FIND_SCORES` / `scoreTarget` pickup. Added Thorium
  mining (no container), reactor claim/feed pipeline, northern expansion bias, season market skip, no portal jumps.
- **2026-09-02** — Aligned to live docs-season: `FIND_REACTORS` 10051 (not structures), reactor cap 1000, Thorium as a
  second wall mineral, `claimReactor` adjacent CLAIM, no reactor withdraw.
- **2026-09-05** — Creep names use unique 3-char role prefixes (not operation) with spawn collision retry.
- **2026-09-05** — Remote CPU: reserver replace overlap capped at spawn+80 and only once on-site;
  `cpuOverage` scales staff/rooms 4→3→2→1 before penalty/noRemote; RCL7+ road remotes spawn one hauler.
- **2026-09-05** — Remote CPU chunk 2: parked harvester/reserver skip scans; haulers idle 10 on empty
  containers instead of room-loot; remoteBuilder skSafety only in SK rooms; builders cap 1 when overage/bucket.
- **2026-09-05** — Hub managers renew in place (hold adjacent spawn). Recycle at low TTL
  only when the live body is under the 16-CARRY target.
- **2026-09-09** — Manual `abandonRoom` / abandon flag appends the room to `Memory.noClaim`
  so expansion will not auto-claim it again. `claimClear` does not. Remove flag clears it.
- **2026-10-06** — RCL funnel job: unused GCL may convert a 2-source own remote; cores dump
  energy into one RCL&lt;8 room until 8; that room scales upgraders and holds remotes.
- **2026-10-06** — SK/power scale: RCL 8 mines a second adjacent SK room when
  CPU/bucket/energy allow (`SK_MINING_MAX_ROOMS` 2). Power ops scale with RCL 8
  origins (2–4) and plan TTL on stocked ATTACK/HEAL boosts.
- **2026-10-06** — Campaign war: high command prosecutes one `Memory._campaign`
  (user + highway sector) instead of raiding `WAR_TARGETS`. Strip remotes, then
  siege/occupy/claim the focus; `HOLD_SECTOR` is local police and beats a far
  raid. Console `campaign()`, HUD `CAMP` line, `diplomacyReport`.
- **2026-10-06** — Squad loadout: roomDenial melee is `longbowSquad` with
  `misc.loadout = 'melee'` (packed 2×2 / duo snake, ATTACK+HEAL). Ranged sieges
  unchanged. `siegeDuo` is no longer queued; leftover siegeDuo still run.
  Unowned siege rooms queue claim/rebuild (2 sources, unused GCL).
- **2026-10-06** — Spawn-first GPL: first eco stations on a power spawn and
  takes `OPERATE_POWER` before more are minted. While assigned, that room is
  the only `processPower` / power-keep site. Then launch rooms (`OPERATE_SPAWN`).
  Stop minting 1:1 with RCL 7 rooms; leftover ecos still regen. Labs after
  spawn T3 coverage.
- **2026-11-03** — Power conversion: all `OPERATE_POWER` stations process and
  hold, not one exclusive dest. Gate is liquid energy at target (`usableEnergyState >= 2`), not 1.5× stockpile. Buff
  applies before
  `processPower`; expense tracks extra power burned by the buff.
- **2026-11-03** — Segment 30 Grafana extras: per-module CPU, heap/globalAge,
  roles, spawn util/queue, RCL pct/eta, minerals, rampart/wall hits, repair
  backlog, energy spend, GCL/GPL rates, cached energy price. Existing keys
  unchanged. Cheap window sample every tick; expensive walks on the write tick.
- **2026-11-03** — Segment 30: events/alerts, hostiles, op progress, expansion,
  labs/factory/power, logistics, remotes, lifetime trade/allies/requests from
  market transactions + ally segment. `market.orders` stays the order count;
  per-resource book is `market.book`. Pixel gens last hour at `pixelGen.lastHour`.
- **2026-11-05** — Segment 31 rolling terminal transfer log (newest 200). JSON
  array written on the Grafana stats tick from market in/out transactions.
  Last transactionId stays in `Memory._grafana`. Active segments: 9/10.
- **2026-11-11** — Market desk: sell reference can rise with volume-weighted
  history (`vwap` on the heap cache only; `avg` / `median` and segment 30
  are unchanged). Healthy sell orders sit near that reference instead of
  penny-undercutting, and a reprice needs a 2% gap. Mineral buys and
  crossed-book sales pick the order with the better credit price after
  terminal energy. `getAllOrders` stays cached for 250 ticks and, on a hot
  tick, up to 1000. Balancing mineral sends use the same 1200-tick reverse
  block as energy; urgent, pressure, and hub sends do not.
- **2026-11-11** — Squad heal focuses the lowest hits ratio (self wins a tie, so
  close heal still leaves rangedAttack free). Tower tanking pairs each body's
  own tile and tough with the heals that can reach it. Hostile bodies in the
  squad matrix cost 200, and a blocked 2×2 step waits 2 ticks before another search.
- **2026-11-11** — Remote economics: haulers spawn only while a miner covers the
  source, and empty extras recycle when it does not. A neighbor stronghold
  (live core plus towers) or an Invader-owned controller suspends staffing;
  the stronghold keeps the paper claim. Reservers use at least 2 CLAIM when
  the route is longer than one room or the controller has one stand tile, so
  the travel gap cannot erase a full reservation. A visible unreserved
  controller is 0 ticks, not a stale expires stamp.
- **2026-11-11** — Pathing CPU: cross-room steps use cached `describeExits`
  instead of `Game.map.findRoute` via `findExit`. Economy searches use the
  engine heuristic 1.2; combat, flee, tunnels, squads, and source-keeper
  rooms stay at 1. In-range creeps return before body weight and route hops.
  Path cache TTL is 250 ticks. Segment 30 `cpu.pathing` reports search CPU.
- **2026-11-11** — Main-loop scheduler: parked economy creeps skip the idle
  getter on 4 of 5 ticks; non-threat intel refreshes share 4 slots a tick;
  the room planner stretches from every 5 ticks to every 10 when the tick is
  already past 90% of the CPU limit (every 20 when over the limit or the
  bucket is under 5000). Factories skip their scan while on cooldown if that
  same pressure is on. Observers, labs, links, military creeps, and towers
  are not gated. A bucket cooldown or pixel tick still runs towers.
  `global._sched` counts idle skips, intel delays, flex skips, and find-cache
  hits for the current tick. Unfiltered `room.find` results (not construction
  sites) are reused for the rest of the tick.
- **2026-11-11** — Path matrices keep the same costs. Structure stamps are a
  short hash instead of a sorted per-tile string, rebuilt once per room per
  tick. Obstacle sites still invalidate cached paths. Armed-hostile disks are
  calculated once per room per tick. Carry sizes that already share plain and
  swamp costs share one live matrix outside source-keeper rooms.
- **2026-11-12** — Squad attack pathing caches a tower-damage matrix and a
  breach matrix per target room. They are built only for a room a squad is
  attacking (the path search, or a forming wave's forecast), not for transit.
  Tower cost is combined falloff damage, dilated to the 2×2, and is rebuilt
  when a tower moves, gains or loses OPERATE_TOWER, or crosses the 10-energy
  shot cost. A shot does not rebuild it, and damage is not scaled down while
  the tower can still fire. Breach cost is wall/rampart hits divided by squad
  DPS, dilated the same way, and is rebuilt when that tick-count changes by a
  band rather than every hit. The squad holds on that tile and shoots it
  (`creep.memory.squadBreach`) instead of repathing. Forming waves and squads
  already in the fight retreat when tower plus creep damage, after
  boosted-TOUGH overflow, exceeds reachable heal by more than a 10% margin.
  `effectiveHeal` (infinite tough) is not used for that decision.
- **2026-11-11** — Owned energy balancing no longer reverses a pair. Donor and
  receiver cuts sit a band apart around the stockpile (wider than two 10k
  sends), and a heap cooldown blocks the opposite energy or battery send for
  1200 ticks. Urgent and pressure sends are not blocked. Ally, resource, and
  market transfers are unchanged.
- **2026-11-10** — Segment 32 monitor calibration on the owner's writer.
  `noEnergy` uses 35% of `rawEnergyTarget` and `energyState < 2`. `lastSp` is
  omitted when unknown. Remote `src` counts on-site remote harvesters; `haul`
  counts haulers. `v` is always `"m32"`. RCL8 `noUpgrader` only when the
  upgrader is fast-tracked (`energyState > 1`). Creep intel once per remote
  room per tick. Path obstacle hash once per room per tick. Active segments: 10/10.
- **2026-11-11** — Room defense: peaceful towers skip structure scans for 10 ticks
  when nothing is hurt. Tower shots use front-to-back armor and refuse
  out-healed targets that are not touching a structure. Nuke flee is checked
  every tick once impact is inside 200 ticks. Heal stops once the deficit is
  covered.
- **2026-11-12** — Market desk: a crossed book (best ask cheaper than the best
  bid after transfer energy) is bought and sold on the cached order index,
  inside `ARB_CREDIT_RESERVE` and `ARB_CYCLE_CAP`. If the bid is gone before
  the sell, the stock stays for a normal sale. Rooms with space list at the
  history average plus half a standard deviation; a filling storage or
  terminal falls back to the 98% median ask. Orders older than 100k ticks are
  cancelled when clearly mispriced, or when an in-between price has not sold
  at all. Fairly priced orders stay up. The fire-sale floor starts above 80%
  and steps down with fullness, to 50% only when the pile is nearly full.
- **2026-11-12** — Defense: towers remember edge dancers (25-tick heap bitmask, compact
  `room.memory._ed`) and skip a border creep that leaves and re-enters unless the shot kills
  them before they exit or they are on a structure. Safe mode uses each tower's real falloff
  to the threats instead of 600 per tower. Safe mode raises wall/rampart targets by the hits
  half the surplus energy can buy, above the operating reserve. Tower kill math includes
  friendly attack and ranged damage in range this tick.
- **2026-11-12** — Remote CPU on segment 30 (`remotes.<room>.cpu`, `.energy`,
  `.energyPerCpu`). `.cpu` is creep role time for that remote. `.energy` is
  harvest rate minus spawn energy spread over the creep's life. Far remotes
  under `REMOTE_CPU_DROP_RATIO` of the empire median drop only while average
  CPU is above 90% of the limit or the bucket is under 5000, after an
  800-tick hysteresis, and never when they share an exit with an owned room.
  Remote haulers reuse a heap-cached storage-to-source path (`cpu.pathing`
  `hauledPathHits` / `hauledPathInvalidations`) and fall back when roads,
  ramparts, walls, keepers, strongholds, hostiles, or a stuck hauler invalidate
  it. Stuck creeps repath with 50% chance after 2 ticks and always after 3;
  squads and tunnels keep the old path. Shared cost matrices copy on the first
  write instead of cloning when nothing paints. Squad tower and breach matrix
  builds stay on `cpu.pathing.towerMatrix` and `cpu.pathing.breachMatrix`.
- **2026-11-12** — Expansion: a duplicate mineral no longer halves the whole
  room score (only the mineral term is halved). Source-keeper neighbor sources
  count at 0.6. A new claim waits while any owned room is below RCL 8 and
  rolling CPU is above 80% of the limit. Two pioneer drones travel with the
  claimer. A funnel room under 50k liquid energy stays the sink when a pad is
  backed up, and above 90% CPU that room keeps one upgrader.
- **2026-11-12** — Power squads hire the fewest attackers that finish before
  decay (boosted DPS, open tiles, max 3) instead of one body per free tile.
  Banks past the 8-room highway sweep under 2000 power are not launched.
  Operators deposit ops at 90% carry and stop generating once the room holds
  2000 and the creep is half full. `test/powerPlan.test.js` covers the math.
- **2026-11-12** — Economy spawn: one RCL8 upgrader stays 1 WORK while any room is
  still the RCL funnel. With no funnel and liquid energy above the operating
  buffer, that same creep sizes WORK to spare income, capped at 15/tick.
  The controller link follows that spend and does not steer harvest into a
  leftover fat body. Haulers skip spawn and extension tiles the hub manager
  is standing on.
- **2026-11-12** — Labs skip stop/retarget scans while every output lab is on
  cooldown. A room that does not keep a boost (not a launch pad for combat T3,
  not a core for the rest) stops once the empire holds that cutoff; a short
  local batch still runs when a priority goal needs the precursor. Keepers
  still fill their own cutoff. Factories that have filled their tier-0
  commodity cook one higher recipe only when that batch pays at the same
  cached ask the desk uses for a room with space (history mean plus half a
  standard deviation, or the median when the mean is missing), capped at 1k.
  No unboost: the standard lab stamp is entirely in reaction range, and a T3
  unboost locks that lab for longer than remaking the refund.
- **2026-11-12** — Memory stringify: hot ticks (above 85% of the CPU limit)
  skip the driver's end-of-tick `JSON.stringify` for at most 4 ticks by
  clearing `RawMemory._parsed`. Cold ticks, bucket under 2000, pixel
  generation, CPU cooldown, and the segment 30 stats tick still save. The
  parsed object stays on the heap, so a skipped tick is only lost if the
  global dies first. Fixed haul paths stay on `global._haulPaths`; a leftover
  `Memory._haul` is lifted once and deleted. Room plans drop null fields.
  The path-cache sweep uses the 250-tick TTL instead of 50. Dead move state
  leaves the heap with the creep sweep. Segments 30–32 are unchanged.
- **2026-11-12** — Breach evacuation and safe-mode stocking. A room with no
  safe-mode charge ships terminal cargo to the fullest safe core when a
  player is on a damaged spawn, storage, or terminal. A nuke inside 1500
  ticks does the same when the rampart on that structure cannot absorb it
  (10M on the impact tile, 5M inside range 2); an active safe mode does not
  cancel the nuke send. 10k energy stays. One carry creep loads the terminal
  when the hub manager is down. Separately, one hauler holds a job until
  `generateSafeMode` lands and the room has 2 charges. The old remote-hauler
  check set `safemodeCheck` and acted for a single tick, so the walk never
  finished. Both stay off the hot path until a room actually needs them.
- **2026-11-12** — Erroring creeps park instead of suiciding. The tenth throw
  in a streak starts an exponential cooldown (16, 32, 64, 128). The role is
  skipped until it ends, then retried; one throw after a cooldown parks again.
  Suicide or recycle (owned room) only after four cooldowns still throw. Logs
  stay on the first error, every fifth, and each park or retire. A clean tick
  forgets the streak. Military used to wait for 50 throws. Room threat shown
  to defenders, safe mode, towers, and wallers falls from the last peak to 0
  over 200 ticks after hostiles leave, and snaps back the tick a hostile is
  seen. Live `threatLevel` still clears for remotes and the market. Anchors
  are `INTEL[room]._tp` and `_tt`.
- **2026-11-12** — Idle reuse: before a spawn builds a new creep, an idle or
  recycling creep of a compatible role can take the job when part counts,
  boosts, and TTL (plains travel included) match. Defense, squads, and
  operations are not taken. The list is a heap registry, not a scan of
  every creep. `creep.memory._reuseTo` walks a reassigned creep to the job
  room. A yield-sized miner or remote hauler stays on its source while that
  assignment is live, including the burst sleep. A creep whose colony is in
  low power stays there unless it is already recycling. A recycling body can
  take a new job only when its part counts match the body `yieldPerCPU` would spawn.
- **2026-11-12** — Per-room low-power mode. An RCL 8 room with storage free under
  100k and terminal free under 50k, and energy still at the operating target,
  sets `room.memory.lowPower`. It clears when either store opens to 200k / 100k
  free, or energy falls below that target. The funnel room never enters. Remote
  miners and haulers idle (a haul still outside the colony is dropped). The
  room stops replacing that fleet, its shuttles, and a second road drone.
  Towers, the one hauler, safe-mode and breach jobs, labs, power, and the
  terminal funnel keep running. Segment 30 counts the rooms at `cpu.lowPower`
  and `rooms.<R>.lowPower`. A full room still leaves the empire remote budget,
  burst miner sizing, and `cpu.remoteBudget` / `cpu.remoteCpu` / `cpu.yieldPerCPU`
  in place for rooms that are not full.
- **2026-12-02** â€” A net-parked remote (`Memory._netPark`, budget park) does not strand its fleet.
  A remote hauler that already holds cargo is not parked: it walks the load home and
  delivers (`shouldDeliver` is true for any cargo while the remote is held), and a net park
  never drops cargo (only low power drops a haul outside). Once empty, a parked remote hauler
  or miner is recycled instead of idling out the probe window (E35S17 held 10 E35S16
  haulers, 3200 energy in cargo, for a floor-parked keeper room).
- **2026-11-12** — CPU-sized harvesters and an empire remote budget. Home and
  remote miners trade body energy against harvest-intent CPU (`harvestCpu.js`),
  so a buffered source runs about 15 WORK, empties in a burst, and sleeps until
  regen. The container or link is the cap on that burst. One remote miner takes
  both sources when the walks cost less than a second body. About every 1000
  ticks, assigned remotes are ranked by measured energy per CPU and fill
  `Memory._remoteBudget` (35% of the CPU limit, with hysteresis). The best
  remote that does not fit sets `yieldPerCPU`, which sizes the miners and adds
  an energy price on a second hauler. Segment 30 reports `cpu.remoteBudget`,
  `cpu.remoteCpu`, and `cpu.yieldPerCPU`. `Memory._cpuDrop` and `cpuOverage`
  still cut when the bucket is already falling.
- **2026-11-12** — Tower focus is no longer a pure sort when more than one hostile is in the
  room. Non-kill scores move ±10%. A target whose hits are falling stays selected unless
  another score is 25% higher or a volley kills this tick. `Memory._hf` learns, per player,
  whether their healers top someone else first, and those full healers are focused. Towers
  with more than 650 energy can fire a 4-tick bait volley when the current target is not
  losing hits; a kill shot is never baited and is never noised. While hostiles are present,
  ramparts record hits lost every 10 ticks (`room.memory._rp`). Wallers rank dug ramparts,
  weak tower coverage, and exit tiles above a quiet barrier once the seal is past the safe
  floor. Losing more than 50k hits queues one rampart on a buildable tile closer to storage.
  Blast tiles repair to 10M on the impact and 5M within range 2, plus decay until landing
  and a stacked-nuke margin (100k per extra nuke, or 1% of current hits when that is larger).
  Within 30k ticks of impact, wallers are sent at the short tiles and spawned ahead of
  ordinary economy work.
- **2026-11-12** — Combat adapt. One escalation level per target (`esc`), shared by
  every source room and kept on intel after the op ends. A 1.1x / 1.5x / 2x
  combat-part gap makes the next roomDenial or stronghold wave larger (tower
  baseline, then a duo promotes to a quad) and starts it 100 / 200 / 400 ticks
  sooner. The level drops by 1 every 1500 ticks. Casualty-ratio cancel and the
  operation cooldown are unchanged. Before a military spawn, a parked boosted
  body from a finished or incomplete wave is reused when the parts and TTL fit.
  `scoreTarget` prefers low storage+terminal energy, damaged ramparts, and a
  long safe-mode cooldown. Players who reinforce ramparts under an observed
  nuke are down-ranked in `scoreOffensiveNuke`.
- **2026-11-12** — Deposit teams, factory chain margin, GCL sink. Each deposit
  under the sector cooldown line keeps its own commodity team. The line is the
  sector average plus a slack that is +10 at a full bucket and -10 at an empty
  one, and it drops as the deposit ages. A resource stops at about 30k per
  owned room. Teams cap at 1–4 with the bucket. The planner uses linear
  distance on the existing auxiliary pass and does not search routes.
  Factories score the whole commodity chain at cached asks, including
  OPERATE_FACTORY ops, and run the best tier that factory level can produce.
  No new market call. When storages average about 650k (or are nearly full),
  the funnel room is the GCL sink and surplus keeps moving through the
  existing terminal funnel. The sink is never RCL8. Segment 30 reports
  `empire.gclSink` and `empire.gclSinkEnergy`.
- **2026-11-12** — Tower habits and defender heat. In a room a squad is
  actually attacking, the leader samples that room's event log (one room
  per tick, every 4th tick, skipped only when the tick is already out of
  CPU) and learns whether those towers shoot the closest creep, stick to
  the last target, prefer healers, or hold fire while a damaged defender
  could be healed. The same habit is kept per player (`Memory._twr`) so
  the next room starts from that prior. Duos and quads pre-heal the
  predicted creep; `canTankLiveTowers` discounts the other bodies.
  Retreat still uses the full tower dump. A sparse heap heatmap of
  defenders standing on ramparts decays and, once it crosses a band, adds
  cost to the breach tiles they cover so the squad opens a quieter gap.
- **2026-11-12** — Shared cost matrices. Sealing a base drops `_terrainClone`.
  `getMatrix` and `cowMatrix` treat that flag as a private clone only when
  the matrix is not sealed, so creep, hostile, and keeper paints copy on
  write instead of throwing `shared CostMatrix` on the cached structure base.
- **2026-11-12** — Military CPU gate. `CPU_TASK_LIMITS.military` is 15% of the
  account limit (~44 at 292) and is read. A 25-tick average of the military
  phase, or 16 `longbowSquad` creeps, or bucket under 7000, or tick CPU above
  95% of the limit, stops duo-to-quad promotion and new offensive, stronghold,
  and patrol waves. Owned rooms under attack still spawn. A stronghold does
  not queue another wave while a committed group for that target is alive
  (wave cap unchanged). Committed squads whose target op is gone recycle next
  to a spawn, or suicide. Parked idle-military creeps stand still. The remote
  budget share drops from 0.35 to 0.2 while the bucket is under 7000. Segment
  30 reports `cpu.militaryBudget`, `cpu.militaryUsed`, and `cpu.militaryGated`.
- **2026-11-12** — Energy books and offensive gates. Market energy and battery
  cargo (not only the terminal fee) and the spawn cost a creep did not live
  to amortize join the expense ring, so segment 30 income vs expense can
  follow storage. Per-room `energySpend` adds link, factory, terminal, boost,
  nuke, power, attrition, and renewal; `empire.energySpend` is the sum.
  A room under 150k stored energy, or whose weakest rampart is under the
  waller target, does not spawn room-denial, stronghold, harass, or
  border-patrol bodies. Defense of an owned room under attack still spawns.
  One room keeps a single spawn on that work, and the next wave prefers a
  free neighbor. A siege with 8 losses and no wave landed stops; the retry
  delay starts at 1500 ticks and doubles (cap 24000) and is stored on the
  target. Invader cores L0–L2 stay a duo for two waves; L3 does not promote;
  L4+ keeps the tower duo/quad and four waves. `empire.offensiveGatedRooms`
  and `empire.denialBackoff` are on segment 30.
- **2026-11-12** — Siege flight recorder. Each room-denial or stronghold
  destination keeps a compact log: waves formed, launch tick, TTL on arrival,
  actual boost tiers, heal versus tower damage at the leader's tile, damage
  dealt, idle ticks (`forming`, `renew`, `boostWait`, `moveBlocked`,
  `cannotTank`), and death positions. A body that cannot be built records the
  reason (`no heal boost in E37S16`, `no tough boost in E37S16`, `heal does
  not fit`, `not enough energy for heal in E37S16`). Segment 32 key `sg`,
  mirrored in `Memory._slog`. No spawn, movement, or targeting change.
  `test/siege-log-harness.js`.
- **2026-11-12** — Siege stall abort. A room-denial or stronghold that has not
  launched a wave aborts on the same backoff as eight route losses when it is
  3000 ticks old, or when body generation has failed 20 times. A launched
  wave (`waves`, `lastWave`, or `launchTick`) is left alone. Manual, nuke, and
  pre-impact ops are left alone. A room-denial with an unowned neighbor
  becomes remote denial; otherwise the op is deleted. `INTEL.denialWhy` is
  `stall`, `body`, or `losses`. The queued siege bodies are dropped. An
  incomplete wave at home recycles instead of parking. Segment 32 `sg.abort`
  records the reason. `test/energy-offense-harness.js`.
- **2026-11-12** — Wave boost reservation and heal production. One staging
  room (a launch pad, unless some room already holds the minerals) reserves
  the wave's T3 and the terminal keep pulls it there. The squad is not queued
  until that room has it. A second siege waits. While empire XLHO2 is under
  2000, labs make it before the normal list and surplus sales skip X and LO.
  Once XLHO2 covers a wave, LHO2 under 2000 is next. Segment 30 already
  reports the stock at `empire.minerals`. `test/siege-reserve-harness.js`.
- **2026-11-12** — Dismantle quad, move-boost sizing, paired launch. A rampart
  siege is 2 dismantlers (XZH2O) and 2 healers unless attack's tier is two
  above dismantle, or the room is full of creeps (ranged stays). The
  reservation pulls XZH2O and XZHO2 for that wave. Stocked XZHO2 forces 10
  MOVE and the freed parts go to heal or work. Healers spawn before weapons,
  and the wave does not leave until each weapon has a healer on an adjacent
  tile. RCL 6 stays ranged. `test/siege-squad-harness.js`.
- **2026-11-12** — Attack tile and step-back. Once the target is visible, one
  outer 2×2 is stored on `Memory.targetRooms[room].workTile` (`x`, `y`,
  `dmg`, `ret`, `dx`, `dy`). Tower damage there replaces n×600 for the next
  body. The quad walks to that tile and dismantles. When incoming beats heal
  × the margin (0.8, minus 0.1 per wipe, floor 0.5) it steps back along
  `ret` and comes in again after the tile cools. A death in the room drops
  that tile (`Memory._siegeFizzle`). Segment 32 `sg` records `tile`,
  `tileDmg`, and `ret`. `Memory._siegeOldTank = 1` keeps the old cannot-tank
  freeze. `test/siege-tile-harness.js`.
- **2026-11-13** — Quad fight loop. Before a packed step into a contested or
  destination room, tower dump plus in-range creep damage (friendly rampart
  soak, tough overflow, a fatigued melee cannot close from range 2) is
  compared to reachable heal times the work-tile margin. A hotter step is
  refused; a cooler step still retreats. `Memory._siegeOldTank` skips the
  gate and the work-tile objective. With a planned tile, the quad paths to
  that flush 2×2 instead of the closest enemy, and on the tile it keeps
  dismantling instead of idling. Interior towers and spawns are anchors when
  the 2×2 walks. Retreat steps along `retreatDir` onto the exit, then to the
  setup pad. In the destination room one heal plan pre-heals the confident
  tower target, otherwise the body with the highest predicted incoming plus
  tough-unfolded lost hits. Close heal first. `healInRange` stays the
  fallback outside that room.
- **2026-11-13** — Quad stay-a-square. A packed 2×2 rotates in place
  (clockwise, counter-clockwise, or flip) so attack and dismantle parts face
  the planned work tile, or the strongest ranged-mass heading when no tile
  is stored. Fatigue, or a square on a room edge, skips the turn.
  `Memory._quadFace = 1` draws that aim. An unpacked quad in the destination
  steps back onto last tick's square, then toward an inland pad. A step that
  would leave the destination is dropped, including off an exit. Tower
  avoidance in the destination scales by this squad's heal band (2400 is the
  T3 reference): a stocked quad still walks the short path, a remnant pays
  up to 50 and goes around the dump. Withdraw paths raise hostile body cost
  from 200 to 254. `test/squad-attack-harness.js`.
- **2026-11-13** — Quad pick-and-stick. In the destination a room-denial or
  stronghold quad scores structures that have a flush 2×2: a soft terminal
  (rampart ≤ 200k), an exposed tower, a spawn, then other structures. The
  winner's id stays on `Memory.targetRooms[room].stick` until it dies, a
  fizzle clears it, or incoming on that tile beats heal for 10 ticks. The
  flush tile is the work-tile objective, so the quad does not leave a
  half-dead rampart to chase a closer creep or extension.
  `forecastCreepDamage` counts only hostiles in range, or a melee that can
  step in next tick (fatigue, and not through a wall or friendly rampart).
  A defender already off their rampart adds half a melee. That same number
  feeds the next-step gate and the group heal plan. A boosted attacker
  across the room does not cause a retreat.   `test/siege-tile-harness.js`,
  `test/squad-attack-harness.js`.
- **2026-11-12** — Winnable targets, fresh intel, distance, safe mode. A new
  room-denial is kept only when reserved heal covers tower damage (the
  planned tile, or towers × 600) and ramparts fall inside 1000 ticks.
  Each wipe adds 10% to the heal that room needs. Campaign focus is
  re-picked when a wave lands. Active sieges refresh heavy intel every
  100 ticks. Economy score from intel older than 5000 ticks is dropped.
  Siege spawn origins are capped at 6 rooms so arrival TTL stays at
  least 1000, and a winning op lands one wave per 1500 ticks. Safe-mode
  charges are stored on intel. A room that still has charges gets an
  unboosted poke; the T3 wave waits until safe mode ends
  (`op.t3At`, `op.holdSafe`). `test/siege-pick-harness.js`.
- **2026-11-13** — Empire energy governor and terminal fee cap. Free liquid is
  raw energy above each room's operating target, plus batteries at 10 energy
  each, minus 5% of the summed targets. Hysteresis lives in `Memory._energyGov`
  (on-band another 5%, off-band 0, lifted when the tracker trend is falling).
  While off, funnel sends, the GCL sink, battery packing, commodity surplus
  burns, and new offensive launches pause. Ordinary energy transfers cap at
  25% fee. Above 17%, a factory destination is sent batteries from a donor
  that has them, and a closer donor outranks a long hop. Rescue and critical
  pressure cap at 35%. Ally minerals stay at 75%. `test/energy-governor-harness.js`.
- **2026-11-13** — Spend grade and staged upgrade. Donate, funnel, battery
  packing, and discretionary burns read liquid energy against
  `rawEnergyTarget`. `energyState` stays a battery-padded wealth grade for
  the HUD and barriers and does not authorize a send or a burn. Grade and
  balance cuts use an enter line and a lower exit line, wider than one
  5–10k send (balance exit floor 25k, donate enter another 15k, request
  enter another 10k), so a donor stays eligible through a cooldown and a
  short room such as E39S16 asks once and fills. RCL8 stays at 1 WORK
  unless the governor is on, the room is at its raw target, and spare
  income is positive. RCL7 stays at 5/12 WORK. The funnel pack drops to
  one upgrader while the governor is off or CPU is tight. The GCL sink
  also needs that liquid average and a non-negative empire trend.
  `test/energy-governor-harness.js`, `test/gcl-sink-harness.js`.
- **2026-11-13** — Quad size and time. Heal and tough size to the planned work
  tile (`siegeTile.healTarget`): the tile dump divided by the step-back
  margin, which tightens after each fizzle. No tile yet still uses the close
  n×600 dump. Wave count stays on that close dump. Stocked XZHO2 stays 10
  MOVE. The first wave into a tough room (3+ towers, operated defense, or a
  dump of 1800+) does not launch unless move, heal, and the weapon are all
  T3. A packed quad already in a room whose safe mode starts withdraws to
  the setup pad and holds until `siegePick` says the T3 wave may enter.
  A poke, or any wave that is not that T3 breach, does not open a spawn
  rampart. `Memory._siegeOldTank` is unchanged. `test/quad-phase4-harness.js`.
- **2026-11-13** — Energy phase 3. Remotes with a negative net over the
  1500-tick sample (harvest in, minus spawn, haul, and defense) are parked
  until a later sample clears 2 energy per tick. Exit-neighbor mines stay.
  Source-keeper rooms and commodity teams do not: a rising loss count or a
  negative net pauses the commodity op until the same hysteresis. Battery
  packing waits for 1.5× raw energy (always at 2×) and does not run while
  `Memory._energyGov` is off. Unpacking starts under 0.8× raw, or in recovery,
  and continues until the raw target. Spendable battery wealth is the
  10-energy unpack yield. Energy is bought when the governor is off or the
  room is low or recovering, credits are above `BUY_ENERGY_CREDIT_BUFFER`,
  and batteries cannot cover the gap. `SELL_ENERGY` stays off. Non-emergency
  mineral deals and sends are skipped when the fee would leave the terminal
  under `TERMINAL_ENERGY_BUFFER`. `test/energy-phase3-harness.js`.
- **2026-11-13** — Fastfill layout for new claims only. A fresh room with no plan hub,
  no `bunkerHub` / `dynamicLayout`, and no storage, terminal, or spawns may
  stamp `plan.mode = 'fastfill'`: two link-centered squares plus a storage
  hub fill (ten non-road sitter seats, square-center links and containers,
  60 extensions). `remigratePlan` keeps an
  existing bunker or dynamic mode and does not invent fastfill. Stationary
  `fastFiller` creeps (1 MOVE) stand on `plan.anchors.seats`. Haulers skip
  extensions those seats already cover. If the footprint hits a wall, the
  room falls back to bunker, then dynamic.
- **2026-11-13** — Labs phase 1. Launch rooms export combat T3 above two
  waves (plus a live boost reservation) instead of locking it behind the
  50k–100k keep. A fresh siege hold can still send below that stock. Lab
  priority follows the staging room: a dry spawn room keeps XLHO2, or LHO2
  when that reagent has to be cooked first, ahead of XGH2O even when the
  empire already holds a wave. A siege hold or hostiles leads with combat
  boosts. A chosen cook writes reagent demand before the inputs are local
  and keeps that target for one terminal send. `test/labs-phase1-harness.js`.
- **2026-11-13** — Labs phase 2. One tick-cached empire ledger assigns each
  lab room a single compound from the shortest chains. Combat and staging
  deficits come first. Rooms that already hold both reagents, or the chain's
  base mineral, are preferred, and an assignment flip is logged. Launch rooms
  keep a 3k–10k combat working stock. The empire cooks toward one global
  setpoint and the hub holds that buffer. Surplus above the working stock
  exports. Sales stay behind the lab pipeline reserve and the heal-feed gate.
  While a T3 goal is short globally or at a staging room, its intermediates
  keep cooking and shipping even if another room already holds some.
  `test/labs-phase2-harness.js`.
- **2026-11-13** — Labs phase 3. Hub `setupProduction` ignores boost claims on
  output labs. Output reservations expire on `boostUntil`; a combat claim can
  take a timed-out civilian lab and does not clear a live wave's `neededBoost`
  / `preReservedFor`. A returning combat creep unboosts at home on a free
  output lab, or the dedicated lab when 10 labs are up, unless the room is
  under attack, a boost fill is still short, or TTL cannot cover the walk.
  The refund drops beside the lab and lab tech hauls it to storage or the
  terminal ahead of reaction fills. Slow reactions (time at least 20) may
  swap the reagent pair after a batch when a second in-range pair exists and
  no boost is reserved. A hot bucket or a live boost keeps the anchor hub.
  `test/labs-phase3-harness.js`.
- **2026-11-13** — Energy phase 4. Named recovery lives in
  `Memory._energyRecovery`. A room enters when storage and terminal
  together are at or under 10k, or the spawn is under its 300 regen and
  that pile is under the 25k lab reserve. It leaves once the pile reaches
  50k. Grade 0 (half of `rawEnergyTarget`) is not an enter, and a pile at
  or above 60k is never in the latch. While it is on, batteries unpack, a
  terminal rescue is requested, non-essential military does not spawn,
  batteries are not packed, and the upgrader is the 1-WORK downgrade drip.
  Remotes keep spawning when the room can still pay. Military floors are fractions of
  the raw target: renewals lowest, high-priority offense in the middle,
  harassment higher. Launch and frontier scale the floor down. Combat
  burn versus flow spare scales it up. `empireCritical` also trips when
  empire liquid is in free-fall (trend at or under −10 and the pool under
  the on-band). `warBudget` charges this tick's attrition write-off and
  puts the window average back, so a death is not a 50-tick total.
  `test/energy-recovery-harness.js`.
- **2026-11-13** — Telemetry. Segment 32 `emp` carries empire raw energy,
  batteries, the governor, recovery rooms, critical T3, active ops, and the
  boost hold, and is kept until the emergency trim. Segment 30 drops zero
  minerals, roles, and empty spend rows and caps the order book before
  shrink. Rooms report the lab reaction, boost deficit, factory product,
  nuker, and power spawn. Creep deaths in the stats window split by role
  and room. Segment 31 rows include the terminal energy fee.
  `test/telemetry-harness.js`.
- **2026-11-13** — Hauler extension fill. A mature room with storage keeps
  one hauler. A second, short-lived tender spawns only while the spawn
  bank is at or under 60% and at least 1000 energy short, and the room is
  not in `Memory._energyRecovery`, spawn recovery, or low power. The newer
  body (`creep.memory._eb`) recycles once that hole closes. Hungry spawns
  and extensions are a nearest-next pocket on the creep heap (`fillQ`),
  so a hauler drains a local cluster instead of re-picking a global
  closest after each transfer. Hub-covered tiles stay with the hub
  manager. Towers, then that pocket, then labs and pads. Room stamps are
  unchanged. `test/hauler-fill-harness.js`.
- **2026-11-13** — Home defense. Defenders take a rampart by hostile threat
  (melee on the breach, ranged on the best range-3 cover) instead of the
  nearest open rampart. An outgunned boosted breach pulls one boosted rambo
  from the nearest healthy RCL 7–8 neighbor, and does not pull one from a
  room in energy recovery, without boosts, or that already sent the creep.
  Exit campers get a picket that holds if the edge is a swarm. A CLAIM creep
  within 5 of an open controller activates safe mode. `test/home-defense-harness.js`.
- **2026-11-13** — Pre-terminal support. A healthy RCL 7–8 parent sponsors an
  owned RCL 1–6 room that has no terminal: cross-room haulers, optional
  boosted workers, and a longbow while towers are short and hostiles or a
  decaying threat are present. Haulers and workers pause in energy recovery,
  while `Memory._energyGov` is off, or when CPU or the bucket is tight. The
  crew stops once the terminal is up and `planFunnelEnergy` can feed the
  room. `Memory._preTerm`. `test/pre-terminal-support-harness.js`.
- **2026-11-13** — Pathing polish. A spawn egg whose exit is blocked recursively
  vacates the chain (`vacatePos`, depth 4, visited set). Stationary
  `fastFiller` seats, the `hubManager` hub anchor, and packed squads are
  not shoved. An upgrader, builder, repairer, or miner that yields steps
  to a tile still in working range. Long hauls past 8 rooms may walk a
  cached intel portal when it is not decaying soon and the landing is
  safe; the route cache itself stays the highway walk.
  `test/pathing-vacate-push-harness.js`.
- **2026-11-13** — Labs phase 4. Combat-chain feedstock (`G`, `O`, `H`, `L`,
  `K`, `Z`, `X`, and the intermediates) stays unsold while a launch or staging
  room is in a wave or short of that wave, even after the empire total passes
  2000. Market deals and pressure sales use that gate and the lab pipeline
  reserve. Factories skip a bar or commodity recipe that would eat a mineral
  a live reaction, an assigned plan, or a fresh hold still needs, and run it
  again when the demand is gone. Nuker ghodium is a 1000-unit cook, after
  combat T3 and before a ghodium melt or an optional T3, when a nuker is short
  and energy and reagents are safe. `test/labs-phase4-harness.js`.
- **2026-11-13** — Claim life write-off. A CLAIM body records
  `creep.memory._el` (600, `CREEP_CLAIM_LIFE_TIME`) next to `_ec` / `_eb`.
  The attrition write-off uses that life, so a reserver that dies at 600 is
  fully amortized instead of booking 60% of its cost. A creep with
  `memory.recycling` writes off nothing. `test/energy-offense-harness.js`.
- **2026-11-13** — Contested remotes. A `longbowSquad` queued for a contested
  remote is `operation: 'contestRemote'`. While that colony still lists the
  remote on `spawnState.contestedRemotes`, or `INTEL[dest].armedHostile` is
  inside a creep lifetime, the squad stays instead of recycling at home and
  being queued again. `contestingCount` increments when the body spawns.
  A recycle or casualty abort waits 1500 ticks (`room.memory._crc`) before
  the same colony queues that   remote again. Siege ops are unchanged.
  `test/contest-remote-harness.js`.
- **2026-11-13** — Energy-recovery calibration. The latch was entering on
  spend grade 0, which at RCL 8 is raw energy at or under half of
  `rawEnergyTarget` (90k–160k), and it stayed on until raw was back at the
  full 180k–320k target with positive spare. Mature rooms at 60k–150k,
  including `E31S16`, `E35S17`, `E36S13`, `E39S16`, and `E48S22`, entered
  `Memory._energyRecovery`. The remote queue then cleared harvesters,
  haulers, reservers, and builders, and empire creep count and income
  collapsed. The latch now uses storage plus terminal energy (10k enter,
  50k exit, 60k never) plus a real spawn-regen crisis under the 25k lab
  reserve. A room that can still pay keeps its remote fleet. A spawn
  collapse only hauls miners already on a pad. Rescue, unpack, the 1-WORK
  upgrader, and the military hold still follow the latch.
  `test/energy-recovery-harness.js`.
- **2026-11-13** — Per-attacker harassment zones. Threat remotes are split
  by the neighboring campaign, war, or threat owner (`INTEL_INDEX.byOwner`
  and the harass-remote index). A remote on two borders goes to the
  campaign or war owner, otherwise the owner with fewer remotes. Each
  longbow is queued with `harassOwner` so harassers spread across owners
  inside `HARASSMENT_MAX` and `HARASSMENT_BUDGET_RATIO`. A room that
  drives an attacker out cools for that owner only. `avoidRemotes` and
  `avoidRooms` stay manual lists. Owned rooms are never targets.
  `test/harass-zones-harness.js`.
- **2026-11-13** — Value-ranked looting. `lootValue` caches a sell price from
  `MARKET_HISTORY` / `listedSellPrice` for 50 ticks and never calls
  `getHistory`. Missing prices use a tier, so one carry of a T3 boost, ops,
  power, a rare commodity, or a bar beats a base mineral or raw energy.
  Dropped piles score their decay (`ceil(amount / 1000)` per tick); a pile
  that vanishes before the walk is discounted, and the boost cannot jump a
  tier. Remote haulers withdraw the highest-value resource from an abandoned
  store or stronghold container. Field tombstones, ruins, and drops are only
  taken within 3 of the pad, not in a source-keeper or center room, and a
  live energy pad is not left for a crumb. Non-energy cargo delivers to the
  terminal or storage, never the exit link. `INTEL.loot` is a worthwhile
  store or a high-value ruin/tombstone. A robbery flag queues two haulers;
  a nearby safe loot room queues one. Cleaners open the richer store first.
  Strongholds rank containers, ruins, and tombstones the same way.
  `test/value-looting-harness.js`.
- **2026-11-13** — Defender model. While a room-denial or stronghold squad
  is in the target or on its exit, one sample every 4 ticks (one room,
  skipped when the tick is already out of CPU) learns how that room fights:
  which of our creeps the towers focus, whether they spread or alternate,
  rampart repair per tick and which rampart, whether defenders heal or
  attack and at what range, and whether tower energy goes to shots or
  repair. The row is `INTEL[room]._dm`. Until 6 samples agree, tile choice,
  retreat, and wave size keep the raw tower dump. After that, each body is
  charged the towers that would actually shoot it plus the defenders'
  expected damage; that number sizes the next wave and, when repair meets
  our dismantle or ranged output, the wall is not breakable. A packed quad
  side-slips one tile or rotates the toughest body toward that fire.
  `test/defender-model-harness.js`.
- **2026-11-13** — Boost-hold routing. A siege that is still waiting on combat
  T3 the empire already holds does not abort as `stall` or `body`, and the
  hold tick extends while the pad is short so it does not expire on that
  check. The market hub may send one wave of that T3 below its global combat
  shelf to a staging room or a short launch pad; an attacked hub keeps its
  defense reserve. The hub manager stages that mineral from storage into the
  terminal ahead of ordinary balancing, and lab tech does it when the hub
  manager is not already carrying it. The send pays its fee from terminal
  energy below the 15k buffer. A full storage still tops the terminal toward
  its working send energy. A second siege stays `busy` on the one hold and
  is fed by the same staging demand. `test/boost-hold-harness.js`.
- **2026-11-13** — Per-player intel. `Memory._pi` keeps hate, a GCL/RCL/energy
  snapshot, boost sightings, safe-mode charges, and per-room struggle for at
  most eight players. War ranking adds hate. Campaign focus and new sieges
  skip a room that has failed twice until boosts, safe mode, or ramparts
  change. A known booster is not poked with a solo; the wave steps up to a
  quad and the first launch waits for T3. Offensive nukes prefer a controller
  that cannot cover the impact, and a twice-failed room can be nuked before
  the wave cutoff when safe mode cannot cover it. The follow-up wave is the
  existing one. Segment 32 `pi` lists three players. `test/player-intel-harness.js`.
- **2026-11-13** — Remote pressure. A campaign strip and `remoteDenial` pick
  one mode per enemy remote: dismantle containers and source roads (and
  links or extensions in an unowned room), `attackController` on an enemy
  reservation, raid haulers that are carrying energy, or camp the exit back
  to the owner. The campaign focus room is never a target. The exit edge is
  cached on the heap. A player defender whose `combatPower` beats the cheap
  body, or a ready defender model whose learned damage does, sets a 500-tick
  cooldown on that remote. A press death is a remote hit, not a siege loss,
  so it does not exclude the focus room. Bodies stay small (6 WORK, 2 ranged
  + 1 heal, 4 CLAIM). Spawn still goes through the offensive gate, the energy
  governor, the readiness floor, and one offensive spawn per room. Totals
  live on `Memory._rpress` and `op.rp`. `test/remote-pressure-harness.js`.
- **2026-11-13** — Operator defense. `OPERATE_TOWER` no longer waits on
  `responseNeeded`. It fires at threat 3+ and at threat 2 unless
  `waveIsLowRisk` says the invaders are a cleanup. A player fight keeps
  ops on the creep (withdraw toward 200, no deposit, no `OPERATE_POWER`)
  and still buffs spawns. Idle, threatened, or badly damaged operators
  park on an interior owned rampart, off the wall line and bunker traffic
  when another tile is free, and out of hostile range 3 when one is.
  Renew under threat avoids the armed disk. `test/powerPlan.test.js`.
- **2026-11-13** — Boost lab claim. Combat `selectBoostLab` takes an empty
  satellite before a dirty one, and borrows a hub or reagent lab that
  already holds the boost instead of reserving a full mineral swap. That
  claim pauses the cook (`paused`, `itemNeeded` cleared). Lab tech hauls
  that mineral to the reserved lab; a live `neededBoost` outranks dumping
  it from the hub into storage, and the reserved lab is emptied first when
  it holds something else. `retargetIfInvalid` holds a dry cook instead of
  flipping to another dry target, and holds while `_boostHold` or a live
  boost claim is up. A reserved lab with the wrong mineral is released
  when another lab already holds the boost. `test/labs-phase3-harness.js`.
- **2026-11-13** — Missing siege boost waits on the empire. A room-denial or
  stronghold body that fails with `no heal boost` or `no tough boost` arms
  `Memory._boostHold` for the assigned spawn when another room has that
  mineral (the market hub is checked first). The miss does not increment
  `failN`, and the spawn room stays assigned so the terminal can deliver.
  An owned room within 6 linear rooms that already holds a wave becomes the
  spawn instead. The wait aborts (`body`) when `since` is 3000 ticks old.
  A miss while the empire has none still counts toward the 20-failure body
  abort, and no hold is armed. A pad that has received the boost does not
  abort on the stale miss count.
  `test/boost-hold-harness.js`.
- **2026-11-13** — Boost fill. A live `neededBoost` claim is hauled from
  storage or the terminal before battery packing, tower top-ups, and hub
  reagents (`paused` does not skip it). Combat lab selection takes a hub
  or reagent lab that already holds the dose before an empty satellite.
  A claim that is still short after 100 ticks, while stock exists, is
  logged and moved onto a lab that already holds the boost.
  `test/labs-phase3-harness.js`.
- **2026-11-13** — One owner for boost claims. `module.boostClaim` writes
  the lab record, decides the haul, and ends the claim. An energy-only
  satellite (mineral capacity null) is still filled from storage. A wrong
  mineral is emptied first. After 100 ticks the watchdog forces that haul
  or moves onto a lab that already holds the dose. Optional move and
  ranged boosts are dropped about 150 ticks after heal and tough are on,
  sooner when TTL is short. A required boost is never dropped that way.
  A dead or departed creep releases the lab. A live boost fill replaces
  a hub drain, including `forceFill`, and a haul that does not move for
  20 ticks is dropped. After the optional give-up the plan is final:
  MOVE and ranged are not requested again, and the creep leaves the
  boost procedure. A waitFor wave boosts one lab in turn: the body that
  just boosted drops its claim and steps off the pad, and the next body
  waits at range 2 only while that pad is still in use. A required boost
  that is already in the room extends the 300-tick stall once instead of
  recycling the wave. `BOOST_AUDIT.md`, `test/boost-pipeline-harness.js`.
- **2026-11-14** — A wave's boost plan is every member's parts. Heal and
  tough that cannot be shipped are not queued. Work, ranged, attack, and
  move that nobody has are optional on that creep and cooked. A mineral
  in another room is claimed and shipped. `longbowSquad` WORK is the
  dismantle boost. Each spawn claims for that creep, including one that
  pops late, and an unboosted claim walks to the lab before muster.
  The hold's missing mineral is cooked ahead of a heal precursor the
  room is no longer short of. A forming wave is not deleted by a soft
  cancel; a stall, body, or loss timeout logs `Aborting forming wave`.
- **2026-11-14** — Mixed siege waves are not one frozen body. Each spawn
  picks healer or weapon from `floor(waitFor / 2)` weapon slots, and a
  second spawn in the same tick counts the body just spawned once.
  A lab reserved by name is that creep's claim even before its id is
  on `requestors`. An open requested boost walks to the lab before
  muster, including when `boostAttempt` is set. A recycling unsealed
  waitFor creep still blocks unassign. A forming recycle logs
  `Recycling forming wave`.
- **2026-11-14** — A wave's labs are assigned together. A compound that is
  already in a lab stays there. A missing one takes an empty satellite,
  then an empty hub, and not a satellite holding another boost from the
  same wave. A live claim refuses a refill of the wrong mineral. If a
  claim still needs a haul and no labTech exists, the tech spawns at
  hauler priority, ahead of the wave. Squad members boost as soon as
  they are alive. One move per tick, to the ready lab or else the next
  claim. Waiting on an unready lab logs every 25 ticks.
- **2026-11-14** — A squad commits when every member's hasBoosted covers
  its plan. Satisfied pins are cleared, and a mate is judged from
  memory rather than a leftover neededBoosts record. The 300-tick stall
  does not recycle a finished wave. A stall recycle names the member
  and the missing compound, and leaves the other bodies' waitFor alone.
- **2026-11-14** — A boost-complete wave walks onto formation slots
  before commit. Duos stand weapon-beside-healer. Quads use the transit
  2×2. A creep on the wrong slot is swapped. The boost stall does not
  recycle a wave that is only walking into formation. Leaving the wave
  clears waitFor on every body that goes, so survivors are not split
  between waitFor 0 and waitFor 4.
- **2026-11-14** — Home form-up uses the travel shape. A duo is ready
  when every weapon is adjacent to a healer. A quad is ready on any
  inland 2×2. Slots are only a place to walk. The slot map is not
  cached from a partial wave. No progress for 15 ticks re-picks the
  anchor off planned structures and roads. After 150 ticks a
  shape-ready wave commits; otherwise form-up aborts with positions.
- **2026-11-14** — A committed pair crosses an exit one body at a time,
  then walks at least two tiles inland before re-forming. A friendly on
  the door is shoved inland. Press and harass longbows do not camp an
  exit of the room they are already working, and they yield when a
  squad is on that door. No member of an uncommitted wave leaves home.
  A lab claim is the wave's dose, capped at the lab, and refilled for
  the next body that still needs that compound. Unassign stays blocked
  while a requested boost is still open.
- **2026-11-14** — A duo that has re-formed inside the destination
  attacks. The south door is already in range of a 25,25 walk, so that
  walk never stepped toward the spawn. A retreat leaves one body at a
  time and does not hop back in. A finished booster steps off a lab a
  squadmate still needs. A boost that does not land in 300 ticks
  launches the bodies that are done, or recycles. Heal, work, and tough
  parts are incomplete until that compound is on the body. A defender
  room whose ranged chain is not in the room queues the dismantle or
  melee chain instead of sending only a scout. A fresh boost hold is
  not unassigned when a body fails to generate.
- **2026-11-14** — A formed quad commits on any touching cluster within
  chebyshev 2, not only a perfect square. The 150-tick form abort is
  gone. One 300-tick clock walks them into shape, then recycles. A
  forming body on the exit steps inland. Towers and spawns outrank
  other structures, and a blocked step chips the lowest-hits rampart
  toward that goal. Three towers queue a quad. A retreated duo heals
  in the room outside the door and crosses back in once HP recovers.
  The spawn room is not unassigned while a wave is already inside.
  The wave's stock check includes `room.store` when storage and the
  terminal do not show the mineral.
- **2026-11-14** — A quad files through a narrow exit instead of holding a
  2×2 on the door. The bodies already across step two tiles inland and
  wait. The rest follow one or two at a time. Re-form starts only once
  all four are inland. A packed step never leaves toward a room that is
  farther from the target. A committed squad keeps its operation, and
  records launch when it commits so a stall cannot delete the target
  under it. An orphan drops the destination and recycles at home. A
  sealed squad blocks an extra unboosted spawn. `Memory._siegeQueueWhy`
  records why a siege wave did or did not queue.
- **2026-11-14** — Once a quad is off the exit tile, a touching cluster
  or 25 ticks ends the file and travel resumes. A follower uses the
  leader's squad size, and the last body walks to a free exit tile.
  A same-room path failure no longer suicides a squad creep or deletes
  the operation. A step onto a side edge, or into a room that is not
  closer to the target, is dropped. `Memory._spawnWhy` records why a
  queued siege body did not spawn.   Boost stock reads `room.store` when
  storage and the terminal do not show the mineral.
- **2026-11-14** — `Memory.dojoDebug === true` records bounded
  rings on `Memory._dbg` (`squad`, `move`, `spawn`, `boost`,
  `combat`, `errors`) through `dbg(channel, obj)`. The flag is off
  unless set, and a call then writes nothing.
- **2026-11-14** — A `shibMove` and the `creep.move` inside it are
  one engine intent. `multi-move` fires only when two of those
  happen in the same tick. The high-level call stays in the detail.
- **2026-11-14** — A siege direction step does not enter a wall.
  A narrow exit files the quad. Bodies already across stop waiting
  on a straggler after 40 ticks. Retreat stays latched until the
  squad has been outside the target for 30 ticks. A remnant below
  quad size outside the target walks home. With `Memory.dojoDebug`,
  `Memory._dbg.assert` records stuck moves, wall steps, squad gaps,
  idle squads, retreat flip-flops, double intents, incomplete paths,
  boosted recycles, and transit stalls. `moved` compares the previous
  tick's room and tile.
- **2026-11-14** — Home departure follows the path to the shared
  exit. A raw step north is not issued onto a structure, a wall, or a
  stationary creep. In the home file, every body targets that exit.
  `Memory._dbg.move` records whether the position changed and what
  was on a direction tile, and a stationary siege creep is logged
  every 10th tick.
- **2026-11-14** — Home movement is the 245c path again. After that
  path runs, a committed quad with every body still in the home room
  steps toward the shared exit, and that step is the last move of the
  tick. For the first 100 ticks after commit, each member's moves are
  appended to `Memory._quadMoveTrace` (400 entries): path, target,
  return code, and fatigue.
- **2026-11-14** — A quad shares one `Game.map.findRoute` exit, stored
  on the leader, so followers cannot pick a different door. After a
  crossing the bodies step off that column and at least 3 inland before
  they re-form. If the square is still open after 15 ticks they travel
  in file. A body inside the target does not step back out unless it is
  retreating, and a body more than one room behind walks that route
  alone. A gather that has everyone in the room departs after its
  timeout instead of waiting on range 3.
  A siege with a boost hold sorts ahead of shuttles, wallers, and
  remotes, and other spawns do not spend the energy it needs.
- **2026-11-13** — Funnel drain and idle remotes. `Memory._funnelRoom` clears when the controller is RCL 8 or the room is no longer a valid sink. Spawn energy level does not keep the job. That room's factory stops unpacking batteries for the funnel. While empire free liquid is negative, funnel upgrade spend stays at 1 WORK and funnel battery unpack stays off. Empire batteries stay at least the energy reserve divided by unpack yield, and never under 5000. A finished RCL 8 sink keeps that unpack hold until free liquid recovers; the room refills from its own harvest. A remote with 0 income, a lost reservation, or 500 ticks hostile or denied stops spawning haulers and builders. An active claim keeps one. Reservers stay when a reservation would restore income. Defenders stay while the room is hostile.   `test/funnel-drain-harness.js`, `test/remote-economics-harness.js`.
- **2026-11-14** — Spawn stall. A 3C hauler no longer ends spawn recovery.
  Named recovery with the bank under a quarter of capacity is spawn
  recovery. Starving rooms cap bodies to what the bank can fill (550 floor,
  300 reboot), defer lab techs and reservers, and queue one affordable
  remote hauler instead of a near-max extra. An unaffordable queue head
  shrinks after 10 ticks if the bank is not rising. Hub and lab tech spend
  terminal energy down to a 1k fee reserve when storage is empty, the room
  is latched, or the bank is short. Recovery rescue prefers the lowest
  liquid room and skips rooms at or above 20k while a poorer room is
  asking. `test/spawn-starve-harness.js`.
- **2026-11-28** — Pre-harvest remote estimator. Candidates are ranked by
  expected net energy per CPU (source regen × uptime, amortized spawn,
  roads/containers, invader/keeper loss, role CPU + pathing) before any
  harvest. Floor 1.5 / restore 2.0, blended with the live window as it
  fills. Exit neighbors and keeper rooms use the same math; drops go
  through `dropRemoteFromColony`. Storage-less colonies keep one remote.
  Heap-cached on the budget/prune cadence. Segment 30 `estNet` / `estCpu`
  / `estEpc`. `test/remote-estimate-harness.js`.
- **2026-11-29** — Spawn queue cannot starve. Each free spawn walks the
  queue until it starts an egg: an item that is skipped, refused, or fails
  `spawnCreep` this tick is passed over for the rest of the tick, so it
  never blocks the items behind it (E36S13 sat on a full 12.9k bank with
  two harvesters missing). A non-energy `spawnCreep` error is kept in
  `Memory._spawnFail[room]` for 5000 ticks. A renew hold needs a
  `renewCreep` on that spawn this tick, or last tick while the same creep
  is still adjacent and asking; a stale `needsRenewal` flag holds nothing.
  An idle military body that takes a wave slot spends no spawn and no
  energy. `test/spawn-gate-starvation-harness.js`.
- **2026-11-30** — SK room lifecycle. One state machine per keeper remote
  (`candidate` → `staffing` → `measured` → `kept` | `parked`). The SKAttacker
  queues only when the room is admitted and civilians queue in the same pass.
  The measured window starts at first harvest, not the probe. A staffing
  timeout parks with reason `staff`. `dropUnchosen` does not extend an
  existing floor hold. A leftover guard is reassigned or recycled after its
  current kill, never immediately at home. Seg30/seg33 publish the state.
  `test/sk-lifecycle-harness.js`, `test/remote-sk-autoprune-harness.js`.
- **2026-12-08** — CPU-drop holds expire. `cpuUnderPressure` is false at
  bucket ≥ 9000; typical CPU is a median after dropping samples above the
  limit. `refreshHolds` does not ratchet forever, caps hold age at 6000 ticks,
  and migrates legacy `_cpuDrop` numbers off. `netHeld` / `admit` check
  `_cpuDrop` before the net-park map. Budget rows follow
  `pickColonyForAdjacentRemote` and veto a foreign reservation.
  `test/cpu-drop-hold-harness.js`.

---

**Last updated:** 2026-12-26
