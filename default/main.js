/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 */

// Core globals + prototypes only. World/planner/roles are lazy-loaded after the
// parse tick so a global reset cannot blow tickLimit (see boot skip below).
require("require");
// Season 12 terminal send guard. The install is idempotent, so this is safe even
// when globals.js already installed it.
if (global.installSeason12SendGuard) global.installSeason12SendGuard();
let memWipe, running;
let tools, world, cleanUp;
// Grafana module, loaded on the load tick and retried on a throttled cadence if it fails.
let grafana = null;
// Ticks to skip the Grafana block after a failure. A failure is logged once per window.
const GRAFANA_FAIL_WINDOW = 100;
// Ticks after a global reset that skip the heavy loop (parse/boot + load tick
// budget). The load tick after loadLoopModules() always defers one more tick.
const BOOT_SKIP_TICKS = 3;
// After a failed grafana load, the tick path skips the loader until this many ticks pass.
const GRAFANA_RETRY_TICKS = 1000;
// Multi-room operations compiled on the load tick (isolated from the core loop modules).
const OPERATION_MODULES = [
    'operation.scout',
    'operation.guard',
    'operation.roomDenial',
    'operation.borderPatrol',
    'operation.harass',
    'operation.remoteDenial',
    'operation.stronghold',
];
const segments = require('module.segmentManager');
const profiler = require('tools.profiler');
const cpuWatch = require('module.cpuWatch');
const scheduler = require('module.scheduler');
const memoryPersist = require('module.memoryPersist');

// Reserves below were tuned against a 500 tickLimit. Scale them by the real tickLimit
// so every account keeps the same proportional safety margin.
const REFERENCE_TICK_LIMIT = 500;

function cpuScale() {
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || REFERENCE_TICK_LIMIT;
    return tickLimit / REFERENCE_TICK_LIMIT;
}

function scaledReserve(base) {
    return Math.max(1, Math.round(base * cpuScale()));
}

function ownedMembershipChanged(prevSet, names) {
    if (!prevSet) return true;
    if (prevSet.size !== names.length) return true;
    for (let i = 0; i < names.length; i++) {
        if (!prevSet.has(names[i])) return true;
    }
    return false;
}

function sweepIntelForLostOwnedRooms(ownedSet) {
    if (typeof INTEL === 'undefined' || !INTEL || !ownedSet) return 0;
    let n = 0;
    for (const key in INTEL) {
        if (INTEL[key] && INTEL[key].owner === MY_USERNAME && !ownedSet.has(key)) {
            purgeIntel(key);
            n++;
        }
    }
    return n;
}

function tickLimitHeadroom() {
    const limit = (Game.cpu && Game.cpu.tickLimit) || REFERENCE_TICK_LIMIT;
    return limit - Game.cpu.getUsed();
}

// Preload an optional/telemetry module on the load tick. Returns the module, or null when
// the require fails. A circular or failed require is logged once here and must not stop
// the required loop modules from loading.
function preloadOptional(name) {
    try {
        return require(name);
    } catch (e) {
        log.e(`preload ${name}: ${e && e.message || e}`);
        return null;
    }
}

// Single guarded loader for module.grafana. A partial load (cycle) or a module that
// never set loadedTick is treated as a failure, so callers skip grafana for this global
// instead of throwing on every tick.
// Single accessor for module.grafana. Every load goes through here. A failed or
// incomplete load (throw, circular reference) starts the retry window and returns null.
function loadGrafana() {
    if ((global._grafanaDisabledUntil || 0) > Game.time) return null;
    let mod = null;
    try {
        mod = typeof global.safeRequireOptional === 'function'
            ? global.safeRequireOptional('module.grafana')
            : preloadOptional('module.grafana');
    } catch (e) {
        // A throw (including a circular reference) is a failed load: open the retry window.
        log.e(`grafana load: ${e && e.message || e}`);
        global._grafanaDisabledUntil = Game.time + GRAFANA_RETRY_TICKS;
        return null;
    }
    if (!mod || typeof mod.run !== 'function' || typeof mod.loadedTick !== 'number') {
        log.e('grafana load: module incomplete (missing run or loadedTick)');
        global._grafanaDisabledUntil = Game.time + GRAFANA_RETRY_TICKS;
        return null;
    }
    return mod;
}

