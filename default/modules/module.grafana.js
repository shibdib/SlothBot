/*
 * PandaScreeps Grafana exporter.
 *
 * Reads heap snapshots the bot already computes (energyInfo, energyDiag,
 * cpuWatch, banker, readiness, ops) and writes numbers-only JSON to a
 * memory segment. PandaScreeps: source=segment 30 (grafana.pandascreeps.com).
 * Segment 31 is a rolling JSON array of terminal transfers (newest 200,
 * under 100KB). Each row includes the terminal energy fee.
 * Segment 32 is the compact monitor summary (module.monitor), same tick.
 * Segment storage keeps the blob out of main Memory stringify.
 *
 * Cheap every-tick sample() folds CPU phase deltas, spawn busy, and energy
 * event spend into a heap window. Expensive keys (roles, minerals, defense,
 * rclEta, heap) run only on the write tick. Existing keys keep their meaning.
 *
 * Console: grafanaStatus()  grafanaTest()
 */

// Lazy module proxy: the dependency is required on first property access, not at load time,
// so a dependency that requires module.grafana back cannot create a load-time cycle.
// A CPU timeout is transient. It must not be cached as a dependency failure.
function isTransientError(e) {
    const msg = String((e && e.message) || e || '');
    return /timeout|CPU time limit/i.test(msg);
}

function lazyModule(name) {
    let mod = null;
    // True while require(name) is running. A dependency that touches this proxy during
    // its own load (a cycle back into module.grafana) must not start a nested require.
    let loading = false;
    return new Proxy({}, {
        get: function (_target, key) {
            if (!mod) {
                if (loading) {
                    // A cycle back into this proxy is a failed load, not a transient one: open the shared retry window.
                    if (typeof global !== 'undefined') {
                        const now = typeof Game !== 'undefined' && Game ? Game.time : 0;
                        global._grafanaDisabledUntil = now + GRAFANA_DISABLE_TICKS;
                    }
                    throw new Error(`lazyModule ${name}: circular access while loading`);
                }
                // No failure cache: a failed load is retried on the next access. Callers gate retries by CPU headroom.
                loading = true;
                try {
                    mod = require(name);
                } catch (e) {
                    // A non-transient failure opens the shared retry window, so later ticks
                    // do not re-throw the same dependency error. A CPU timeout is not cached.
                    if (!isTransientError(e) && typeof global !== 'undefined') {
                        const now = typeof Game !== 'undefined' && Game ? Game.time : 0;
                        global._grafanaDisabledUntil = now + GRAFANA_DISABLE_TICKS;
                    }
                    throw e;
                } finally {
                    loading = false;
                }
            }
            return mod[key];
        },
    });
}

// Lazy: tools.profiler is required on first use (registerProfiler), not at module load.
const profiler = lazyModule('tools.profiler');
const energyTracker = lazyModule('module.energyTracker');
const readinessMod = lazyModule('hcReadiness');
const getEmpireReadiness = function () {
    return readinessMod.getEmpireReadiness.apply(null, arguments);
};
const state = lazyModule('hcState');
const cpuPhases = lazyModule('cpuPhases');
const memoryPersist = lazyModule('module.memoryPersist');
const remoteCpuMod = lazyModule('remoteCpu');
const remoteBudgetMod = lazyModule('remoteBudget');
const cpuWatchMod = lazyModule('module.cpuWatch');
const termStateMod = lazyModule('termState');

// Warm the lazy dependencies. Each access is isolated so one failing optional
// dependency cannot break the caller. Safe to call repeatedly.
// Returns the names of dependencies that failed to load (empty when all are available).
function warmDeps() {
    const names = ['module.energyTracker', 'hcReadiness', 'hcState', 'cpuPhases', 'module.memoryPersist', 'remoteCpu', 'remoteBudget'];
    const deps = [energyTracker, readinessMod, state, cpuPhases, memoryPersist, remoteCpuMod, remoteBudgetMod];
    const failed = [];
    for (let i = 0; i < deps.length; i++) {
        try {
            void deps[i].__warm;
        } catch (e) { /* optional dependency unavailable */
            failed.push(names[i]);
        }
    }
    return failed;
}

const ROLE_CODE = {core: 0, frontier: 1, launch: 2, outpost: 3};
const OP_CODE = {
    scout: 1, guard: 2, harass: 3, remoteDenial: 4, roomDenial: 5,
    stronghold: 6, borderPatrol: 7, power: 8, commodity: 9, claim: 10,
    clean: 11, rebuild: 12,
};
const PHASE_CODE = {strip: 1, siege: 2, occupy: 3, claim: 4, hold: 5};
const MAX_SEGMENT = 99000;
const HEADROOM = 15;
const MAX_REMOTES = 40;
const MAX_TARGETS = 24;
const TRANSFER_LOG_MAX = 200;
const TRANSFER_LOG_BYTES = 100000;
const BOOK_CAP = 12;
const BOOST_SHORT = 1000;
const CRITICAL_T3 = ['XGHO2', 'XLHO2', 'XZH2O', 'XZHO2', 'XUHO2', 'XLH2O', 'XUH2O', 'XKHO2'];
const HEAP_MB = 1048576;
const SPAWN_IDLE_TICKS = 300;
const PIXEL_HOUR = 3600;
const DOWNGRADE_WARN = 5000;
const SAFE_MODE_DURATION = typeof CONTROLLER_SAFE_MODE_DURATION === 'number' ? CONTROLLER_SAFE_MODE_DURATION : 20000;
const EV_ATTACK = typeof EVENT_ATTACK !== 'undefined' ? EVENT_ATTACK : 1;
const EV_DESTROYED = typeof EVENT_OBJECT_DESTROYED !== 'undefined' ? EVENT_OBJECT_DESTROYED : 2;
const PHASE_SKIP = {end: 1, colony: 1, colonies: 1};
const PHASE_RENAME = {graf: 'stats', start: 'init', world: 'toolsRun'};
const MODULE_NAMES = ['spawning', 'creeps', 'towers', 'links', 'market', 'military', 'planner', 'stats'];
const COLONY_CPU = [
    ['_colonyCreepsCpu', 'creeps'],
    ['_colonySpawnCpu', 'spawning'],
    ['_colonyDefenseCpu', 'towers'],
    ['_colonyLinkCpu', 'links'],
    ['_colonyTermCpu', 'market'],
    ['_colonyLabCpu', 'labs'],
    ['_colonyObsCpu', 'observer'],
    ['_colonyFacCpu', 'factory'],
];
const KEY_UNSAFE = /[^A-Za-z0-9_]/g;

// Ticks to hold module.grafana off after a dependency load fails (matches main.js GRAFANA_RETRY_TICKS).
const GRAFANA_DISABLE_TICKS = 1000;

const POST_RESET_DEFAULT = 150;
const INFO_FIELDS = ['income', 'expense', 'spare', 'trend'];
const DIAG_FIELDS = ['rawEnergy', 'stockEnergy', 'rawPct', 'stockPct'];
const EMPIRE_ENERGY_FIELDS = ['income', 'expense', 'spare', 'stockEnergy', 'rawEnergy'];

const last = {tick: 0, cpu: 0, bytes: 0, skipped: ''};

let mineralWatch = null;
// global._errTotal seen by the previous collect(). Lost on global reset together with the counter.
let lastErrTotal = null;

function enabled() {
    if (typeof GRAFANA_STATS === 'undefined' || !GRAFANA_STATS) return false;
    // Honor the shared retry window set by main.js after a failed load.
    const now = typeof Game !== 'undefined' && Game ? Game.time : 0;
    return !((global._grafanaDisabledUntil || 0) > now);
}

function segmentId() {
    const id = typeof GRAFANA_SEGMENT === 'number' ? GRAFANA_SEGMENT : 30;
    return id >= 0 && id <= 99 ? id : 30;
}

function transferSegmentId() {
    const id = typeof GRAFANA_TRANSFER_SEGMENT === 'number' ? GRAFANA_TRANSFER_SEGMENT : 31;
    if (!(id >= 0 && id <= 99) || id === segmentId()) return -1;
    if (id <= 3 || id === 69 || id === 70 || id === 90) return -1;
    return id;
}

function interval() {
    const n = typeof GRAFANA_INTERVAL === 'number' ? GRAFANA_INTERVAL : 20;
    return n > 0 ? n : 20;
}

function num(v) {
    const x = +v;
    return isFinite(x) ? x : 0;
}

function round1(v) {
    return Math.round(num(v) * 10) / 10;
}

function pathingOut(win) {
    const p = win && win.pathing;
    const n = p && p.n > 0 ? p.n : 0;
    if (!n) return null;
    const avg = (v) => round1((v || 0) / n);
    const out = {
        searchCpu: avg(p.searchCpu),
        searches: avg(p.searches),
        ops: Math.round((p.ops || 0) / n),
        incomplete: avg(p.incomplete),
        skipped: avg(p.skipped),
        cacheHits: avg(p.cacheHits),
        cacheMisses: avg(p.cacheMisses),
        routeHits: avg(p.routeHits),
        routeFinds: avg(p.routeFinds),
        stuckRepaths: avg(p.stuckRepaths),
        matrixClones: avg(p.matrixClones),
        matrixBuilds: avg(p.matrixBuilds),
        matrixReuses: avg(p.matrixReuses),
        forcedRepaths: avg(p.forcedRepaths),
        repathBackoffSkips: avg(p.repathBackoffSkips),
        arrived: avg(p.arrived),
        hauledPathHits: avg(p.hauledPathHits),
        hauledPathInvalidations: avg(p.hauledPathInvalidations),
        suffixHits: avg(p.suffixHits),
        towerMatrix: avg(p.towerMatrix),
        breachMatrix: avg(p.breachMatrix),
        cacheEntries: p.cacheEntries || 0,
        cacheBytes: p.cacheBytes || 0,
        segBytes: p.segBytes || 0,
    };
    if (p.x) for (const k in p.x) out[k] = avg(p.x[k]);
    return out;
}

function round4(v) {
    return Math.round(num(v) * 10000) / 10000;
}

function keyName(s) {
    if (s == null || s === '') return 'unknown';
    const k = String(s).replace(KEY_UNSAFE, '_');
    return k || 'unknown';
}

function memG() {
    if (!Memory._grafana) Memory._grafana = {};
    return Memory._grafana;
}

function lastSpawnMap() {
    if (!global._grafanaLastSpawn) global._grafanaLastSpawn = Object.create(null);
    return global._grafanaLastSpawn;
}

function shouldRun() {
    if (!enabled()) return false;
    if (Game.time % interval() !== memoryPersist.statsPhase(interval())) return false;
    if (global.ticksSinceLastGlobalReset && global.ticksSinceLastGlobalReset() < 10) return false;
    return true;
}

function storeEnergy(store, resource) {
    if (!store) return 0;
    return num(store[resource]);
}

function emptyWin() {
    return {
        n: 0,
        lastSample: 0,
        phases: Object.create(null),
        spawnBusy: Object.create(null),
        spawnSlots: Object.create(null),
        cpuSum: 0,
        cpuN: 0,
        spend: Object.create(null),
        events: {
            creepsKilled: 0, creepsLost: 0, structuresLost: 0, safeModeActivated: 0,
            creepsLostByRole: Object.create(null),
            creepsLostByRoom: Object.create(null),
        },
        safeRooms: Object.create(null),
        transfers: 0,
        pathing: emptyPathing(),
    };
}

function emptyPathing() {
    return {
        n: 0, searchCpu: 0, searches: 0, ops: 0, incomplete: 0, skipped: 0,
        cacheHits: 0, cacheMisses: 0, routeHits: 0, routeFinds: 0,
        stuckRepaths: 0, matrixClones: 0, matrixBuilds: 0, matrixReuses: 0,
        forcedRepaths: 0, repathBackoffSkips: 0, arrived: 0,
        hauledPathHits: 0, hauledPathInvalidations: 0, suffixHits: 0,
        towerMatrix: 0, breachMatrix: 0,
        x: {},
    };
}

function getWin() {
    if (!global._grafanaWin) global._grafanaWin = emptyWin();
    const w = global._grafanaWin;
    if (!w.events) w.events = emptyWin().events;
    if (!w.events.creepsLostByRole) w.events.creepsLostByRole = Object.create(null);
    if (!w.events.creepsLostByRoom) w.events.creepsLostByRoom = Object.create(null);
    if (!w.safeRooms) w.safeRooms = Object.create(null);
    if (w.transfers == null) w.transfers = 0;
    if (w.cpuN == null) {
        w.cpuSum = 0;
        w.cpuN = 0;
    }
    if (!w.pathing) w.pathing = emptyPathing();
    return w;
}

function resetWin() {
    global._grafanaWin = emptyWin();
}

