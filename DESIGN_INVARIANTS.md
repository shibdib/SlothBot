# SlothBot design invariants

## What SlothBot is and how it is structured

SlothBot is Bob "Shibdib" Sardinia's Screeps AI: JavaScript that runs every tick on the Screeps server and controls an empire of rooms (economy, defense, military, expansion). Its goal is a strong, efficient, self-sustaining empire that grows its rooms, earns energy and resources, and fights well, while staying inside the per-tick CPU limit.
Source lives under `default/` (Grunt flattens it into `upload/` for deployment). The entry point is `default/main.js` (`module.exports.loop`).
After a global reset, `main.js` skips a few boot ticks (towers still fire), loads the loop modules on a load tick, then runs setup, tools/cleanup, `new world()`, invariant counters, cache/segment saves and telemetry.
`default/main.world.js` (`World`) groups creeps once per tick into colony creeps (per owning room) and military creeps, then runs energy tracking/ledgers, colony profiles, room state, each owned room's `Colony`, military creeps, power creeps, the HUD, room construction/planning, the global spawn queue, High Command, expansion and diplomacy.
`default/main.colony.js` (`Colony`) runs one owned room: its creeps and tow assignment, defense, creep spawning, labs, links, terminal, observer and factory.
`default/roles/` holds creep role logic (upgrader, hauler, mineral harvester, remote roles, military roles, squads); `default/modules/bodies/` and `default/modules/spawning/` decide body shapes and spawn queues.
`default/modules/pathFinder/` is movement (path caching, traffic, towing); `default/modules/roomPlanner/` plans room layouts; `default/modules/terminal/` runs terminal balancing and the market.
`default/modules/highCommand/` and `default/operations/` plan and run military campaigns and multi-room operations (scout, guard, harass, denial, strongholds); `default/modules/squadEngine.js` drives squad movement.
`default/modules/module.scheduler.js` spreads optional work and never gates defense, towers, military creeps, essential spawning, links, labs or observers. `module.cpuWatch` records per-phase CPU telemetry.
Tests are node harnesses in `test/` (mostly `*-harness.js`); a logic bug fix should add or update a focused harness that covers the bug.

## Standing design invariants

Every change must keep these. The pipeline coder prompt and the diff-review gate load this file.
If a task explicitly asks to change one of these rules, say so in the change description.

- **Upgraders:** once a room has a controller container, upgraders have 0 MOVE parts and are towed into position. Do not add MOVE parts so upgraders can walk in a room with a controller container. Once in place they should rarely if ever move again.
- **Mineral harvesters:** the big 50 WORK, 0 MOVE mineral harvesters stay 0 MOVE and rely on tows. There will never be 50 MOVE creeps to tow them, so an undersized tow creep, or an idle hauler, is the right answer, not adding MOVE parts.
- **CPU bucket:** never touch, spend, or gate behaviour on the CPU bucket outside genuine emergencies.
- **Military:** military / combat creeps and military logic (including towers used for defence) are never CPU-throttled, skipped, or starved when CPU is tight.
- **Ramparts:** ramparts are raised, never cut. Do not lower, cap down, or remove rampart/wall hits or raise logic (unless clearly a test fixture).
- **Scope and quality:** keep the simplest clean fix that solves the root cause. Preserve useful comments. No secrets or token printing. No unrelated refactors mixed into a small fix.
- **Crash fixes:** never make a crash or TypeError go away by wrapping code in try/catch, `safe()` or optional-chaining fallbacks, or speculative null guards. Find which operand is undefined, trace how it becomes undefined, and fix it at its source. Do not add guards to unrelated code paths that are not tied to the demonstrated failure.
  - Existing deliberate isolation boundaries (such as per-creep or per-room loops that catch and log errors) are allowed. Do not add new ones to hide a bug.
  - The regression test must reproduce the real failure with realistic object shapes, failing on `origin/dev` and passing with the fix. Do not use synthetic throwing getters or fake error messages.
  - If you cannot find the root cause, ship nothing for that crash and report it as unresolved rather than masking it.
- **Tests:** a non-trivial logic bug fix adds or updates a focused regression test/harness covering the bug. Pure documentation, config, comment-only or trivial changes do not need one.