function loadLoopModules() {
    if (world) return;
    require('remoteCpu');
    // An operation module that fails to load (e.g. operation.harass) is logged by
    // preloadOptional and must not keep main.world and module.cleanup from loading.
    for (let i = 0; i < OPERATION_MODULES.length; i++) preloadOptional(OPERATION_MODULES[i]);
    // Compile the squad movement engine on the deferred load tick, not
    // mid-creep via a lazy require in role.longbowSquad (that first
    // evaluation after a global reset produced Circular reference errors).
    require('squadEngine');
    // Preload optional/telemetry modules on the load tick so a circular or failed
    // require surfaces once here, not on every tick. Per-tick call sites stay unchanged
    // and hit the module cache.
    // Pure haul sizing helpers that remoteMining re-exports. Loading them here
    // surfaces a failed load once on the load tick.
    preloadOptional('remoteSizing');
    preloadOptional('remoteBudget');
    // remoteCpu.haulRatioFor and remoteBudget read remoteEstimate.windowMature.
    // A failed load here is logged once, not silently read as an immature window.
    preloadOptional('remoteEstimate');
    if (typeof GRAFANA_STATS !== 'undefined' && GRAFANA_STATS) {
        grafana = loadGrafana();
        // Cache the failed load so the tick path does not call the loader every tick.
        if (!grafana) global._grafanaDisabledUntil = Game.time + GRAFANA_RETRY_TICKS;
        // Resolve the lazy dependencies now, so a circular or failed dependency is logged
        // once on the load tick instead of throwing inside the first stats tick.
        if (grafana && typeof grafana.warmDeps === 'function' && tickLimitHeadroom() >= 50) {
            try {
                const missing = grafana.warmDeps();
                if (missing && missing.length) log.e(`grafana deps unavailable: ${missing.join(',')}`);
            } catch (e) {
                log.e(`grafana warmDeps: ${e && e.message || e}`);
                grafana = null;
                global._grafanaDisabledUntil = Game.time + GRAFANA_RETRY_TICKS;
            }
        }
    }
    preloadOptional('invariants');
    preloadOptional('harassUtils');
    preloadOptional('planStore');
    preloadOptional('snapStore');
    // One shared SK sizing helper: the spawn-need check and the body builder must
    // both use these so the needed count and the body size cannot drift apart.
    const skSizing = preloadOptional('skSizing');
    if (skSizing) {
        global.skAvoidTicks = skSizing.skAvoidTicks;
        global.skHarvesterWork = skSizing.skHarvesterWork;
        global.skHaulerCarry = skSizing.skHaulerCarry;
        global.skHaulerCarryChunks = skSizing.skHaulerCarryChunks;
    } else {
        log.e('skSizing unavailable: SK harvester and hauler sizing will diverge');
    }
    // SK combat decisions (guard/follower TTK). remoteMining re-exports these names.
    preloadOptional('skCombat');
    tools = require("tools.misc");
    world = require('main.world');
    cleanUp = require('module.cleanup');
}

function pruneRetiredOps(table) {
    if (!table) return;
    for (const key in table) {
        if (!table[key]) delete table[key];
    }
}

function requestBootSegments() {
    try {
        segments.init();
    } catch (e) { /* boot tick */
    }
}

// One corrupt-object sweep per tick. bootTickTowers can run after the loop's own
// sweep (cooldown and pixel ticks); a second call would advance the slice cursor
// twice or repeat a full pass. The full pass after a global reset is decided
// inside the sweep from ticksSinceLastGlobalReset.
function sweepCorruptOnce() {
    if (!global.sweepCorruptOwnedStructures || global._corruptSweepTick === Game.time) return;
    global._corruptSweepTick = Game.time;
    global.sweepCorruptOwnedStructures();
}