function addPhase(win, name, spent) {
    if (!name || !(spent > 0) || !isFinite(spent)) return;
    win.phases[name] = (win.phases[name] || 0) + spent;
}

const SPEND_KINDS = ['upgrade', 'build', 'repair', 'towers', 'link', 'factory', 'terminal', 'boost', 'nuke', 'power', 'attrition', 'renewal'];

function spendBag(win, roomName) {
    let bag = win.spend[roomName];
    if (!bag) bag = win.spend[roomName] = {};
    for (let i = 0; i < SPEND_KINDS.length; i++) {
        const k = SPEND_KINDS[i];
        if (bag[k] == null) bag[k] = 0;
    }
    return bag;
}

function sample() {
    if (!enabled()) return;
    const win = getWin();
    if (win.lastSample === Game.time) return;

    let pd = null;
    const h = global._cpuWatchHeap;
    if (h && h.tick === Game.time && h.phases) {
        try {
            pd = cpuPhases.phaseDeltas(h.phases, Game.cpu.getUsed(), PHASE_SKIP, PHASE_RENAME);
            for (const key in pd.deltas) addPhase(win, key, pd.deltas[key]);
        } catch (e) {
            pd = null;
        }
    }

    const pre = global._cpuPre;
    if (pre && pre.tick === Game.time) {
        addPhase(win, 'preLoop', pre.pre);
        addPhase(win, 'memInit', pre.memInit);
    }
    const tail = global._cpuTail;
    if (tail && tail.tick === Game.time - 1) {
        addPhase(win, 'pinActive', tail.pin);
        addPhase(win, 'endTick', tail.endTick);
        addPhase(win, 'finishMem', tail.finish);
    }
    try {
        const mv = cpuWatchMod.moveSnapshot();
        addPhase(win, 'creeps:move', mv.cpu);
        const ps = cpuWatchMod.pathingSnapshot();
        addPhase(win, 'creeps:pfSearch', ps.cpu);
    } catch (e) { /* boot */
    }

    let colonyAttributed = 0;
    const owned = global.MY_ROOMS;
    if (owned) {
        for (let i = 0; i < owned.length; i++) {
            const name = owned[i];
            const room = Game.rooms[name];
            if (!room) continue;
            for (let j = 0; j < COLONY_CPU.length; j++) {
                const v = room[COLONY_CPU[j][0]];
                addPhase(win, COLONY_CPU[j][1], v);
                if (typeof v === 'number' && isFinite(v)) colonyAttributed += v;
            }
            const spawns = room.spawns;
            if (spawns && spawns.length) {
                let slots = 0;
                let busy = 0;
                for (let s = 0; s < spawns.length; s++) {
                    const spawn = spawns[s];
                    if (!spawn) continue;
                    slots++;
                    if (spawn.spawning) busy++;
                }
                if (slots) {
                    win.spawnSlots[name] = (win.spawnSlots[name] || 0) + slots;
                    win.spawnBusy[name] = (win.spawnBusy[name] || 0) + busy;
                    if (busy) lastSpawnMap()[name] = Game.time;
                }
            }
            let flow = null;
            try {
                flow = energyTracker.snapshot(name).last;
            } catch (e) {
                flow = null;
            }
            if (flow) {
                const bag = spendBag(win, name);
                bag.upgrade += num(flow.upg);
                bag.build += num(flow.bld);
                bag.repair += num(flow.rpr);
                bag.towers += num(flow.twr);
                bag.link += num(flow.lnk);
                bag.factory += num(flow.factory);
                bag.terminal += num(flow.terminal);
                bag.boost += num(flow.boost);
                bag.nuke += num(flow.nuke);
                bag.power += num(flow.power);
                bag.attrition += num(flow.attrition);
                bag.renewal += num(flow.renewal);
            }
            const ctrl = room.controller;
            if (ctrl && ctrl.my && ctrl.safeMode && ctrl.safeMode >= SAFE_MODE_DURATION - 1) {
                if (!win.safeRooms[name]) {
                    win.safeRooms[name] = 1;
                    win.events.safeModeActivated++;
                }
            }
        }
    }

    if (pd && pd.colonyWall != null) {
        addPhase(win, 'colonyOther', pd.colonyWall - colonyAttributed);
    }

    for (const rName in Game.rooms) {
        foldEvents(Game.rooms[rName], win);
    }

    try {
        const used = termStateMod.usedTerminals;
        if (used) {
            for (const k in used) {
                if (used[k] && used[k].tick === Game.time) win.transfers++;
            }
        }
    } catch (e) { /* boot */
    }

    try {
        const snap = cpuWatchMod.pathingSnapshot();
        const p = win.pathing;
        p.n++;
        p.searchCpu += snap.cpu || 0;
        p.searches += snap.searches || 0;
        p.ops += snap.ops || 0;
        p.incomplete += snap.incomplete || 0;
        p.skipped += snap.skipped || 0;
        p.cacheHits += snap.cacheHits || 0;
        p.cacheMisses += snap.cacheMisses || 0;
        p.routeHits += snap.routeHits || 0;
        p.routeFinds += snap.routeFinds || 0;
        p.stuckRepaths += snap.stuckRepaths || 0;
        p.matrixClones += snap.matrixClones || 0;
        p.matrixBuilds += snap.matrixBuilds || 0;
        p.matrixReuses += snap.matrixReuses || 0;
        p.forcedRepaths += snap.forcedRepaths || 0;
        p.repathBackoffSkips += snap.repathBackoffSkips || 0;
        p.arrived += snap.arrived || 0;
        p.hauledPathHits += snap.hauledPathHits || 0;
        p.hauledPathInvalidations += snap.hauledPathInvalidations || 0;
        p.suffixHits = (p.suffixHits || 0) + (snap.suffixHits || 0);
        if (!p.x) p.x = {};
        if (snap.extra) for (const k in snap.extra) p.x[k] = (p.x[k] || 0) + (snap.extra[k] || 0);
        // Gauges, not per-tick counts: keep the latest value.
        if (snap.cacheEntries) p.cacheEntries = snap.cacheEntries;
        if (snap.cacheBytes) p.cacheBytes = snap.cacheBytes;
        if (snap.segBytes) p.segBytes = snap.segBytes;
        p.towerMatrix += snap.towerMatrix || 0;
        p.breachMatrix += snap.breachMatrix || 0;
    } catch (e) { /* boot */
    }

    const watch = Memory.cpuWatch;
    const prevCpu = watch && watch.lastCpu;
    if (prevCpu > 0 && isFinite(prevCpu)) {
        win.cpuSum = (win.cpuSum || 0) + prevCpu;
        win.cpuN = (win.cpuN || 0) + 1;
    }

    win.n++;
    win.lastSample = Game.time;

    // Rare heavy sample. Runs last and is never added to a phase.
    if (Game.time % 1000 === 0 && Game.cpu.bucket > 5000 && typeof RawMemory !== 'undefined') {
        try {
            const raw = RawMemory.get();
            const t0 = Game.cpu.getUsed();
            JSON.parse(raw);
            const parseCpu = Game.cpu.getUsed() - t0;
            global._memSample = {
                t: Game.time,
                len: raw.length,
                parseCpu: round1(parseCpu),
                top: cpuPhases.topKeysBySize(Memory, 8),
            };
        } catch (e) { /* sample is best-effort */
        }
    }
}

function foldEvents(room, win) {
    if (!room || typeof room.getEventLog !== 'function') return;
    const events = room.getEventLog();
    if (!events || !events.length) return;
    const myHits = Object.create(null);
    for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (!e || e.event !== EV_ATTACK) continue;
        const src = Game.getObjectById(e.objectId);
        if (src && src.my && e.data && e.data.targetId) myHits[e.data.targetId] = 1;
    }
    for (let i = 0; i < events.length; i++) {
        const e = events[i];
        if (!e || e.event !== EV_DESTROYED || !e.data) continue;
        if (e.data.type === 'creep') {
            if (myHits[e.objectId]) win.events.creepsKilled++;
        } else if (e.data.type) {
            if (!myHits[e.objectId]) win.events.structuresLost++;
        }
    }
}

function deathRoom(mem) {
    if (!mem) return '';
    if (mem.colony) return mem.colony;
    const pos = mem.lastPos;
    if (pos && pos.roomName) return pos.roomName;
    return '';
}

// Counts creep deaths only. Harass target-room drops are not deaths; they are
// logged through dojoDebug on the 'harass' channel.
function noteCreepDeath(mem) {
    if (!enabled() || !mem) return;
    const ev = getWin().events;
    ev.creepsLost++;
    const role = mem.role || 'unknown';
    ev.creepsLostByRole[role] = (ev.creepsLostByRole[role] || 0) + 1;
    const room = deathRoom(mem);
    if (room) ev.creepsLostByRoom[room] = (ev.creepsLostByRoom[room] || 0) + 1;
    const dest = mem.destination;
    if (!dest) return;
    const g = memG();
    if (!g.opLoss) g.opLoss = {};
    g.opLoss[dest] = (g.opLoss[dest] || 0) + 1;
}

function noteAllyDecline(player, resource) {
    if (!enabled() || !player || !resource) return;
    const g = memG();
    const pk = keyName(player);
    const rk = keyName(resource);
    if (!g.reqDeclined) g.reqDeclined = {};
    if (!g.reqDeclined[pk]) g.reqDeclined[pk] = {};
    g.reqDeclined[pk][rk] = (g.reqDeclined[pk][rk] || 0) + 1;
}

function addWatchList(w, list) {
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
        const k = list[i];
        if (k && k !== RESOURCE_ENERGY) w[k] = 1;
    }
}

function getMineralWatch() {
    if (mineralWatch) return mineralWatch;
    const w = Object.create(null);
    addWatchList(w, typeof BASE_MINERALS !== 'undefined' ? BASE_MINERALS : null);
    if (typeof ALL_BOOSTS !== 'undefined') {
        addWatchList(w, ALL_BOOSTS);
    } else {
        addWatchList(w, typeof TIER_3_BOOSTS !== 'undefined' ? TIER_3_BOOSTS : null);
        addWatchList(w, typeof TIER_2_BOOSTS !== 'undefined' ? TIER_2_BOOSTS : null);
        addWatchList(w, typeof TIER_1_BOOSTS !== 'undefined' ? TIER_1_BOOSTS : null);
        addWatchList(w, typeof BASE_COMPOUNDS !== 'undefined' ? BASE_COMPOUNDS : null);
    }
    addWatchList(w, typeof BASE_COMMODITIES !== 'undefined' ? BASE_COMMODITIES : null);
    addWatchList(w, typeof COMPRESSED_COMMODITIES !== 'undefined' ? COMPRESSED_COMMODITIES : null);
    mineralWatch = w;
    return w;
}

function addStoreMinerals(store, into) {
    if (!store) return;
    const watch = getMineralWatch();
    for (const key in store) {
        if (!watch[key]) continue;
        const amt = store[key];
        if (!(amt > 0)) continue;
        into[key] = (into[key] || 0) + amt;
    }
}

function countKeys(obj) {
    if (!obj) return 0;
    // A key left behind with a null/undefined value is a retired entry, not an active one.
    let n = 0;
    for (const k in obj) {
        if (obj[k]) n++;
    }
    return n;
}

function spawnQueueLen(roomName) {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return 0;
    return countKeys(CREEP_QUEUES[roomName]);
}

function toEnergyEq(resource, amount) {
    const amt = num(amount);
    if (!(amt > 0)) return 0;
    if (resource === RESOURCE_ENERGY) return amt;
    if (typeof RESOURCE_BATTERY !== 'undefined' && resource === RESOURCE_BATTERY
        && typeof COMMODITIES !== 'undefined' && COMMODITIES[RESOURCE_ENERGY]) {
        const def = COMMODITIES[RESOURCE_ENERGY];
        const bat = def.components && def.components[RESOURCE_BATTERY];
        if (bat && def.amount) return amt * def.amount / bat;
    }
    try {
        const hist = typeof MARKET_HISTORY !== 'undefined' && MARKET_HISTORY && MARKET_HISTORY[resource];
        const eHist = MARKET_HISTORY && MARKET_HISTORY[RESOURCE_ENERGY];
        const p = hist && hist.data && parseFloat(hist.data.avg);
        const ep = eHist && eHist.data && parseFloat(eHist.data.avg);
        if (p > 0 && ep > 0) return amt * p / ep;
    } catch (e) { /* no cache */
    }
    return amt;
}

function utcDay() {
    return Math.floor(Date.now() / 86400000);
}

function otherParty(tx, outgoing) {
    const side = outgoing ? tx.recipient : tx.sender;
    const name = side && side.username;
    if (!name) return 'npc';
    if (typeof MY_USERNAME !== 'undefined' && name === MY_USERNAME) return null;
    return name;
}

function txPlayer(tx, outgoing) {
    const side = outgoing ? tx.recipient : tx.sender;
    return (side && side.username) || 'npc';
}

function segMiss(id, why) {
    try {
        require('module.segmentManager').noteMiss(id, why);
    } catch (e) { /* broker optional */
    }
}

// Segment 31 is loaded only on stats ticks. Until it has been read into the heap once,
// new rows wait in a pending list so a write cannot replace the stored history with them.
function getTransferLog() {
    if (global._grafanaTransferLog) return global._grafanaTransferLog;
    const seg = transferSegmentId();
    const raw = seg >= 0 && typeof RawMemory !== 'undefined' ? RawMemory.segments[seg] : undefined;
    if (seg >= 0 && raw === undefined) {
        if (!global._grafanaTransferPending) global._grafanaTransferPending = [];
        return global._grafanaTransferPending;
    }
    const pending = global._grafanaTransferPending;
    global._grafanaTransferPending = undefined;
    const withPending = (log) => {
        if (pending && pending.length) {
            for (let i = 0; i < pending.length; i++) log.push(pending[i]);
            if (log.length > TRANSFER_LOG_MAX) log.splice(0, log.length - TRANSFER_LOG_MAX);
        }
        return log;
    };
    if (raw) {
        try {
            const parsed = JSON.parse(raw);
            if (Array.isArray(parsed)) {
                global._grafanaTransferLog = withPending(parsed.length > TRANSFER_LOG_MAX
                    ? parsed.slice(parsed.length - TRANSFER_LOG_MAX)
                    : parsed);
                return global._grafanaTransferLog;
            }
        } catch (e) { /* empty */
        }
    }
    global._grafanaTransferLog = withPending([]);
    return global._grafanaTransferLog;
}

function transferFee(tx) {
    if (!tx) return 0;
    if (tx.fee != null && isFinite(+tx.fee)) return Math.round(num(tx.fee));
    const amount = num(tx.amount);
    if (!(amount > 0) || !tx.from || !tx.to) return 0;
    try {
        if (Game.market && typeof Game.market.calcTransactionCost === 'function') {
            return Math.round(num(Game.market.calcTransactionCost(amount, tx.from, tx.to)));
        }
    } catch (e) { /* distance */
    }
    return 0;
}

function appendTransfer(tx, outgoing) {
    if (!tx) return;
    getTransferLog().push({
        t: tx.time || 0,
        dir: outgoing ? 'out' : 'in',
        player: txPlayer(tx, outgoing),
        resource: tx.resourceType || 'unknown',
        amount: num(tx.amount),
        from: tx.from || '',
        to: tx.to || '',
        order: tx.order ? 1 : 0,
        desc: tx.description || '',
        fee: transferFee(tx),
    });
}

function trimTransferLog() {
    const rows = global._grafanaTransferLog;
    if (!rows || rows.length <= TRANSFER_LOG_MAX) return;
    rows.splice(0, rows.length - TRANSFER_LOG_MAX);
}

function boundedTransferJson(rows) {
    if (!rows) return '[]';
    if (rows.length > TRANSFER_LOG_MAX) rows.splice(0, rows.length - TRANSFER_LOG_MAX);
    let json = JSON.stringify(rows);
    while (rows.length > 1 && json.length > TRANSFER_LOG_BYTES) {
        rows.splice(0, Math.max(1, Math.ceil(rows.length / 8)));
        json = JSON.stringify(rows);
    }
    if (json.length > TRANSFER_LOG_BYTES) {
        rows.length = 0;
        return '[]';
    }
    return json;
}

function writeTransferLog() {
    const seg = transferSegmentId();
    if (seg < 0) return;
    if (RawMemory.segments[seg] === undefined) {
        segMiss(seg, 'transfers');
        return;
    }
    try {
        RawMemory.segments[seg] = boundedTransferJson(getTransferLog());
    } catch (e) {
        log.d(`grafana transfers: ${e && e.message || e}`);
    }
}

function bumpRes(bag, player, resource, amount, credits) {
    let p = bag[player];
    if (!p) p = bag[player] = {count: 0};
    p.count++;
    let r = p[resource];
    if (!r || typeof r !== 'object') r = p[resource] = {a: 0, c: 0};
    r.a += amount;
    if (credits) r.c += credits;
}

function foldTx(tx, outgoing, g) {
    if (!tx) return;
    const other = otherParty(tx, outgoing);
    if (!other) return;
    const pk = keyName(other);
    const rk = keyName(tx.resourceType || 'unknown');
    const amount = num(tx.amount);
    const credits = tx.order && tx.order.price ? num(tx.order.price) * amount : 0;
    const bag = outgoing ? (g.tradeOut || (g.tradeOut = {})) : (g.tradeIn || (g.tradeIn = {}));
    bumpRes(bag, pk, rk, amount, credits);

    if (outgoing && tx.from && tx.to && amount > 0) {
        try {
            const fee = Game.market.calcTransactionCost(amount, tx.from, tx.to);
            if (!g.energyCost) g.energyCost = {};
            g.energyCost[pk] = (g.energyCost[pk] || 0) + num(fee);
        } catch (e) { /* range */
        }
    }

    if (tx.order) {
        const day = utcDay();
        if (g.dealsDay !== day) {
            g.dealsDay = day;
            g.deals = {};
        }
        if (!g.deals) g.deals = {};
        let d = g.deals[rk];
        if (!d) d = g.deals[rk] = {a: 0, c: 0};
        d.a += amount;
        d.c += credits;
    }

    const isAlly = other !== 'npc' && typeof FRIENDLIES !== 'undefined' && FRIENDLIES.indexOf(other) !== -1;
    if (!isAlly || tx.order) return;
    const eq = toEnergyEq(tx.resourceType, amount);
    if (outgoing) {
        if (!g.allySent) g.allySent = {};
        if (!g.allySentEq) g.allySentEq = {};
        g.allySent[pk] = (g.allySent[pk] || 0) + amount;
        g.allySentEq[pk] = (g.allySentEq[pk] || 0) + eq;
        if (!g.reqFulfilled) g.reqFulfilled = {};
        if (!g.reqFulfilled[pk]) g.reqFulfilled[pk] = {};
        g.reqFulfilled[pk][rk] = (g.reqFulfilled[pk][rk] || 0) + amount;
    } else {
        if (!g.allyRecv) g.allyRecv = {};
        if (!g.allyRecvEq) g.allyRecvEq = {};
        g.allyRecv[pk] = (g.allyRecv[pk] || 0) + amount;
        g.allyRecvEq[pk] = (g.allyRecvEq[pk] || 0) + eq;
        if (!g.reqFilled) g.reqFilled = {};
        g.reqFilled[rk] = (g.reqFilled[rk] || 0) + amount;
        if (!g.reqFillers) g.reqFillers = {};
        if (!g.reqFillers[rk]) g.reqFillers[rk] = {};
        g.reqFillers[rk][pk] = (g.reqFillers[rk][pk] || 0) + amount;
    }
}

function processTxList(list, idKey, timeKey, outgoing, g) {
    if (!list || !list.length) return 0;
    const lastId = g[idKey];
    const lastTime = g[timeKey] || 0;
    let sawLast = !lastId;
    if (lastId) {
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].transactionId === lastId) {
                sawLast = true;
                break;
            }
        }
    }
    const fresh = [];
    for (let i = 0; i < list.length; i++) {
        const tx = list[i];
        if (!tx) continue;
        if (sawLast) {
            if (tx.transactionId === lastId) break;
            fresh.push(tx);
        } else {
            if (lastTime && tx.time <= lastTime) break;
            fresh.push(tx);
        }
    }
    for (let i = fresh.length - 1; i >= 0; i--) {
        foldTx(fresh[i], outgoing, g);
        appendTransfer(fresh[i], outgoing);
    }
    if (list[0] && list[0].transactionId) {
        g[idKey] = list[0].transactionId;
        g[timeKey] = list[0].time || lastTime;
    }
    return fresh.length;
}

function emitTradeSide(src) {
    const out = Object.create(null);
    if (!src) return out;
    for (const player in src) {
        const p = src[player];
        if (!p) continue;
        const rec = {count: num(p.count)};
        for (const k in p) {
            if (k === 'count') continue;
            const r = p[k];
            if (!r || typeof r !== 'object') continue;
            rec[k] = {amount: num(r.a), credits: round4(r.c)};
        }
        out[player] = rec;
    }
    return out;
}

function processTrades() {
    const g = memG();
    const market = Game.market;
    let added = 0;
    if (market) {
        added += processTxList(market.incomingTransactions, 'txInId', 'txInTime', false, g) || 0;
        added += processTxList(market.outgoingTransactions, 'txOutId', 'txOutTime', true, g) || 0;
    }
    if (added) {
        const log = global._grafanaTransferLog;
        if (log && log.length > 1) {
            log.sort((a, b) => (a && a.t || 0) - (b && b.t || 0));
        }
        trimTransferLog();
    }
    const day = utcDay();
    if (g.dealsDay !== day) {
        g.dealsDay = day;
        g.deals = {};
    }
}

function reservationTicks(roomName) {
    const vis = Game.rooms[roomName];
    const ctrl = vis && vis.controller;
    if (ctrl && ctrl.reservation) {
        if (typeof MY_USERNAME !== 'undefined' && ctrl.reservation.username === MY_USERNAME) {
            return ctrl.reservation.ticksToEnd || 0;
        }
        return 0;
    }
    const intel = typeof INTEL !== 'undefined' && INTEL[roomName];
    if (!intel || typeof MY_USERNAME === 'undefined' || intel.reservation !== MY_USERNAME) return 0;
    if (!intel.reservationExpires) return 0;
    return Math.max(0, intel.reservationExpires - Game.time);
}

function sendQueueLen(roomName) {
    try {
        const ledger = termStateMod.ledger;
        const list = ledger && ledger.plannedTransfers;
        if (!list) return 0;
        let n = 0;
        for (let i = 0; i < list.length; i++) {
            if (list[i] && list[i].from === roomName && !list[i].sentAt) n++;
        }
        return n;
    } catch (e) {
        return 0;
    }
}

function hostileCombatParts(creep) {
    if (!creep || !creep.body || typeof creep.getActiveBodyparts !== 'function') return 0;
    return creep.getActiveBodyparts(ATTACK)
        + creep.getActiveBodyparts(RANGED_ATTACK)
        + creep.getActiveBodyparts(HEAL)
        + creep.getActiveBodyparts(WORK);
}

function opProgress(roomName, op, intel) {
    const type = op && op.type;
    if (type === 'claim' || type === 'rebuild') {
        const room = Game.rooms[roomName];
        if (room && room.controller && room.controller.my) return 100;
        return 0;
    }
    if (!intel) return 0;
    if (!intel.owner || intel.owner === MY_USERNAME) return 100;
    const towers = num(intel.towers);
    return Math.max(0, Math.min(100, Math.round((1 - Math.min(towers, 6) / 6) * 100)));
}

function claimInProgress() {
    const aux = Memory.auxiliaryTargets;
    if (aux) {
        for (const k in aux) {
            const t = aux[k];
            if (t && (t.type === 'claim' || t.type === 'rebuild')) return k;
        }
    }
    return (Memory.claimTarget && Memory.claimTarget.room) || '';
}

function claimEtaFor(roomName) {
    if (!roomName) return 0;
    for (const n in Game.creeps) {
        const c = Game.creeps[n];
        const mem = c && c.memory;
        if (!mem || (mem.role !== 'claimer' && mem.role !== 'claimAttacker')) continue;
        if (mem.destination !== roomName) continue;
        if (c.room && c.room.name === roomName) return 1;
        if (c.room) return Math.max(1, Game.map.getRoomLinearDistance(c.room.name, roomName) * 50);
    }
    const owned = global.MY_ROOMS || [];
    let min = 99;
    for (let i = 0; i < owned.length; i++) {
        const d = Game.map.getRoomLinearDistance(owned[i], roomName);
        if (d < min) min = d;
    }
    return min >= 99 ? 0 : min * 50;
}

function claimCandidateCount() {
    const idx = global.INTEL_INDEX;
    if (idx && idx.claimCandidates && idx.claimCandidates.size) return idx.claimCandidates.size;
    return 0;
}

function invaderCoreCount() {
    const idx = global.INTEL_INDEX;
    if (idx && idx.invaderCores && idx.invaderCores.size) return idx.invaderCores.size;
    return 0;
}

function pixelLastHour() {
    const ticks = global._grafanaPixelTicks;
    if (!ticks || !ticks.length) return 0;
    const cut = Game.time - PIXEL_HOUR;
    let n = 0;
    let w = 0;
    for (let i = 0; i < ticks.length; i++) {
        if (ticks[i] >= cut) {
            ticks[w++] = ticks[i];
            n++;
        }
    }
    ticks.length = w;
    return n;
}