// Towers still fire on parse/boot ticks so a global reset does not leave rooms undefended.
function bootTickTowers() {
    if (tickLimitHeadroom() < scaledReserve(30)) return;
    try {
        sweepCorruptOnce();
        const towerCtrl = require('module.towerController');
        for (const name in Game.rooms) {
            if (tickLimitHeadroom() < scaledReserve(15)) break;
            const room = Game.rooms[name];
            if (!room || !room.controller || !room.controller.my) continue;
            const towers = room.towers;
            if (!towers || !towers.length) continue;
            towerCtrl.towerController(room);
        }
    } catch (e) {
        console.log(`Boot tick towers: ${e}`);
    }
}

function logBootSkip(reason) {
    const used = (Game.cpu && Game.cpu.getUsed) ? Game.cpu.getUsed() : 0;
    const limit = (Game.cpu && Game.cpu.tickLimit) || REFERENCE_TICK_LIMIT;
    const msg = `Global reset ${reason} (CPU ${used.toFixed(1)}/${limit})`;
    if (typeof log !== 'undefined' && log.a) log.a(msg);
    else console.log(msg);
}

module.exports.ownedMembershipChanged = ownedMembershipChanged;
module.exports.sweepIntelForLostOwnedRooms = sweepIntelForLostOwnedRooms;