function roomStock(room, resource) {
    if (!room || !resource) return 0;
    const storage = room.storage && room.storage.store;
    const terminal = room.terminal && room.terminal.store;
    return num(storage && storage[resource]) + num(terminal && terminal[resource]);
}

function boostTarget(room, boost) {
    if (!boost || typeof BOOST_AMOUNT !== 'function') return 0;
    const level = room && (room.level || (room.controller && room.controller.level)) || 0;
    try {
        return num(BOOST_AMOUNT(room && room.level ? room : {level: level}, boost));
    } catch (e) {
        return 0;
    }
}

function collectLabs(room) {
    const labs = room && room.labs;
    if (!labs || !labs.length) return null;
    let active = 0;
    const boosts = Object.create(null);
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab) continue;
        if ((lab.cooldown || 0) > 0) active++;
        const boost = lab.memory && lab.memory.neededBoost;
        if (!boost) continue;
        const k = keyName(boost);
        boosts[k] = (boosts[k] || 0) + 1;
    }
    const out = {active: active, idle: Math.max(0, labs.length - active)};
    const reaction = room.memory && room.memory.producingBoost;
    if (reaction) {
        out.reaction = String(reaction);
        const target = boostTarget(room, reaction);
        const deficit = target - roomStock(room, reaction);
        if (deficit > 0) out.deficit = Math.round(deficit);
    }
    if (countKeys(boosts)) out.boosts = boosts;
    return out;
}

function collectFactory(room) {
    const fac = room && room.factory;
    if (!fac) return null;
    const product = fac.memory && fac.memory.producing;
    const cooldown = num(fac.cooldown);
    return {
        level: num(fac.level),
        producing: product ? 1 : 0,
        cooldown: cooldown,
        state: !product ? 0 : (cooldown > 0 ? 1 : 2),
        product: product ? String(product) : '',
    };
}

function collectNuker(room) {
    const nuker = room && room.nuker;
    if (!nuker || !nuker.store) return null;
    const gKey = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
    const eKey = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const ghodium = num(nuker.store[gKey]);
    const energy = num(nuker.store[eKey]);
    const cooldown = num(nuker.cooldown);
    const gCap = typeof NUKER_GHODIUM_CAPACITY === 'number' ? NUKER_GHODIUM_CAPACITY : 5000;
    const eCap = typeof NUKER_ENERGY_CAPACITY === 'number' ? NUKER_ENERGY_CAPACITY : 300000;
    let ready = 0;
    if (cooldown <= 0) {
        if (typeof nuker.store.getFreeCapacity === 'function') {
            ready = (!nuker.store.getFreeCapacity(gKey) && !nuker.store.getFreeCapacity(eKey)) ? 1 : 0;
        } else {
            ready = (ghodium >= gCap && energy >= eCap) ? 1 : 0;
        }
    }
    return {ready: ready, ghodium: ghodium, energy: energy, cooldown: cooldown};
}

function collectPowerSpawn(room) {
    const ps = room && room.powerSpawn;
    if (!ps || !ps.store) return null;
    const pKey = typeof RESOURCE_POWER !== 'undefined' ? RESOURCE_POWER : 'power';
    const eKey = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const power = num(ps.store[pKey]);
    const energy = num(ps.store[eKey]);
    const need = typeof POWER_SPAWN_ENERGY_RATIO === 'number' ? POWER_SPAWN_ENERGY_RATIO : 50;
    return {
        power: power,
        energy: energy,
        processing: (power > 0 && energy >= need) ? 1 : 0,
    };
}

function collectBoostGaps() {
    let missing = 0;
    let short = 0;
    for (let i = 0; i < CRITICAL_T3.length; i++) {
        let amt = 0;
        if (typeof getResourceTotal === 'function') amt = num(getResourceTotal(CRITICAL_T3[i]));
        if (amt <= 0) missing++;
        if (amt < BOOST_SHORT) short++;
    }
    return {missing: missing, short: short};
}

function topCounts(bag, cap) {
    const rows = [];
    if (bag) {
        for (const k in bag) {
            const n = bag[k] || 0;
            if (n > 0) rows.push([keyName(k), n]);
        }
    }
    rows.sort(function (a, b) {
        return b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    });
    const out = Object.create(null);
    const limit = cap > 0 ? cap : rows.length;
    for (let i = 0; i < rows.length && i < limit; i++) out[rows[i][0]] = rows[i][1];
    return out;
}

function collectBoostsReady() {
    const out = Object.create(null);
    const list = typeof TIER_3_BOOSTS !== 'undefined' ? TIER_3_BOOSTS : [];
    if (typeof getResourceTotal !== 'function') return out;
    for (let i = 0; i < list.length; i++) {
        const k = list[i];
        const amt = getResourceTotal(k);
        if (amt > 0) out[keyName(k)] = amt;
    }
    return out;
}

function collectMyOrders() {
    const buy = Object.create(null);
    const sell = Object.create(null);
    const orders = Game.market && Game.market.orders;
    if (!orders) return {buy, sell};
    for (const id in orders) {
        const o = orders[id];
        if (!o || (o.remainingAmount || 0) <= 0) continue;
        const rk = keyName(o.resourceType || 'unknown');
        const bag = o.type === ORDER_BUY ? buy : sell;
        let rec = bag[rk];
        if (!rec) rec = bag[rk] = {remaining: 0, priceSum: 0};
        rec.remaining += o.remainingAmount || 0;
        rec.priceSum += num(o.price) * (o.remainingAmount || 0);
    }
    const finish = (bag) => {
        const out = Object.create(null);
        for (const k in bag) {
            const rec = bag[k];
            out[k] = {
                remaining: rec.remaining,
                price: rec.remaining ? round4(rec.priceSum / rec.remaining) : 0,
            };
        }
        return out;
    };
    return {buy: finish(buy), sell: finish(sell)};
}

function collectCachedPrices() {
    const out = Object.create(null);
    if (typeof MARKET_HISTORY === 'undefined' || !MARKET_HISTORY) return out;
    for (const res in MARKET_HISTORY) {
        const row = MARKET_HISTORY[res];
        if (!row || !row.data) continue;
        const v = parseFloat(row.data.avg != null ? row.data.avg : row.data.median);
        if (!isFinite(v) || v <= 0) continue;
        out[keyName(res)] = {avg: round4(v)};
    }
    return out;
}

function collectDealsToday(g) {
    const out = Object.create(null);
    const deals = g && g.deals;
    if (!deals) return out;
    for (const k in deals) {
        const d = deals[k];
        if (!d) continue;
        out[k] = {amount: num(d.a), credits: round4(d.c)};
    }
    return out;
}

function collectAllies(g) {
    const out = Object.create(null);
    const seen = Object.create(null);
    const add = (name) => {
        if (!name || name === MY_USERNAME) return;
        const pk = keyName(name);
        if (seen[pk]) return;
        seen[pk] = 1;
        const sent = num(g.allySent && g.allySent[pk]);
        const recv = num(g.allyRecv && g.allyRecv[pk]);
        const sentEq = num(g.allySentEq && g.allySentEq[pk]);
        const recvEq = num(g.allyRecvEq && g.allyRecvEq[pk]);
        out[pk] = {
            isAlly: 1,
            sentTotal: sent,
            receivedTotal: recv,
            netBalance: round1(recvEq - sentEq),
        };
    };
    if (typeof FRIENDLIES !== 'undefined') {
        for (let i = 0; i < FRIENDLIES.length; i++) add(FRIENDLIES[i]);
    }
    if (g.allySent) for (const k in g.allySent) add(k);
    if (g.allyRecv) for (const k in g.allyRecv) add(k);
    return out;
}

function requestList(user, kind) {
    const ally = typeof ALLY_HELP_REQUESTS !== 'undefined' && ALLY_HELP_REQUESTS && ALLY_HELP_REQUESTS[user];
    const list = ally && ally.requests && ally.requests[kind];
    return Array.isArray(list) ? list : [];
}

function collectRequestsOut(g) {
    const out = Object.create(null);
    const mine = typeof MY_USERNAME !== 'undefined' ? MY_USERNAME : '';
    const resources = requestList(mine, 'resource');
    const funnel = requestList(mine, 'funnel');
    const byRes = Object.create(null);
    const add = (resource, amount, priority) => {
        const rk = keyName(resource || RESOURCE_ENERGY);
        let rec = byRes[rk];
        if (!rec) rec = byRes[rk] = {open: 0, priority: 0};
        rec.open += num(amount);
        const p = num(priority);
        if (p > rec.priority) rec.priority = p;
    };
    for (let i = 0; i < resources.length; i++) {
        const r = resources[i];
        if (r) add(r.resourceType, r.amount, r.priority);
    }
    for (let i = 0; i < funnel.length; i++) {
        const r = funnel[i];
        if (r) add(RESOURCE_ENERGY, r.maxAmount || r.amount, r.priority != null ? r.priority : 1);
    }
    for (const rk in byRes) {
        const rec = byRes[rk];
        rec.priority = rec.priority > 1 ? 1 : round4(rec.priority);
        rec.filled = num(g.reqFilled && g.reqFilled[rk]);
        const fillers = g.reqFillers && g.reqFillers[rk];
        if (fillers && countKeys(fillers)) rec.fillers = fillers;
        out[rk] = rec;
    }
    out.defense = requestList(mine, 'defense').length;
    out.attack = requestList(mine, 'attack').length;
    return out;
}

function collectRequestsIn(g) {
    const out = Object.create(null);
    if (typeof ALLY_HELP_REQUESTS === 'undefined' || !ALLY_HELP_REQUESTS) return out;
    for (const user in ALLY_HELP_REQUESTS) {
        if (!user || user === MY_USERNAME) continue;
        if (typeof FRIENDLIES !== 'undefined' && FRIENDLIES.indexOf(user) === -1) continue;
        const pk = keyName(user);
        const rec = Object.create(null);
        rec.defense = requestList(user, 'defense').length ? 1 : 0;
        rec.attack = requestList(user, 'attack').length ? 1 : 0;
        const resources = requestList(user, 'resource');
        const funnel = requestList(user, 'funnel');
        const add = (resource, amount, priority) => {
            const rk = keyName(resource || RESOURCE_ENERGY);
            let row = rec[rk];
            if (!row || typeof row !== 'object') row = rec[rk] = {open: 0, priority: 0, fulfilled: 0, declined: 0};
            row.open += num(amount);
            const p = num(priority);
            if (p > row.priority) row.priority = p;
        };
        for (let i = 0; i < resources.length; i++) {
            const r = resources[i];
            if (r) add(r.resourceType, r.amount, r.priority);
        }
        for (let i = 0; i < funnel.length; i++) {
            const r = funnel[i];
            if (r) add(RESOURCE_ENERGY, r.maxAmount || r.amount, r.priority != null ? r.priority : 1);
        }
        const fulfilled = g.reqFulfilled && g.reqFulfilled[pk];
        const declined = g.reqDeclined && g.reqDeclined[pk];
        for (const rk in rec) {
            if (rk === 'defense' || rk === 'attack') continue;
            const row = rec[rk];
            row.priority = row.priority > 1 ? 1 : round4(row.priority);
            row.fulfilled = num(fulfilled && fulfilled[rk]);
            row.declined = num(declined && declined[rk]);
        }
        out[pk] = rec;
    }
    return out;
}

function pruneOpLoss(assignedTargets) {
    const g = Memory._grafana;
    if (!g || !g.opLoss) return;
    for (const roomName in g.opLoss) {
        if (!assignedTargets[roomName]) delete g.opLoss[roomName];
    }
}

function postResetTicks() {
    const v = global.POST_RESET_DANGER_TICKS;
    return typeof v === 'number' && v >= 0 ? v : POST_RESET_DEFAULT;
}

function resetAge() {
    return global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 9999;
}

function dropFields(rec, fields) {
    for (let i = 0; i < fields.length; i++) delete rec[fields[i]];
}

/**
 * energyInfo/energyDiag are recomputed after a global reset and read 0 for a
 * while. Omit those fields (no point is better than a false zero).
 */
function pruneEnergyFields(rec, room) {
    const young = resetAge() < postResetTicks();
    if (young || !(room && room.energyInfo)) dropFields(rec, INFO_FIELDS);
    if (young || !(room && room.energyDiag)) dropFields(rec, DIAG_FIELDS);
    return rec;
}

function hasEnergyGap(rec) {
    for (let i = 0; i < EMPIRE_ENERGY_FIELDS.length; i++) {
        if (rec[EMPIRE_ENERGY_FIELDS[i]] === undefined) return true;
    }
    return false;
}

function setEmpireEnergy(empire, sums, gap) {
    if (gap) return false;
    empire.income = round1(sums.income);
    empire.expense = round1(sums.expense);
    empire.spare = round1(sums.spare);
    empire.stockEnergy = Math.round(sums.stockEnergy);
    empire.rawEnergy = Math.round(sums.rawEnergy);
    return true;
}

// Last 100-tick window in which an omitted-empire-energy line was logged. Lost on global reset (fine).
let lastGapLogWindow = -1;

/** Logs once per 100 ticks why the empire energy totals were omitted from the segment. */
function noteEnergyGap(gapRooms) {
    const win = Math.floor(Game.time / 100);
    if (win === lastGapLogWindow) return;
    lastGapLogWindow = win;
    const age = resetAge();
    const reason = age < postResetTicks() ? `postReset age=${age}` : 'missingFields';
    console.log('grafana', 'empireEnergy omitted', `reason=${reason}`,
        `rooms=${gapRooms.length ? gapRooms.join(',') : 'none'}`);
}

/** Console errors since the previous collect (first call after reset: the total so far). */
function errorGauge() {
    const total = num(global._errTotal);
    const delta = lastErrTotal == null ? total : Math.max(0, total - lastErrTotal);
    lastErrTotal = total;
    return {consoleErrors: delta, consoleErrorsTotal: total};
}

const MEM_SER_EVERY = 1500;

/**
 * Memory size and cost. memBytes = the raw string loaded this tick (cheap).
 * memParseCpu = the last full JSON.parse (global reset or a skipped tick).
 * memSerializeCpu = a timed JSON.stringify(Memory), sampled every MEM_SER_EVERY
 * ticks when the bucket allows (the driver bills about the same on save ticks).
 */
function memoryGauge() {
    const out = {};
    try {
        if (typeof RawMemory !== 'undefined' && RawMemory.get) {
            const raw = RawMemory.get();
            if (typeof raw === 'string') out.memBytes = raw.length;
        }
    } catch (e) { /* raw memory optional */
    }
    const p = global._memParse;
    if (p && p.cpu >= 0) out.memParseCpu = round1(p.cpu);
    let ser = global._memSer;
    const bucket = Game.cpu && Game.cpu.bucket;
    if ((!ser || Game.time - ser.tick >= MEM_SER_EVERY) && (bucket == null || bucket > 3000)
        && typeof Memory !== 'undefined') {
        try {
            const c0 = Game.cpu.getUsed();
            const len = JSON.stringify(Memory).length;
            ser = global._memSer = {cpu: Game.cpu.getUsed() - c0, bytes: len, tick: Game.time};
        } catch (e) { /* skip this sample */
        }
    }
    if (ser) {
        out.memSerializeCpu = round1(ser.cpu);
        out.memBytesLive = ser.bytes;
    }
    return out;
}

function collectOwned(room, name) {
    const info = (room && room.energyInfo) || {};
    const diag = (room && room.energyDiag) || {};
    const ctrl = room && room.controller;
    const intel = (typeof INTEL !== 'undefined' && INTEL[name]) || {};
    const role = ROLE_CODE[diag.colonyRole];
    let hostiles = 0;
    try {
        if (room && room.hostileCreeps) hostiles = room.hostileCreeps.length;
    } catch (e) {
        hostiles = 0;
    }
    const rec = {
        energyAvailable: num(room && room.energyAvailable),
        energyCapacityAvailable: num(room && room.energyCapacityAvailable),
        storageEnergy: storeEnergy(room && room.storage && room.storage.store, RESOURCE_ENERGY),
        terminalEnergy: storeEnergy(room && room.terminal && room.terminal.store, RESOURCE_ENERGY),
        controllerProgress: num(ctrl && ctrl.progress),
        controllerProgressTotal: num(ctrl && ctrl.progressTotal),
        controllerLevel: num((ctrl && ctrl.level) || (room && room.level)),
        income: round1(info.income),
        expense: round1(info.expense),
        spare: round1(info.spareIncome),
        trend: round1(info.trend),
        harvestPot: round1(info.harvestPot != null ? info.harvestPot : diag.harvestPot),
        idleSources: num(diag.idleSources),
        upgrade: round1(info.upgrade),
        duty: round1(info.upgraderDuty),
        rawEnergy: Math.round(num(diag.rawEnergy)),
        stockEnergy: Math.round(num(diag.stockEnergy)),
        rawPct: num(diag.rawPct),
        stockPct: num(diag.stockpilePct),
        energyState: num(room && room.energyState),
        role: role == null ? 3 : role,
        combatReady: diag.liveCombatReady ? 1 : 0,
        auxReady: diag.auxReady ? 1 : 0,
        struggling: diag.struggling ? 1 : 0,
        funnel: Memory._funnelRoom === name ? 1 : 0,
        gclSink: Memory._gclSink === name ? 1 : 0,
        hub: (Memory._banker && Memory._banker.marketHub === name) ? 1 : 0,
        threat: num(intel.threatLevel),
        hostiles: hostiles,
        towers: room && room.towers ? room.towers.length : 0,
        upgradeExpense: num(diag.upgradeExpense),
        spawnExpense: num(diag.spawnExpense),
        militarySpawnExpense: num(diag.militarySpawnExpense),
        safeMode: num(ctrl && ctrl.safeMode),
        lowPower: room && room.memory && room.memory.lowPower ? 1 : 0,
        energyRecovery: (Memory._energyRecovery && Memory._energyRecovery[name]) ? 1 : 0,
    };
    return pruneEnergyFields(rec, room);
}

function collectRoles() {
    const empire = Object.create(null);
    const rooms = Object.create(null);
    const assigned = Object.create(null);
    let n = 0;
    for (const name in Game.creeps) {
        n++;
        const mem = Game.creeps[name] && Game.creeps[name].memory;
        if (!mem) continue;
        if (mem.destination) assigned[mem.destination] = (assigned[mem.destination] || 0) + 1;
        if (!mem.role) continue;
        const role = mem.role;
        empire[role] = (empire[role] || 0) + 1;
        const colony = mem.colony;
        if (!colony) continue;
        let bag = rooms[colony];
        if (!bag) bag = rooms[colony] = Object.create(null);
        bag[role] = (bag[role] || 0) + 1;
    }
    return {empire, rooms, assigned, n};
}

function collectDefense(room) {
    let rampartMin = 0;
    let rampartSum = 0;
    let rampartN = 0;
    let wallMin = 0;
    let wallN = 0;
    let backlog = 0;
    const structs = room && room.structures;
    if (!structs) return {rampartMin: 0, rampartAvg: 0, wallMin: 0, repairBacklog: 0};
    for (let i = 0; i < structs.length; i++) {
        const s = structs[i];
        if (!s) continue;
        // Leftover structures of a previous owner (a freshly claimed room) are not our defense.
        // Only an explicit my === false is skipped; neutral structures (my undefined) still count.
        if (s.my === false) continue;
        const t = s.structureType;
        if (t === STRUCTURE_RAMPART) {
            const h = s.hits || 0;
            if (!rampartN || h < rampartMin) rampartMin = h;
            rampartSum += h;
            rampartN++;
            continue;
        }
        if (t === STRUCTURE_WALL) {
            const h = s.hits || 0;
            if (!wallN || h < wallMin) wallMin = h;
            wallN++;
            continue;
        }
        const max = s.hitsMax;
        if (max > 0 && s.hits < max * 0.5) backlog++;
    }
    return {
        rampartMin,
        rampartAvg: rampartN ? Math.round(rampartSum / rampartN) : 0,
        wallMin,
        repairBacklog: backlog,
    };
}

function rateOverWindow(current, prevVal, leveledUp, dt) {
    if (!(dt > 0) || leveledUp || prevVal == null) return 0;
    const delta = current - prevVal;
    if (!(delta > 0)) return 0;
    return delta / dt;
}

function cachedEnergyPrice() {
    try {
        const cache = typeof MARKET_HISTORY !== 'undefined' && MARKET_HISTORY && MARKET_HISTORY[RESOURCE_ENERGY];
        if (!cache || !cache.data) return null;
        const d = cache.data;
        const v = parseFloat(d.avg != null ? d.avg : d.median);
        if (!isFinite(v) || v <= 0) return null;
        return round4(v);
    } catch (e) {
        return null;
    }
}

function heapUsedMb() {
    if (!Game.cpu || typeof Game.cpu.getHeapStatistics !== 'function') return null;
    try {
        const hs = Game.cpu.getHeapStatistics();
        if (!hs || hs.used_heap_size == null) return null;
        return round1(hs.used_heap_size / HEAP_MB);
    } catch (e) {
        return null;
    }
}

// One creep pass per collect() instead of one per remote.
let remoteHaulMap = null;

function remoteHaul(roomName) {
    if (!remoteHaulMap) {
        try {
            remoteHaulMap = require('remoteMining').haulBalanceMap();
        } catch (e) {
            remoteHaulMap = Object.create(null);
        }
    }
    return remoteHaulMap[roomName] || {need: 0, have: 0};
}

/**
 * Per-remote CPU and drift fields in a fixed shape. A key is omitted when its
 * source has no data. Role keys are sanitized with keyName. `parts` selects
 * which groups to read: {roles: true} and/or {drift: true}.
 */
function remoteSourceRecord(roomName, parts) {
    const want = parts || {roles: true, drift: true};
    const out = {};
    if (want.roles) {
        let roles = null;
        try {
            roles = remoteCpuMod.roleStatsFor(roomName);
        } catch (e) {
            roles = null;
        }
        if (roles && countKeys(roles)) {
            const clean = Object.create(null);
            for (const role in roles) clean[keyName(role)] = roles[role];
            out.roleCpu = clean;
        }
    }
    if (want.drift) {
        let drift = null;
        try {
            drift = remoteBudgetMod.driftFor(roomName);
        } catch (e) {
            drift = null;
        }
        if (drift) {
            out.driftNet = drift.net;
            out.driftCpu = drift.cpu;
            out.driftAge = drift.age;
        }
    }
    return out;
}

function collectRemote(roomName) {
    const snap = energyTracker.snapshot(roomName);
    const intel = (typeof INTEL !== 'undefined' && INTEL[roomName]) || {};
    const ticks = reservationTicks(roomName);
    const pot = snap.harvestPot;
    let cpuStat = null;
    try {
        cpuStat = require('remoteCpu').statsFor(roomName);
    } catch (e) { /* boot */
    }
    const haul = remoteHaul(roomName);
    let est = null;
    try {
        // Heap cache only. collectRemote runs on GRAFANA_INTERVAL (20 ticks);
        // this must not recompute the estimator.
        est = require('remoteEstimate').statsFor(roomName);
    } catch (e) { /* boot */
    }
    const out = {
        income: round1(snap.income),
        expense: round1(snap.expense),
        harvestPot: round1(snap.harvestPot),
        idleSources: num(snap.idleSources),
        threat: num(intel.threatLevel),
        reserved: ticks > 0 ? 1 : 0,
        reservationTicks: ticks,
        haulerUtil: pot > 0 ? Math.max(0, Math.min(100, round1(100 * snap.income / pot))) : 0,
        cpu: cpuStat ? cpuStat.cpu : 0,
        energy: cpuStat ? cpuStat.energy : 0,
        energyPerCpu: cpuStat ? cpuStat.energyPerCpu : 0,
        delivered: cpuStat ? cpuStat.delivered : 0,
        decay: cpuStat ? cpuStat.decay : 0,
        net: cpuStat ? cpuStat.net : 0,
        haulHave: haul ? round1(haul.have) : 0,
        haulNeed: haul ? round1(haul.need) : 0,
    };
    if (est) {
        out.estNet = est.estNet;
        out.estCpu = est.estCpu;
        out.estEpc = est.estEpc;
    }
    // Maturity as the estimator and budget judge it (one predicate).
    try {
        const ws = remoteCpuMod.windowStats(roomName);
        if (ws) {
            out.mature = require('remoteEstimate').windowMature(ws) ? 1 : 0;
            if (ws.haulRatio != null) out.haulRatio = round4(ws.haulRatio);
        }
    } catch (e) { /* optional */
    }
    Object.assign(out, remoteSourceRecord(roomName, {roles: true}));
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        if (saved && saved.estEpc && saved.estEpc[roomName] != null && out.estEpc == null) {
            out.estEpc = saved.estEpc[roomName];
        }
        if (saved && saved.skip && saved.skip[roomName]) out.skip = saved.skip[roomName];
        if (saved && saved.rooms && saved.rooms.indexOf(roomName) !== -1) out.held = 1;
    } catch (e) { /* optional */
    }
    try {
        const sk = require('remoteBudget').skLifePublish(roomName);
        if (sk && sk.state) {
            out.skState = sk.state;
            if (sk.staffingSince) out.staffingSince = sk.staffingSince;
            if (sk.firstHarvestTick) out.firstHarvestTick = sk.firstHarvestTick;
            if (sk.parkReason) out.parkReason = sk.parkReason;
            if (sk.guard) out.guard = sk.guard;
        }
    } catch (e) { /* optional */
    }
    // Drift is meaningful only for a measured, actively staffed remote.
    const parked = !cpuStat || !!out.skip || !!out.parkReason;
    // Drift ratios are not emitted for a parked remote, so the same gate covers them.
    // The parked flag lets dashboards tell a gated remote from missing data.
    if (parked) out.parked = 1;
    if (!parked) {
        const driftRec = remoteSourceRecord(roomName, {drift: true});
        Object.assign(out, driftRec);
        // Keep the ratioNet/ratioCpu names dev already publishes, next to the new driftNet/driftCpu/driftAge.
        if (driftRec.driftNet != null) {
            out.ratioNet = driftRec.driftNet;
            out.ratioCpu = driftRec.driftCpu;
        }
    }
    if (out.estEpc != null && !parked) out.drift = round1(out.energyPerCpu - out.estEpc);
    return out;
}