module.exports.loop = function () {
    const cpuAtLoopStart = Game.cpu.getUsed();
    try {
        const m0 = Game.cpu.getUsed();
        try {
            tryInitSameMemory();
        } catch (e) {
            // Memory init must not abort the tick: boot-skip, towers and segment requests still run.
            log.e(`tryInitSameMemory: ${e && e.message || e}`);
        }
        const memInitCpu = Game.cpu.getUsed() - m0;
        global._cpuPre = {tick: Game.time, pre: cpuAtLoopStart, memInit: memInitCpu};
        cpuWatch.startTick();

        try {
        // First BOOT_SKIP_TICKS loops after this global: require("require") already paid
        // parse + globals(). Running World/intel/roles on these ticks with cold caches is
        // what trips "Script execution timed out: CPU time limit reached". Skip the heavy
        // loop for the whole window; towers and segment requests still run on each tick.
        const bootSkipped = global._postResetBootSkip || 0;
        if (bootSkipped < BOOT_SKIP_TICKS) {
            global._postResetBootSkip = bootSkipped + 1;
            requestBootSegments();
            bootTickTowers();
            logBootSkip(`boot tick ${bootSkipped + 1}/${BOOT_SKIP_TICKS} — skipped main loop`);
            return;
        }

        if (!world) {
            // A failed module load must not abort the tick. world stays unset, so the next tick retries.
            let loadFailed = false;
            try {
                loadLoopModules();
            } catch (e) {
                loadFailed = true;
                log.e(`loadLoopModules: ${e && e.message || e}`);
                if (e && e.stack) log.d(e.stack);
            }
            // World/planner parse leaves an unknown amount of tickLimit behind, and the
            // first full loop after it runs on cold caches. Always defer the loop one tick.
            // This defer is unconditional, including a successful retry after a failed load.
            requestBootSegments();
            bootTickTowers();
            logBootSkip(loadFailed
                ? 'load tick — module load failed, retrying next tick'
                : 'load tick — world parsed, deferred loop');
            return;
        }

        if (PROFILER_ENABLED && !global._profilerEnabled) {
            profiler.enable();
            global._profilerEnabled = true;
        }

        profiler.wrap(function () {
            // Purge broken owner refs before any room.find() rebuilds driver FIND caches.
            // Scheduled sweep: full pass after reset, otherwise a bounded slice per tick.
            sweepCorruptOnce();
            // The engine sets room.storage/terminal to ANY storage/terminal, so a
            // claimed room's leftover enemy store looked like our bank. Park them on
            // _hostileStorage/_hostileTerminal; hostileLootTargets drains them.
            for (const rn in Game.rooms) {
                const r = Game.rooms[rn];
                if (!r.controller || !r.controller.my) continue;
                if (r.storage && !r.storage.my) {
                    r._hostileStorage = r.storage;
                    r.storage = undefined;
                }
                if (r.terminal && !r.terminal.my) {
                    r._hostileTerminal = r.terminal;
                    r.terminal = undefined;
                }
            }

            // CPU Bucket Cooldown Check
            if (!Memory.cpuTracking) Memory.cpuTracking = {};
            if (!Memory.targetRooms) Memory.targetRooms = {};
            if (!Memory.auxiliaryTargets) Memory.auxiliaryTargets = {};
            // A retired or superseded operation must not stay counted as an active link.
            // Entries set to undefined/null by a retire path keep their key in for..in and
            // Object.keys, so drop them here.
            pruneRetiredOps(Memory.targetRooms);
            pruneRetiredOps(Memory.auxiliaryTargets);
            const cpuTracking = Memory.cpuTracking;
            const currentBucket = Game.cpu.bucket;

            if (cpuTracking.cooldown) {
                if (cpuTracking.cooldown + 50 < Game.time || currentBucket > BUCKET_MAX * 0.5) {
                    log.a(`CPU cooldown ended. Bucket: ${currentBucket}`);
                    delete Memory.cpuTracking.cooldown;
                } else {
                    // Bucket rebuild skips the rest of the tick. Towers still fire.
                    bootTickTowers();
                    return;
                }
            } else if (currentBucket < BUCKET_MAX * 0.01) {
                const cooldown = Game.time;
                let {roomPenalty = 0, bucketIssueCount = 0} = Memory.cpuTracking || {};
                if (bucketIssueCount >= 50) {
                    log.e('Bucket Issue Count Exceeded');
                    roomPenalty = Game.time;
                    bucketIssueCount = 0;
                }
                Memory.cpuTracking = {
                    cooldown,
                    bucketIssueCount: bucketIssueCount + 1,
                    roomPenalty: roomPenalty
                };
                log.a('CPU Bucket Too Low - Cooldown Initiated');
                bootTickTowers();
                return;
            } else if (currentBucket === BUCKET_MAX && Memory.cpuTracking.bucketIssueCount > 0) Memory.cpuTracking.bucketIssueCount--;

            // Owned-room list: full scan when visibility changes, every 50 ticks, or if
            // an existing entry was lost. Avoid Object.values(Game.rooms) every tick.
            {
                let visibleCount = 0;
                for (const _n in Game.rooms) visibleCount++;
                const visibilityChanged = global._lastVisibleRoomCount !== visibleCount;
                global._lastVisibleRoomCount = visibleCount;
                let listStale = !global.MY_ROOMS || !global.MY_ROOMS.length || !global.MAX_LEVEL
                    || Game.time % 50 === 0
                    || visibilityChanged;
                if (!listStale && global.MY_ROOMS) {
                    for (let i = 0; i < global.MY_ROOMS.length; i++) {
                        const r = Game.rooms[global.MY_ROOMS[i]];
                        if (!r || !r.controller || !r.controller.my) {
                            listStale = true;
                            break;
                        }
                    }
                }
                if (listStale) {
                    const ownedRooms = [];
                    for (const name in Game.rooms) {
                        const r = Game.rooms[name];
                        if (r.controller && r.controller.my) ownedRooms.push(r);
                    }
                    if (ownedRooms.length) {
                        const names = [];
                        for (let i = 0; i < ownedRooms.length; i++) names.push(ownedRooms[i].name);
                        const prevSet = global.MY_ROOM_SET;
                        const ownedChanged = ownedMembershipChanged(prevSet, names);
                        global.MY_ROOMS = names;
                        global.MY_ROOM_SET = new Set(names);
                        global.MAX_LEVEL = Math.max(...ownedRooms.map((r) => r.controller.level));
                        // Visibility of remotes/scouts used to walk every INTEL key.
                        // Sweep after retrieveIntel actually loads; INTEL is empty on the
                        // first ticks after a global reset.
                        if (ownedChanged) global._intelOwnedSweepPending = true;
                    }
                }
            }

            // Initialize Intel Cache
            if (!segments.retrieveIntel()) return;
            if (global._intelOwnedSweepPending && segments.intelLoaded && segments.intelLoaded()) {
                if (global.MY_ROOM_SET) sweepIntelForLostOwnedRooms(global.MY_ROOM_SET);
                global._intelOwnedSweepPending = false;
            }

            // Initialize Pathing Cache
            if (!segments.retrievePathing()) return;

            // Room plans (segments 40-49): load after reset, getters, migration.
            try {
                require('planStore').tick();
            } catch (e) {
                log.e(`planStore: ${e && e.message || e}`);
            }
            // Built-structure snapshots (segments 45-49), same pattern.
            try {
                require('snapStore').tick();
            } catch (e) {
                log.e(`snapStore: ${e && e.message || e}`);
            }

            // Auto Respawn Logic — Game.spawns / Game.creeps, not a full Game.structures walk.
            if (!running) {
                const ownedRoom = (global.MY_ROOMS && global.MY_ROOMS.length)
                    ? Game.rooms[global.MY_ROOMS[0]]
                    : null;
                let spawnCount = 0;
                for (const _id in Game.spawns) spawnCount++;
                let creepCount = 0;
                for (const _n in Game.creeps) creepCount++;

                if (ownedRoom && ownedRoom.controller && ownedRoom.controller.level === 1
                    && ((!spawnCount && !creepCount) || (spawnCount === 1 && !creepCount))) {
                    if (!memWipe) {
                        resetMemory();
                        memWipe = true;
                    }
                    if (!spawnCount) {
                        require('module.roomPlanner').buildRoom(ownedRoom);
                        return;
                    }
                } else if (spawnCount) {
                    running = true;
                }
            }

            // Pixel Farming
            if (PIXEL_FARM && ['shard0', 'shard1', 'shard2', 'shard3', 'shardX'].includes(Game.shard.name)) {
                const pixelRoom = Game.rooms[MY_ROOMS[0]];
                return require('module.pixelFarm').farm(pixelRoom);
            }

            // Pixel Generation (Every 100 Ticks). The rest of the tick is skipped
            // so the bucket can refill, but towers still run.
            if (
                GENERATE_PIXELS &&
                (!Memory.lastPixel || Memory.lastPixel + 100 < Game.time) &&
                currentBucket >= PIXEL_CPU_COST &&
                !MY_ROOMS.some((r) => INTEL[r] && INTEL[r].threatLevel)
            ) {
                bootTickTowers();
                log.i('Pixel Generated');
                Game.cpu.generatePixel();
                Memory.lastPixel = Game.time;
                if (!global._grafanaPixelTicks) global._grafanaPixelTicks = [];
                global._grafanaPixelTicks.push(Game.time);
                return;
            }

            scheduler.beginTick();
            // Bills startTick through MY_ROOMS, intel/pathing retrieve, plan/snap stores,
            // auto-respawn, pixel checks, and beginTick to 'setup' (not to 'tools').
            cpuWatch.mark('setup');

            // Miscellaneous Tools
            try {
                // roomLimit / worldTasks are still unused. Military (15% of the
                // limit) is written and read by militaryBudget. Bucket gating
                // for optional work stays in module.scheduler.
                tools.tickLength();
                tools.cleanMemory();
                tools.status();
                populateLOANlist();
                cleanUp.cleanup();
            } catch (e) {
                log.e(`main tools: ${e && e.message || e}`);
                if (e && e.stack) log.d(e.stack);
                try {
                    require('dojoDebug').dbg('errors', {module: 'main.tools', message: e && (e.message || String(e)), stack: e && e.stack});
                } catch (ignore) { /* debug must not change the tick */ }
            }

            // Tools phase is billed here, after the tools try/catch (also on throw).
            cpuWatch.mark('tools');

            // Intent census install (telemetry only). Own try so a throw cannot skip world.
            try {
                cpuWatch.censusBegin();
            } catch (e) { /* census is telemetry only */
            }

            // World
            try {
                cpuWatch.mark('world');
                new world();
            } catch (e) {
                log.e(`World: ${e && e.message || e}`);
                if (e && e.stack) log.d(e.stack);
                try {
                    require('dojoDebug').dbg('errors', {module: 'main.world', message: e && (e.message || String(e)), stack: e && e.stack});
                } catch (ignore) { /* debug must not change the tick */ }
            }

            // Intent census restore (telemetry only). Runs even if world threw.
            try {
                cpuWatch.censusEnd();
            } catch (e) { /* census is telemetry only */
            }

            // Invariant counters run after world so room getters are already warm.
            try {
                require('invariants').run();
            } catch (e) {
                log.e('invariants: ' + (e && e.message || e));
            }

            // Save Caches
            try {
                cpuWatch.mark('save');
                segments.storeIntel();
                segments.storePathing();
                segments.storeAllyRequests();
                require('planStore').flush();
                require('snapStore').flush();
                // Optional work: skip (and do not even compile the module) on a tight tick.
                if (tickLimitHeadroom() >= scaledReserve(100)) {
                    try { const net = require('pathNetwork'); net.run(); net.flush(); } catch (e) { log.e('pathNetwork: ' + (e && e.message || e)); }
                }
            } catch (e) {
                log.e(`saving caches: ${e && e.message || e}`);
                if (e && e.stack) log.d(e.stack);
            }

            // Grafana / PandaScreeps: numbers-only JSON into segment 30; transfer log on 31.
            // module.monitor writes the compact health summary to segment 32 on this same tick.
            // After world + energy snapshots; before endTick so the phase is billed.
            // sample() is cheap (phase deltas / spawn busy / spend); collect stays on the write tick.
            // A failure here is logged, not swallowed: a silent throw would stop
            // the budget pass and leave remote holds stale.
            // Separate guards: a foldTick failure must not skip the budget pass.
            try {
                require('remoteCpu').foldTick();
            } catch (e) {
                log.e('remoteCpu: ' + (e && e.message || e));
                if (e && e.stack) log.d(e.stack);
            }
            try {
                require('remoteBudget').refresh();
            } catch (e) {
                log.e('remoteBudget: ' + (e && e.message || e));
                if (e && e.stack) log.d(e.stack);
            }
            const grafanaCoolingDown = global._grafanaFailTick !== undefined
                && Game.time - global._grafanaFailTick < GRAFANA_FAIL_WINDOW;
            if (typeof GRAFANA_STATS !== 'undefined' && GRAFANA_STATS && !grafanaCoolingDown
                && tickLimitHeadroom() >= scaledReserve(40)) {
                try {
                    // A failed load is retried by safeRequireOptional at most once per window, not every tick.
                    const grafanaRetryOpen = (global._grafanaDisabledUntil || 0) <= Game.time;
                    if (!grafana && grafanaRetryOpen) {
                        grafana = loadGrafana();
                        if (!grafana) global._grafanaDisabledUntil = Game.time + GRAFANA_RETRY_TICKS;
                    }
                    if (grafana) {
                        const gs0 = Game.cpu.getUsed();
                        grafana.sample();
                        if (typeof grafana.stepCollect === 'function') grafana.stepCollect();
                        global._grafanaSampleCpu = {tick: Game.time, cpu: Game.cpu.getUsed() - gs0};
                        if (grafana.shouldRun()) {
                            cpuWatch.mark('graf');
                            const gw0 = Game.cpu.getUsed();
                            try {
                                grafana.run();
                            } finally {
                                // Billed to this tick's completed record (job grafana.write).
                                // grafana.sample() ingests it on the following tick, so the
                                // write cost lands in the next window.
                                cpuWatch.noteWriteCpu(Game.cpu.getUsed() - gw0);
                            }
                        }
                    }
                } catch (e) {
                    // Skip the block until the window passes. The first throw in a window is the only log.
                    global._grafanaFailTick = Game.time;
                    // Drop the cached module and start the shared retry window, so the next
                    // access goes through loadGrafana() and does not re-throw every tick.
                    grafana = null;
                    global._grafanaDisabledUntil = Game.time + GRAFANA_RETRY_TICKS;
                    log.e(`grafana: ${e && e.message || e}`);
                    if (e && e.stack) log.d(e.stack);
                }
            }
        });
        } finally {
            // After cpuWatch.endTick and grafana's write. This is the last setActiveSegments of the tick,
            // so a retry earlier in the tick cannot leave 32 off the list.
            const f0 = Game.cpu.getUsed();
            cpuWatch.endTick();
            const f1 = Game.cpu.getUsed();
            try {
                segments.pinActive();
            } catch (e) { /* segment request is best-effort */
            }
            const f2 = Game.cpu.getUsed();
            finishMemory();
            const f3 = Game.cpu.getUsed();
            global._cpuTail = {tick: Game.time, endTick: f1 - f0, pin: f2 - f1, finish: f3 - f2, end: f3};
        }
    } catch (e) {
        log.e(`Error Caught - ${e && e.message || e}`);
        if (e && e.stack) log.d(e.stack);
        try {
            cpuWatch.endTick();
        } catch (e2) { /* ignore */
        }
        try {
            segments.pinActive();
        } catch (e2) { /* segment request is best-effort */
        }
        try {
            finishMemory();
        } catch (e3) { /* ignore */
        }
    }
};