function collectOps(cache, byType, targets, targetCount, military, assigned) {
    let count = 0;
    if (!cache) return 0;
    const lossBag = Memory._grafana && Memory._grafana.opLoss;
    for (const roomName in cache) {
        const op = cache[roomName];
        if (!op) continue;
        count++;
        const type = op.type || 'other';
        byType[type] = (byType[type] || 0) + 1;
        targetCount.seen[roomName] = 1;
        if (targetCount.n >= MAX_TARGETS) continue;
        targetCount.n++;
        const intel = (typeof INTEL !== 'undefined' && INTEL[roomName]) || {};
        targets[roomName] = {
            type: OP_CODE[type] || 0,
            level: num(op.level),
            waves: num(op.waves),
            threat: num(intel.threatLevel),
            towers: num(intel.towers),
            mil: military ? 1 : 0,
            progress: opProgress(roomName, op, intel),
            assigned: num(assigned && assigned[roomName]),
            losses: num(lossBag && lossBag[roomName]),
            routeLosses: num(op.routeLosses),
            backoff: 0,
        };
    }
    return count;
}

function sumEnergySpend(roomMap) {
    const out = {spawn: 0};
    for (let i = 0; i < SPEND_KINDS.length; i++) out[SPEND_KINDS[i]] = 0;
    for (const name in roomMap) {
        const s = roomMap[name] && roomMap[name].energySpend;
        if (!s) continue;
        for (const k in out) out[k] = round1(out[k] + num(s[k]));
    }
    return out;
}

function foldDenial(targets) {
    const bag = Memory._denial;
    const rooms = Object.create(null);
    let n = 0;
    if (!bag) return {n: 0, rooms: rooms};
    for (const room in bag) {
        const row = bag[room];
        const left = (row && row.u || 0) - Game.time;
        if (!(left > 0)) {
            delete bag[room];
            continue;
        }
        n++;
        if (n <= 8) rooms[room] = left;
        if (targets && targets[room]) {
            targets[room].backoff = left;
            if (row.l && !targets[room].routeLosses) targets[room].routeLosses = num(row.l);
        }
    }
    return {n: n, rooms: rooms};
}

const POWER_ATTACKER_DPS = 750;

/**
 * Active power ops whose bank will outlive its decay timer at the assigned
 * unboosted attacker count. Best-effort gauge: any failure reports 0.
 */
function countPowerAtRisk() {
    try {
        let n = 0;
        const cache = Memory.auxiliaryTargets || {};
        for (const k in cache) {
            const op = cache[k];
            if (!op || op.type !== 'power' || op.complete) continue;
            const intel = typeof INTEL !== 'undefined' ? INTEL[k] : null;
            if (!intel || !(intel.power > Game.time)) continue;
            let hits = intel.powerHits != null ? intel.powerHits : 2000000;
            const room = Game.rooms[k];
            if (room) {
                const bank = room.find(FIND_STRUCTURES, {filter: s => s.structureType === STRUCTURE_POWER_BANK})[0];
                if (!bank) continue;
                hits = bank.hits;
            }
            const dps = Math.max(1, op.attackers || 1) * POWER_ATTACKER_DPS;
            if (hits / dps > intel.power - Game.time) n++;
        }
        return n;
    } catch (e) {
        return 0;
    }
}

function collectCombat(assigned) {
    const byType = Object.create(null);
    const targets = Object.create(null);
    const targetCount = {n: 0, seen: Object.create(null)};
    const ops = collectOps(Memory.targetRooms, byType, targets, targetCount, true, assigned);
    const auxOps = collectOps(Memory.auxiliaryTargets, byType, targets, targetCount, false, assigned);
    pruneOpLoss(targetCount.seen);
    const camp = Memory._campaign;
    return {
        ops,
        auxOps,
        byType,
        targets,
        campaignPhase: camp && camp.phase ? (PHASE_CODE[camp.phase] || 0) : 0,
        campaignRooms: camp && camp.rooms && camp.rooms.length ? camp.rooms.length : 0,
        strongholdOps: byType.stronghold || 0,
        powerAtRisk: countPowerAtRisk(),
        strongholdBlocked: (function () {
            try {
                return require('hcTargets').strongholdBlockedCount();
            } catch (e) {
                return 0;
            }
        })(),
    };
}

function bankerTotals() {
    const out = {
        buyCount: 0, buyAmount: 0, buyCredits: 0,
        sellCount: 0, sellAmount: 0, sellCredits: 0,
        energyBuyCredits: 0, energySellCredits: 0,
    };
    const stats = Memory._banker && Memory._banker.stats;
    if (!stats) return out;
    for (const key in stats) {
        const s = stats[key];
        if (!s) continue;
        if (key.indexOf('buy_') === 0) {
            out.buyCount += s.count || 0;
            out.buyAmount += s.amount || 0;
            out.buyCredits += s.credits || 0;
            if (key === 'buy_energy') out.energyBuyCredits = s.credits || 0;
        } else if (key.indexOf('sell_') === 0) {
            out.sellCount += s.count || 0;
            out.sellAmount += s.amount || 0;
            out.sellCredits += s.credits || 0;
            if (key === 'sell_energy') out.energySellCredits = s.credits || 0;
        }
    }
    return out;
}

function marketOrders() {
    let count = 0;
    let remaining = 0;
    const orders = Game.market && Game.market.orders;
    if (!orders) return {count: 0, remaining: 0};
    for (const id in orders) {
        const o = orders[id];
        if (!o) continue;
        const left = o.remainingAmount || 0;
        if (left <= 0) continue;
        count++;
        remaining += left;
    }
    return {count, remaining};
}

// Per-module CPU means over the sample window, exported as cpu.byModule
// (Graphite: slothbot.cpu.byModule.*). Keys are MODULE_NAMES plus any other
// phase averaging at least 0.05 CPU/tick. Use it for before/after comparisons
// of CPU fixes (same room set, same tick window), e.g. bug-20261208-162227510.
function collectByModule(win) {
    const n = win.n > 0 ? win.n : 1;
    const byModule = Object.create(null);
    for (let i = 0; i < MODULE_NAMES.length; i++) {
        const name = MODULE_NAMES[i];
        let sum = win.phases[name] || 0;
        if (name === 'stats') sum += last.cpu || 0;
        byModule[name] = round1(sum / n);
    }
    for (const name in win.phases) {
        if (byModule[name] != null) continue;
        const avg = win.phases[name] / n;
        if (avg >= 0.05) byModule[name] = round1(avg);
    }
    return byModule;
}

function decorateOwned(rec, name, room, win, roleBag, empireMinerals, prev, empireAlerts) {
    const n = win.n > 0 ? win.n : 1;
    const slots = win.spawnSlots[name] || 0;
    rec.spawnUtil = slots ? round1(100 * (win.spawnBusy[name] || 0) / slots) : 0;
    rec.spawnQueue = spawnQueueLen(name);

    const level = rec.controllerLevel;
    const total = rec.controllerProgressTotal;
    rec.rclPct = (level >= 8 || !(total > 0)) ? 0 : round1(100 * rec.controllerProgress / total);
    const dt = prev && prev.tick ? Game.time - prev.tick : 0;
    const prevRcl = prev && prev.rcl && prev.rcl[name];
    const leveled = !!(prevRcl && prevRcl.l != null && prevRcl.l !== level);
    const rate = rateOverWindow(rec.controllerProgress, prevRcl && prevRcl.p, leveled, dt);
    const remain = total - rec.controllerProgress;
    rec.rclEta = (rec.rclPct > 0 && rate > 0 && remain > 0) ? Math.round(remain / rate) : 0;
    if (rec.gclSink) rec.gclSinkEnergy = round1(rate);

    if (roleBag && countKeys(roleBag)) rec.roles = roleBag;

    if (room) {
        const minerals = Object.create(null);
        addStoreMinerals(room.storage && room.storage.store, minerals);
        addStoreMinerals(room.terminal && room.terminal.store, minerals);
        if (countKeys(minerals)) {
            rec.minerals = minerals;
            for (const k in minerals) empireMinerals[k] = (empireMinerals[k] || 0) + minerals[k];
        }
        const def = collectDefense(room);
        rec.defense = {
            rampartMin: def.rampartMin,
            rampartAvg: def.rampartAvg,
            wallMin: def.wallMin,
        };
        rec.repairBacklog = def.repairBacklog;
    } else {
        rec.defense = {rampartMin: 0, rampartAvg: 0, wallMin: 0};
        rec.repairBacklog = 0;
    }

    const spend = win.spend[name];
    const diag = (room && room.energyDiag) || {};
    const per = (k) => round1(spend && spend[k] ? spend[k] / n : 0);
    rec.energySpend = {
        upgrade: per('upgrade'),
        build: per('build'),
        repair: per('repair'),
        spawn: round1(num(diag.spawnExpense) + num(diag.militarySpawnExpense)),
        towers: per('towers'),
        link: per('link'),
        factory: per('factory'),
        terminal: per('terminal'),
        boost: per('boost'),
        nuke: per('nuke'),
        power: per('power'),
        attrition: per('attrition'),
        renewal: per('renewal'),
    };

    let hostileOwner = 0;
    let hostileParts = 0;
    let underAttack = room && room.memory && room.memory.dangerousAttack ? 1 : 0;
    try {
        const hostiles = room && room.hostileCreeps;
        if (hostiles) {
            for (let i = 0; i < hostiles.length; i++) {
                const h = hostiles[i];
                const owner = h && h.owner && h.owner.username;
                if (owner && owner !== 'Invader' && owner !== 'Source Keeper') hostileOwner = 1;
                const parts = hostileCombatParts(h);
                hostileParts += parts;
                if (parts) underAttack = 1;
            }
        }
    } catch (e) { /* vision */
    }
    rec.hostileOwner = hostileOwner;
    rec.hostileParts = hostileParts;

    const ctrl = room && room.controller;
    const ticksDown = ctrl && ctrl.my ? num(ctrl.ticksToDowngrade) : 0;
    const nukeN = room && room.nukes ? room.nukes.length : 0;
    const lastSpawn = lastSpawnMap()[name];
    const since = global.ticksSinceLastGlobalReset ? global.ticksSinceLastGlobalReset() : 999;
    const spawnIdle = lastSpawn ? (Game.time - lastSpawn >= SPAWN_IDLE_TICKS ? 1 : 0)
        : (since >= SPAWN_IDLE_TICKS ? 1 : 0);
    const controllerDowngrade = (ticksDown > 0 && ticksDown < DOWNGRADE_WARN) ? 1 : 0;
    const nukeIncoming = nukeN > 0 ? 1 : 0;
    const lowEnergy = rec.energyState <= 1 ? 1 : 0;
    const noStorage = room && room.storage ? 0 : 1;
    rec.alerts = {
        underAttack,
        lowEnergy,
        spawnIdle,
        noStorage,
        controllerDowngrade,
        nukeIncoming,
    };
    if (empireAlerts) {
        if (underAttack) empireAlerts.underAttack++;
        if (lowEnergy) empireAlerts.lowEnergy++;
        if (spawnIdle) empireAlerts.spawnIdle++;
        if (noStorage) empireAlerts.noStorage++;
        if (controllerDowngrade) empireAlerts.controllerDowngrade++;
        if (nukeIncoming) empireAlerts.nukeIncoming++;
        empireAlerts.nukes += nukeN;
        if (controllerDowngrade) empireAlerts.downgradeRooms++;
    }

    const labs = collectLabs(room);
    if (labs) rec.labs = labs;
    const factory = collectFactory(room);
    if (factory) {
        if (!factory.product) delete factory.product;
        rec.factory = factory;
    }
    const nuker = collectNuker(room);
    if (nuker) rec.nuker = nuker;
    const powerSpawn = collectPowerSpawn(room);
    if (powerSpawn) rec.powerSpawn = powerSpawn;
    const queued = sendQueueLen(name);
    if (queued > 0) rec.terminal = {sendQueue: queued};
    const lostHere = win.events && win.events.creepsLostByRoom && win.events.creepsLostByRoom[name];
    if (lostHere > 0) rec.creepsLost = lostHere;
}

function snapshotPrev(stats) {
    const rcl = Object.create(null);
    const rooms = stats.rooms;
    if (rooms) {
        for (const name in rooms) {
            const r = rooms[name];
            rcl[name] = {p: r.controllerProgress, l: r.controllerLevel};
        }
    }
    global._grafanaPrev = {
        tick: Game.time,
        gclP: stats.gcl.progress,
        gclL: stats.gcl.level,
        gplP: stats.gpl.progress,
        gplL: stats.gpl.level,
        rcl,
    };
}

/** Spawn queues that skipped without running: age in ticks, reason, and count. */
function spawnSkipsOut() {
    const g = global._spawnSkips;
    const out = Object.create(null);
    if (!g) return out;
    for (const k in g) {
        const r = g[k];
        if (!r) continue;
        out[keyName(k)] = {
            age: Game.time - r.since,
            n: r.n,
            reason: r.reason || '',
            used: round1(r.used),
            es: num(r.es),
        };
    }
    return out;
}

function collect() {
    remoteHaulMap = null;
    const rooms = Object.create(null);
    const remotes = Object.create(null);
    const owned = global.MY_ROOMS || [];
    const seenRemote = Object.create(null);
    let remoteCount = 0;
    let incomeSum = 0;
    let expenseSum = 0;
    let spareSum = 0;
    let stockSum = 0;
    let rawSum = 0;
    let lowPowerRooms = 0;
    let energyHole = resetAge() < postResetTicks();
    const gapRooms = [];
    let offensiveGatedRooms = 0;
    let gateMod = null;
    try {
        gateMod = require('offensiveGate');
    } catch (e) { /* boot */
    }

    const win = getWin();
    const roles = collectRoles();
    const creeps = roles.n;
    const empireMinerals = Object.create(null);
    const prev = global._grafanaPrev;
    const empireAlerts = {
        underAttack: 0, lowEnergy: 0, spawnIdle: 0, noStorage: 0,
        controllerDowngrade: 0, nukeIncoming: 0, nukes: 0, downgradeRooms: 0,
    };

    processTrades();

    for (let i = 0; i < owned.length; i++) {
        const name = owned[i];
        const rec = collectOwned(Game.rooms[name], name);
        decorateOwned(rec, name, Game.rooms[name], win, roles.rooms[name], empireMinerals, prev, empireAlerts);
        rooms[name] = rec;
        incomeSum += rec.income || 0;
        expenseSum += rec.expense || 0;
        spareSum += rec.spare || 0;
        stockSum += rec.stockEnergy || 0;
        rawSum += rec.rawEnergy || 0;
        if (hasEnergyGap(rec)) {
            energyHole = true;
            gapRooms.push(name);
        }
        if (rec.lowPower) lowPowerRooms++;
        if (gateMod && Game.rooms[name]) {
            if (!gateMod.roomEligible(gateMod.roomView(Game.rooms[name]))) offensiveGatedRooms++;
        }
        if (remoteCount >= MAX_REMOTES) continue;
        const list = global.ROOM_REMOTE_TARGETS && global.ROOM_REMOTE_TARGETS[name];
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
            if (remoteCount >= MAX_REMOTES) break;
            const rName = list[j] && list[j].room;
            if (!rName || seenRemote[rName] || rooms[rName]) continue;
            seenRemote[rName] = 1;
            remoteCount++;
            remotes[rName] = collectRemote(rName);
        }
    }
    try {
        const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
        const extra = saved && (saved.estEpc || saved.skip);
        if (extra) {
            const names = Object.keys(saved.estEpc || {}).concat(Object.keys(saved.skip || {}));
            for (let i = 0; i < names.length && remoteCount < MAX_REMOTES; i++) {
                const rName = names[i];
                if (!rName || seenRemote[rName] || rooms[rName]) continue;
                seenRemote[rName] = 1;
                remoteCount++;
                remotes[rName] = collectRemote(rName);
            }
        }
    } catch (e) { /* optional */
    }

    let readiness = {};
    try {
        readiness = getEmpireReadiness() || {};
    } catch (e) {
        readiness = {};
    }
    const combat = collectCombat(roles.assigned);
    const denial = foldDenial(combat.targets);
    const cpu = Game.cpu;
    const gcl = Game.gcl;
    const gpl = Game.gpl;
    const banker = Memory._banker || {};
    const watch = Memory.cpuWatch || {};
    const deals = bankerTotals();
    const orders = marketOrders();
    const pixelKey = typeof PIXEL !== 'undefined' ? PIXEL : 'pixel';
    const militaryCreeps = (global.world && global.world.militaryCreeps && global.world.militaryCreeps.length) || 0;

    const claimRoom = claimInProgress();
    const gStore = Memory._grafana || {};
    const myOrders = collectMyOrders();
    const cachedPrices = collectCachedPrices();
    const dealsToday = collectDealsToday(gStore);
    const dt = prev && prev.tick ? Game.time - prev.tick : 0;
    const gclRate = round1(rateOverWindow(num(gcl.progress), prev && prev.gclP, !!(prev && prev.gclL != null && prev.gclL !== num(gcl.level)), dt));
    const gplRate = round1(rateOverWindow(num(gpl && gpl.progress), prev && prev.gplP, !!(prev && prev.gplL != null && prev.gplL !== num(gpl && gpl.level)), dt));

    const byModule = collectByModule(win);
    const cpuOut = {
        used: round1(watch.lastCpu != null ? watch.lastCpu : cpu.getUsed()),
        limit: num(cpu.limit),
        tickLimit: num(cpu.tickLimit),
        bucket: num(cpu.bucket),
        lowPower: lowPowerRooms,
        byModule: byModule,
        globalAge: num(global.ticksSinceLastGlobalReset && global.ticksSinceLastGlobalReset()),
        unlabeled: cpuPhases.unlabeled(byModule, win.cpuN > 0 ? win.cpuSum / win.cpuN : null),
        mem: global._memSample || null,
    };
    const heapMb = heapUsedMb();
    if (heapMb != null) cpuOut.heap = heapMb;
    const pathing = pathingOut(win);
    if (pathing) cpuOut.pathing = pathing;
    try {
        const budget = require('remoteBudget').stats();
        cpuOut.remoteBudget = round1(budget.budget);
        cpuOut.remoteCpu = round1(budget.used);
        cpuOut.yieldPerCPU = round1(budget.yieldPerCPU);
    } catch (e) { /* budget module optional */
    }
    try {
        const mil = require('militaryBudget').stats();
        cpuOut.militaryBudget = round1(mil.budget);
        cpuOut.militaryUsed = round1(mil.used);
        cpuOut.militaryGated = mil.gated ? 1 : 0;
        // Bucket/CPU no longer gate military; kept so Checks can see them.
        cpuOut.militaryCpuHot = (mil.bucketLow || mil.cpuHot || mil.overCpu) ? 1 : 0;
        cpuOut.militaryWaves = num(mil.waveChanges);
    } catch (e) { /* military budget optional */
    }

    const market = {
        credits: num(Game.market && Game.market.credits),
        trend: round1(banker.creditTrend),
        spending: num(banker.spendingAccount),
        pixels: num(Game.resources && Game.resources[pixelKey]),
        orders: orders.count,
        orderAmount: orders.remaining,
        buyCount: deals.buyCount,
        buyAmount: deals.buyAmount,
        buyCredits: deals.buyCredits,
        sellCount: deals.sellCount,
        sellAmount: deals.sellAmount,
        sellCredits: deals.sellCredits,
        energyBuyCredits: deals.energyBuyCredits,
        energySellCredits: deals.energySellCredits,
    };
    const energyPrice = cachedEnergyPrice();
    if (energyPrice != null) market.energyPrice = energyPrice;
    if (countKeys(myOrders.buy) || countKeys(myOrders.sell)) {
        market.book = {};
        if (countKeys(myOrders.buy)) market.book.buy = myOrders.buy;
        if (countKeys(myOrders.sell)) market.book.sell = myOrders.sell;
    }
    if (countKeys(dealsToday)) market.dealsToday = dealsToday;
    if (countKeys(cachedPrices)) market.prices = cachedPrices;

    let energyGovOn = 0;
    let energyGovLiquid = 0;
    let energyRecoveryRooms = 0;
    try {
        const govMod = require('module.energyGovernor');
        const govView = govMod.view();
        energyGovOn = govView.on ? 1 : 0;
        energyGovLiquid = Math.round(govView.pool || 0);
        energyRecoveryRooms = govMod.recoveryCount();
    } catch (e) { /* governor optional on the stats tick */
    }

    const empire = {
        rooms: owned.length,
        creeps,
        militaryCreeps,
        combatReady: num(readiness.combatReady),
        auxReady: num(readiness.auxReady),
        struggling: num(readiness.struggling),
        invisible: num(readiness.invisible),
        warBudget: round1(readiness.warBudget),
        ops: combat.ops,
        auxOps: combat.auxOps,
        opLimit: num(state.OPERATION_LIMIT),
        siegeLimit: num(state.SIEGE_LIMIT),
        allowOps: state.ALLOW_NEW_OPS ? 1 : 0,
        gclRate,
        gplRate,
        gclSink: Memory._gclSink ? 1 : 0,
        energyGov: energyGovOn,
        freeLiquid: energyGovLiquid,
        energyRecovery: energyRecoveryRooms,
        liquidFreeFall: readiness.liquidFreeFall ? 1 : 0,
        offensiveGatedRooms: offensiveGatedRooms,
        denialBackoff: denial.n,
        energySpend: sumEnergySpend(rooms),
        gclSinkEnergy: (Memory._gclSink && rooms[Memory._gclSink] && rooms[Memory._gclSink].gclSinkEnergy) || 0,
        creepCpuAvg: creeps ? round1((watch.lastCpu != null ? watch.lastCpu : cpu.getUsed()) / creeps) : 0,
        powerStock: typeof getResourceTotal === 'function' ? num(getResourceTotal(RESOURCE_POWER)) : 0,
        alerts: {
            underAttack: empireAlerts.underAttack,
            lowEnergy: empireAlerts.lowEnergy,
            spawnIdle: empireAlerts.spawnIdle,
            noStorage: empireAlerts.noStorage,
            controllerDowngrade: empireAlerts.controllerDowngrade,
            nukeIncoming: empireAlerts.nukeIncoming,
        },
        expansion: {
            claimTarget: claimRoom ? 1 : 0,
            claimEta: claimEtaFor(claimRoom),
            candidates: claimCandidateCount(),
        },
        terminal: {
            transfersPerTick: round1(win.transfers / (win.n > 0 ? win.n : 1)),
        },
    };
    setEmpireEnergy(empire, {
        income: incomeSum,
        expense: expenseSum,
        spare: spareSum,
        stockEnergy: stockSum,
        rawEnergy: rawSum,
    }, energyHole);
    if (energyHole) noteEnergyGap(gapRooms);
    const gauge = errorGauge();
    empire.consoleErrors = gauge.consoleErrors;
    empire.consoleErrorsTotal = gauge.consoleErrorsTotal;
    empire.plannerYields = num(global._plannerYieldTotal);
    Object.assign(empire, memoryGauge());
    const boostsReady = collectBoostsReady();
    if (countKeys(boostsReady)) empire.boostsReady = boostsReady;
    const gaps = collectBoostGaps();
    empire.boostsMissing = gaps.missing;
    empire.boostsShort = gaps.short;
    if (countKeys(roles.empire)) empire.roles = roles.empire;
    if (countKeys(empireMinerals)) empire.minerals = empireMinerals;

    const stats = {
        time: Game.time,
        credits: num(Game.market && Game.market.credits),
        pixels: num(Game.resources && Game.resources[pixelKey]),
        cpu: cpuOut,
        gcl: {
            level: num(gcl.level),
            progress: num(gcl.progress),
            progressTotal: num(gcl.progressTotal),
        },
        gpl: {
            level: num(gpl && gpl.level),
            progress: num(gpl && gpl.progress),
            progressTotal: num(gpl && gpl.progressTotal),
        },
        market,
        empire,
        rooms,
        remotes,
        combat: {
            ops: combat.ops,
            auxOps: combat.auxOps,
            campaignPhase: combat.campaignPhase,
            campaignRooms: combat.campaignRooms,
            byType: combat.byType,
            strongholdOps: combat.strongholdOps || 0,
            strongholdBlocked: combat.strongholdBlocked || 0,
            powerAtRisk: combat.powerAtRisk || 0,
            powerDecayed: (typeof global !== 'undefined' && global.POWER_DECAYED_OPS) || 0,
            targets: combat.targets,
            denialBackoff: denial.rooms,
        },
        events: eventBlock(win, empireAlerts),
        trade: {
            out: emitTradeSide(gStore.tradeOut),
            in: emitTradeSide(gStore.tradeIn),
            energyCost: gStore.energyCost || {},
        },
        allies: collectAllies(gStore),
        requests: {
            out: collectRequestsOut(gStore),
            in: collectRequestsIn(gStore),
        },
        pixelGen: {lastHour: pixelLastHour()},
        spawnSkips: spawnSkipsOut(),
    };
    try {
        const ledgerOut = require('module.energyLedger').graphite();
        if (ledgerOut) stats.ledger = ledgerOut;
    } catch (e) { /* ledger optional on the stats tick */
    }
    try {
        stats.remoteDrop = require('module.remoteLedger').stats();
    } catch (e) { /* stage b optional on the stats tick */
    }
    try {
        stats.segments = require('module.segmentManager').stats();
    } catch (e) { /* broker optional on the stats tick */
    }
    try {
        stats.plans = require('planStore').stats();
    } catch (e) { /* plan store optional on the stats tick */
    }
    try {
        stats.snaps = require('snapStore').stats();
    } catch (e) { /* snapshot store optional on the stats tick */
    }
    try {
        stats.labs = require('module.labController').stats();
    } catch (e) { /* lab stats optional on the stats tick */
    }
    return diet(stats);
}