// Hot ticks skip the engine's end-of-tick Memory stringify. The decision
// runs after cpuWatch so the save includes this tick's bookkeeping.
function finishMemory() {
    if (global._memPersistTick === Game.time) return;
    global._memPersistTick = Game.time;
    try {
        let sinceReset = null;
        if (global.ticksSinceLastGlobalReset) sinceReset = global.ticksSinceLastGlobalReset();
        const cpu = Game.cpu || {};
        // Spawning eggs carry fresh Memory.creeps entries. finishTick forces a
        // save until each egg has been persisted once.
        const eggs = [];
        for (const spawnName in Game.spawns) {
            const sp = Game.spawns[spawnName];
            if (sp && sp.spawning && sp.spawning.name) eggs.push(sp.spawning.name);
        }
        memoryPersist.finishTick({
            time: Game.time,
            eggs: eggs,
            used: cpu.getUsed ? cpu.getUsed() : 0,
            // A missing cpu.limit means the API is unavailable, not a real budget.
            limit: cpu.limit || 1,
            tickLimit: cpu.tickLimit || REFERENCE_TICK_LIMIT,
            bucket: cpu.bucket,
            sinceSave: memoryPersist.sinceSave(Game.time),
            cooldown: !!(Memory.cpuTracking && Memory.cpuTracking.cooldown),
            pixel: Memory.lastPixel === Game.time,
            statsWrite: memoryPersist.statsWriteDue(
                Game.time,
                sinceReset,
                typeof GRAFANA_STATS !== 'undefined' && !!GRAFANA_STATS,
                typeof GRAFANA_INTERVAL === 'number' ? GRAFANA_INTERVAL : 20
            ),
            rawMemory: typeof RawMemory !== 'undefined' ? RawMemory : null,
        });
    } catch (e) {
        // Leave _parsed set so the engine still saves, but surface the failure
        // instead of swallowing it silently.
        try {
            log.e(`finishMemory: ${e && e.message || e}`);
            if (e && e.stack) log.d(e.stack);
        } catch (ignore) { /* logging must not change the tick */
        }
    }
}

global.resetMemory = function () {
    log.a('Memory Wipe Initiated');
    RawMemory.set('{}');
    Memory.creeps = {};
    Memory.rooms = {};
    Memory.flags = {};
    Memory.spawns = {};
    Memory.targetRooms = {};
    Memory.auxiliaryTargets = {};
}

global.lastMemoryTick = undefined;

// Operator switch: mark a room as intentionally thin so the soft storageLow flag stops escalating.
// Usage: monitorAcceptLow('E1N1', true) / monitorAcceptLow('E1N1', false)
global.monitorAcceptLow = function (roomName, on) {
    if (!Memory._monAcceptedLow) Memory._monAcceptedLow = {};
    if (on) Memory._monAcceptedLow[roomName] = 1;
    else delete Memory._monAcceptedLow[roomName];
    log.a(`monitor: ${roomName} accepted-low=${!!on}`);
};

function tryInitSameMemory() {
    // A tick gap with the same global keeps the heap copy, including writes
    // the skipped save never stored. Only a new global parses RawMemory.
    if (memoryPersist.memorySourceFor(global.LastMemory, lastMemoryTick, Game.time) === 'heap') {
        delete global.Memory
        global.Memory = global.LastMemory
        RawMemory._parsed = global.LastMemory
    } else {
        const c0 = Game.cpu.getUsed();
        Memory;
        global._memParse = {cpu: Game.cpu.getUsed() - c0, tick: Game.time};
        global.LastMemory = RawMemory._parsed
    }
    lastMemoryTick = Game.time
}