function eventBlock(win, empireAlerts) {
    const ev = (win && win.events) || {};
    const out = {
        creepsKilled: num(ev.creepsKilled),
        creepsLost: num(ev.creepsLost),
        structuresLost: num(ev.structuresLost),
        nukesIncoming: empireAlerts ? empireAlerts.nukes : 0,
        safeModeActivated: num(ev.safeModeActivated),
        invaderCores: invaderCoreCount(),
        controllerDowngradeWarn: empireAlerts ? empireAlerts.downgradeRooms : 0,
    };
    const byRole = topCounts(ev.creepsLostByRole, 8);
    const byRoom = topCounts(ev.creepsLostByRoom, 16);
    if (countKeys(byRole)) out.creepsLostByRole = byRole;
    if (countKeys(byRoom)) out.creepsLostByRoom = byRoom;
    return out;
}

function omitZeroMap(obj) {
    if (!obj) return;
    for (const k in obj) {
        if (!(obj[k] > 0)) delete obj[k];
    }
}

function dietSpend(spend) {
    if (!spend) return false;
    for (const k in spend) {
        if (!(spend[k] > 0)) delete spend[k];
    }
    return countKeys(spend) > 0;
}

function capBookSide(side) {
    if (!side) return;
    const keys = [];
    for (const k in side) {
        const rec = side[k];
        if (!rec || !(rec.remaining > 0)) {
            delete side[k];
            continue;
        }
        keys.push(k);
    }
    if (keys.length <= BOOK_CAP) return;
    keys.sort(function (a, b) {
        return (side[b].remaining || 0) - (side[a].remaining || 0);
    });
    for (let i = BOOK_CAP; i < keys.length; i++) delete side[keys[i]];
}

function dietTrade(side) {
    if (!side) return;
    for (const player in side) {
        const rec = side[player];
        if (!rec || typeof rec !== 'object') {
            delete side[player];
            continue;
        }
        for (const k in rec) {
            if (k === 'count') continue;
            const row = rec[k];
            if (!row || typeof row !== 'object' || (!(row.amount > 0) && !(row.credits > 0))) delete rec[k];
        }
    }
}

function diet(stats) {
    if (!stats) return stats;
    const rooms = stats.rooms;
    if (rooms) {
        for (const name in rooms) {
            const rec = rooms[name];
            if (!rec) continue;
            if (rec.minerals) {
                omitZeroMap(rec.minerals);
                if (!countKeys(rec.minerals)) delete rec.minerals;
            }
            if (rec.roles) {
                omitZeroMap(rec.roles);
                if (!countKeys(rec.roles)) delete rec.roles;
            }
            if (rec.energySpend && !dietSpend(rec.energySpend)) delete rec.energySpend;
            if (rec.labs && rec.labs.boosts) {
                omitZeroMap(rec.labs.boosts);
                if (!countKeys(rec.labs.boosts)) delete rec.labs.boosts;
            }
            if (!(rec.repairBacklog > 0)) delete rec.repairBacklog;
        }
    }
    if (stats.empire) {
        if (stats.empire.minerals) {
            omitZeroMap(stats.empire.minerals);
            if (!countKeys(stats.empire.minerals)) delete stats.empire.minerals;
        }
        if (stats.empire.roles) {
            omitZeroMap(stats.empire.roles);
            if (!countKeys(stats.empire.roles)) delete stats.empire.roles;
        }
        if (stats.empire.energySpend && !dietSpend(stats.empire.energySpend)) delete stats.empire.energySpend;
        if (stats.empire.boostsReady) {
            omitZeroMap(stats.empire.boostsReady);
            if (!countKeys(stats.empire.boostsReady)) delete stats.empire.boostsReady;
        }
    }
    const market = stats.market;
    if (market && market.book) {
        capBookSide(market.book.buy);
        capBookSide(market.book.sell);
        if (market.book.buy && !countKeys(market.book.buy)) delete market.book.buy;
        if (market.book.sell && !countKeys(market.book.sell)) delete market.book.sell;
        if (!countKeys(market.book)) delete market.book;
    }
    if (stats.trade) {
        dietTrade(stats.trade.out);
        dietTrade(stats.trade.in);
    }
    return stats;
}

function dropRoomKey(stats, key) {
    const rooms = stats.rooms;
    if (!rooms) return;
    for (const name in rooms) {
        if (rooms[name]) delete rooms[name][key];
    }
}

function hasField(obj, key) {
    return !!obj && obj[key] !== undefined;
}

// Each helper returns true only if it removed something.
function removeField(obj, key) {
    if (!hasField(obj, key)) return false;
    delete obj[key];
    return true;
}

function removeRoomKeyAny(stats, key) {
    const rooms = stats.rooms;
    if (!rooms) return false;
    let removed = false;
    for (const name in rooms) {
        if (removeField(rooms[name], key)) removed = true;
    }
    return removed;
}

function anyTrue() {
    for (let i = 0; i < arguments.length; i++) {
        if (arguments[i]) return true;
    }
    return false;
}

// Optional blocks dropped by shrink, in order. Each step returns true only if it
// removed something, so shrink can skip the re-stringify after a no-op step.
const SHRINK_STEPS = [
    (s) => removeField(s, 'remotes'),
    (s) => removeField(s.combat, 'targets'),
    (s) => anyTrue(removeRoomKeyAny(s, 'minerals'), removeField(s.empire, 'minerals')),
    (s) => anyTrue(removeRoomKeyAny(s, 'roles'), removeField(s.empire, 'roles')),
    (s) => anyTrue(removeRoomKeyAny(s, 'defense'), removeRoomKeyAny(s, 'repairBacklog')),
    (s) => anyTrue(removeField(s, 'trade'), removeField(s, 'allies'), removeField(s, 'requests')),
    (s) => anyTrue(removeField(s.market, 'book'), removeField(s.market, 'prices'), removeField(s.market, 'dealsToday')),
];

function shrink(stats, json) {
    if (json.length <= MAX_SEGMENT) return json;
    for (let i = 0; i < SHRINK_STEPS.length; i++) {
        if (!SHRINK_STEPS[i](stats)) continue;
        json = JSON.stringify(stats);
        if (json.length <= MAX_SEGMENT) return json;
    }
    return json;
}

function monitorSegmentId() {
    const id = typeof GRAFANA_MONITOR_SEGMENT === 'number' ? GRAFANA_MONITOR_SEGMENT : 32;
    return id >= 0 && id <= 99 ? id : 32;
}

function publishMonitor(stats) {
    const id = monitorSegmentId();
    // Not fetched this tick. The segment broker loads it on stats ticks.
    if (RawMemory.segments[id] === undefined) {
        segMiss(id, 'monitor');
        return;
    }
    try {
        const ok = require('module.monitor').write(stats, getWin(), lastSpawnMap());
        if (!ok || !RawMemory.segments[id]) {
            RawMemory.segments[id] = JSON.stringify({t: Game.time, v: 'm32', err: 'nowrite'});
        }
    } catch (e) {
        const msg = String(e && e.message || e).slice(0, 160);
        try {
            RawMemory.segments[id] = JSON.stringify({t: Game.time, v: 'm32', err: msg});
        } catch (e2) { /* segment rejected the string */
        }
        log.e(`monitor: ${msg}`);
    }
}

function writeNow() {
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    const used = Game.cpu.getUsed();
    if (tickLimit - used < HEADROOM) {
        last.skipped = 'cpu';
        return false;
    }
    const bucket = Game.cpu.bucket;
    if (bucket != null && bucket < 2000) {
        last.skipped = 'bucket';
        publishMonitor(null);
        return false;
    }
    const seg = segmentId();
    if (RawMemory.segments[seg] === undefined) {
        last.skipped = 'segment';
        segMiss(seg, 'grafana');
        publishMonitor(null);
        return false;
    }

    const t0 = Game.cpu.getUsed();
    let stats;
    let json;
    try {
        stats = collect();
        // Before shrink mutates stats. Segment 30 JSON is unchanged.
        publishMonitor(stats);
        json = shrink(stats, JSON.stringify(stats));
    } catch (e) {
        last.skipped = 'collect';
        log.e(`grafana collect: ${e && e.message || e}`);
        if (e && e.stack) log.d(e.stack);
        if (!stats) publishMonitor(null);
        return false;
    }
    writeTransferLog();
    if (json.length > MAX_SEGMENT) {
        last.skipped = 'size';
        last.bytes = json.length;
        return false;
    }
    RawMemory.segments[seg] = json;
    last.tick = Game.time;
    last.bytes = json.length;
    last.cpu = Game.cpu.getUsed() - t0;
    last.skipped = '';
    snapshotPrev(stats);
    resetWin();
    return true;
}

function run() {
    registerProfiler();
    if (!shouldRun()) return false;
    return writeNow();
}

function status() {
    const skip = last.skipped ? ` skip ${last.skipped}` : '';
    const tSeg = transferSegmentId();
    const segs = tSeg >= 0 ? `${segmentId()}/${tSeg}` : `${segmentId()}`;
    console.log(`grafana: ${enabled() ? 'on' : 'off'} seg ${segs} every ${interval()} last ${last.tick || '—'} ${last.bytes}B cpu ${round1(last.cpu)}${skip}`);
    return last;
}

function test() {
    sample();
    const ok = writeNow();
    status();
    return ok ? 'wrote grafana segment' : `grafana write skipped (${last.skipped || 'unknown'})`;
}

if (typeof global !== 'undefined') {
    global.grafanaStatus = status;
    global.grafanaTest = test;
}

// Load marker: main.js can tell a completed module load from a cached failure.
const loadedTick = typeof Game !== 'undefined' ? Game.time : 0;

// Profiler registration is telemetry only. It runs once, on the first run(), so module load
// never touches tools.profiler. A failed profiler load must not break the module.
// Note: registerFN returns a wrapped function that is intentionally not used here, so
// registration only validates the profiler hook and never changes grafana behavior.
let profilerRegistered = false;

function registerProfiler() {
    if (profilerRegistered) return;
    profilerRegistered = true;
    try {
        profiler.registerFN(run, 'grafana.run');
        profiler.registerFN(writeNow, 'grafana.write');
        profiler.registerFN(sample, 'grafana.sample');
    } catch (e) {
        log.e(`grafana profiler: ${e && e.message || e}`);
    }
}

// Filled in place (not reassigned) so a caller that received this exports object
// during a require cycle sees the same object once the load completes.
Object.assign(module.exports, {
    loadedTick,
    shouldRun,
    run,
    sample,
    warmDeps,
    status,
    test,
    noteCreepDeath,
    noteAllyDecline,
    resetWin,
    winEvents: function () {
        return getWin().events;
    },
    appendTransfer,
    writeTransferLog,
    transferLog: getTransferLog,
    collect,
    diet,
    shrink,
    collectLabs,
    collectFactory,
    collectNuker,
    collectPowerSpawn,
    _test: {
        collectOwned,
        pruneEnergyFields,
        hasEnergyGap,
        setEmpireEnergy,
        errorGauge,
        memoryGauge,
        resetAge,
        postResetTicks,
    },
    MAX_SEGMENT,
    BOOK_CAP,
    TRANSFER_LOG_MAX,
    TRANSFER_LOG_BYTES,
});
