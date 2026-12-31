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
 *
 * Split layout (pure move, no behavior change): constants in module.grafanaConstants,
 * shared helpers in module.grafanaUtil, the transfer log and trade folding in
 * module.grafanaTrade, and the market and ally-request collectors in module.grafanaMarket.
 * The combat/claim collectors live in module.grafanaCombat, the lab/factory/boost collectors
 * in module.grafanaLabs, and the diet/shrink size reduction in module.grafanaDiet.
 * Every leaf is a flat module.grafana* name. A custom loader (see test/telemetry-harness.js)
 * must resolve all of them: Constants, Util, Trade, Market, Combat, Labs, Diet.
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

// Constants, shared helpers, and the trade/market collectors live in leaf modules
// (pure move out of this file, no behavior change).
const {
    ROLE_CODE, MAX_SEGMENT, HEADROOM, COLLECT_CPU_CAP, MAX_REMOTES,
    TRANSFER_LOG_MAX, TRANSFER_LOG_BYTES, BOOK_CAP, HEAP_MB,
    SPAWN_IDLE_TICKS, PIXEL_HOUR, DOWNGRADE_WARN, SAFE_MODE_DURATION, EV_ATTACK, EV_DESTROYED,
    PHASE_SKIP, PHASE_RENAME, MODULE_NAMES, COLONY_CPU, GRAFANA_DISABLE_TICKS,
    POST_RESET_DEFAULT, INFO_FIELDS, DIAG_FIELDS, EMPIRE_ENERGY_FIELDS,
} = require('module.grafanaConstants');
const {num, round1, round4, keyName, memG, segmentId, countKeys, segMiss} = require('module.grafanaUtil');
const {
    transferSegmentId, getTransferLog, appendTransfer, writeTransferLog, emitTradeSide, processTrades,
} = require('module.grafanaTrade');
const {
    collectMyOrders, collectCachedPrices, collectDealsToday, collectAllies, collectRequestsOut, collectRequestsIn,
} = require('module.grafanaMarket');
const {
    hostileCombatParts, claimInProgress, claimEtaFor, claimCandidateCount, invaderCoreCount, foldDenial, collectCombat,
} = require('module.grafanaCombat');
const {
    collectLabs, collectFactory, collectNuker, collectPowerSpawn, collectBoostGaps, collectBoostsReady, topCounts,
} = require('module.grafanaLabs');
const {diet, shrink} = require('module.grafanaDiet');
const sliceBudget = require('module.sliceBudget');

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

function interval() {
    const n = typeof GRAFANA_INTERVAL === 'number' ? GRAFANA_INTERVAL : 20;
    return n > 0 ? n : 20;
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
        roles: Object.create(null),
        roleTicks: 0,
        overLimitTicks: 0,
        pathing: emptyPathing(),
        completedN: 0,
        cpuSeries: [],
        cpuMax: 0,
        cpuMaxT: null,
        modMax: Object.create(null),
        tagStat: Object.create(null),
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
    if (!w.cpuSeries) {
        w.completedN = 0;
        w.cpuSeries = [];
        w.cpuMax = 0;
        w.cpuMaxT = null;
        w.modMax = Object.create(null);
        w.tagStat = Object.create(null);
    }
    if (!w.roles) w.roles = Object.create(null);
    if (w.roleTicks == null) w.roleTicks = 0;
    if (w.overLimitTicks == null) w.overLimitTicks = 0;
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

// While an unpublished draft is collecting, the window it reads is frozen: new samples
// accumulate in a pending window that becomes the live one at publication, so nothing
// noted between collection and publication is lost or counted twice.
function sampleWin() {
    const d = global._grafanaDraft;
    if (d && !d.published) {
        if (!global._grafanaNext) global._grafanaNext = emptyWin();
        return global._grafanaNext;
    }
    return getWin();
}

function sample() {
    if (!enabled()) return;
    const win = sampleWin();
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

    ingestCompleted(win);
    const watch = Memory.cpuWatch;
    const prevCpu = watch && watch.lastCpu;
    if (prevCpu > 0 && isFinite(prevCpu)) {
        win.cpuSum = (win.cpuSum || 0) + prevCpu;
        win.cpuN = (win.cpuN || 0) + 1;
        if (prevCpu > Game.cpu.limit) win.overLimitTicks++;
    }

    try {
        const roleSnap = cpuWatchMod.roleSnapshot();
        for (const role in roleSnap) {
            const row = win.roles[role] || (win.roles[role] = {cpu: 0, n: 0});
            row.cpu += roleSnap[role].cpu || 0;
            row.n += roleSnap[role].n || 0;
        }
        win.roleTicks++;
    } catch (e) { /* boot */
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

const CPU_SERIES_CAP = 200;
const COMPLETED_LABEL_CAP = 12;

// Completed-tick records from module.cpuWatch, keyed by their stamped tick. The cursor lives
// on global, so it survives the window reset and every tick is counted once.
// The worst-spike ring lives in module.cpuWatch (Memory), not in the window, so resetWin()
// and the segment diet never touch it.
function ingestCompleted(win) {
    let recs;
    try {
        recs = cpuWatchMod.completedSince(global._grafanaCompletedT || 0);
    } catch (e) {
        return;
    }
    if (!recs || !recs.length) return;
    for (let i = 0; i < recs.length; i++) {
        const r = recs[i];
        global._grafanaCompletedT = r.t;
        win.completedN++;
        win.cpuSeries.push(r.cpu);
        if (win.cpuSeries.length > CPU_SERIES_CAP) win.cpuSeries.shift();
        if (win.cpuMaxT == null || r.cpu > win.cpuMax) {
            win.cpuMax = r.cpu;
            win.cpuMaxT = r.t;
        }
        for (const m in r.mods) {
            const cur = win.modMax[m];
            if (!cur || r.mods[m] > cur.max) win.modMax[m] = {max: r.mods[m], t: r.t};
        }
        for (const k in r.tags) {
            const row = win.tagStat[k] || (win.tagStat[k] = {n: 0, total: 0, max: 0, active: 0, runMax: 0});
            row.n += r.tags[k].n;
            row.total += r.tags[k].s;
            row.active++;
            if (r.tags[k].s > row.max) row.max = r.tags[k].s;
            const runMax = typeof r.tags[k].m === 'number' ? r.tags[k].m : r.tags[k].s;
            if (runMax > (row.runMax || 0)) row.runMax = runMax;
        }
    }
}

// Picks up to `cap` job keys: half by total CPU, the rest by per-tick max, so a rare
// periodic spike is not crowded out by frequent cheap tags. Leftover slots fill by total.
function pickJobKeys(tagStat, cap) {
    const keys = Object.keys(tagStat);
    const byTotal = keys.slice().sort((a, b) => tagStat[b].total - tagStat[a].total);
    const byMax = keys.slice().sort((a, b) => (tagStat[b].max - tagStat[a].max) || (tagStat[b].total - tagStat[a].total));
    const picked = [];
    const seen = Object.create(null);
    const take = function (k) {
        if (seen[k] || picked.length >= cap) return;
        seen[k] = 1;
        picked.push(k);
    };
    const half = Math.ceil(cap / 2);
    for (let i = 0; i < half && i < byTotal.length; i++) take(byTotal[i]);
    for (let i = 0; i < byMax.length; i++) take(byMax[i]);
    for (let i = 0; i < byTotal.length; i++) take(byTotal[i]);
    return picked;
}

// Compact window view: average, p95, max with its tick, top modules and jobs (capped).
function completedOut(win) {
    const series = win.cpuSeries;
    const n = series ? series.length : 0;
    if (!n) return null;
    let sum = 0;
    for (let i = 0; i < n; i++) sum += series[i];
    const sorted = series.slice().sort((a, b) => a - b);
    const out = {
        ticks: win.completedN,
        avg: round1(sum / n),
        p95: round1(sorted[Math.max(0, Math.ceil(n * 0.95) - 1)]),
        max: round1(win.cpuMax),
        maxT: win.cpuMaxT,
        mods: {},
        jobs: {},
    };
    const mods = Object.keys(win.modMax).sort((a, b) => win.modMax[b].max - win.modMax[a].max);
    for (let i = 0; i < mods.length && i < COMPLETED_LABEL_CAP; i++) {
        const row = win.modMax[mods[i]];
        out.mods[mods[i]] = {max: round1(row.max), t: row.t};
    }
    const jobs = pickJobKeys(win.tagStat, COMPLETED_LABEL_CAP);
    for (let i = 0; i < jobs.length; i++) {
        const row = win.tagStat[jobs[i]];
        out.jobs[jobs[i]] = {n: row.n, max: round1(row.max), runMax: round1(row.runMax || row.max), avg: round1(row.total / row.active)};
    }
    return out;
}

function foldEvents(room, win) {
    if (!room || typeof room.getEventLog !== 'function') return;
    const events = energyTracker.roomEventLog(room);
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
    for (const key in watch) {
        const amt = store[key];
        if (!(amt > 0)) continue;
        into[key] = (into[key] || 0) + amt;
    }
}

function spawnQueueLen(roomName) {
    if (typeof CREEP_QUEUES === 'undefined' || !CREEP_QUEUES) return 0;
    return countKeys(CREEP_QUEUES[roomName]);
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
    const claimCreeps = [];
    let n = 0;
    for (const name in Game.creeps) {
        n++;
        const creep = Game.creeps[name];
        const mem = creep && creep.memory;
        if (!mem) continue;
        if (mem.destination) assigned[mem.destination] = (assigned[mem.destination] || 0) + 1;
        if (mem.role === 'claimer' || mem.role === 'claimAttacker') {
            if (mem.destination) claimCreeps.push({destination: mem.destination, roomName: creep.room ? creep.room.name : null});
        }
        if (!mem.role) continue;
        const role = mem.role;
        empire[role] = (empire[role] || 0) + 1;
        const colony = mem.colony;
        if (!colony) continue;
        let bag = rooms[colony];
        if (!bag) bag = rooms[colony] = Object.create(null);
        bag[role] = (bag[role] || 0) + 1;
    }
    return {empire, rooms, assigned, n, claimCreeps};
}

function stepCollectRoles(d, slice) {
    if (d.roles) return true;
    if (!d.roleScan) {
        d.roleScan = {
            empire: Object.create(null),
            rooms: Object.create(null),
            assigned: Object.create(null),
            claimByName: Object.create(null),
            n: 0,
            skip: 0,
        };
    }
    const scan = d.roleScan;
    if (!scan.claimByName) scan.claimByName = Object.create(null);
    let seen = 0;
    for (const name in Game.creeps) {
        seen++;
        if (seen <= scan.skip) continue;
        const claimCreep = Game.creeps[name];
        const claimMem = claimCreep && claimCreep.memory;
        if (claimMem && (claimMem.role === 'claimer' || claimMem.role === 'claimAttacker') && claimMem.destination) {
            scan.claimByName[name] = {
                destination: claimMem.destination,
                roomName: claimCreep.room ? claimCreep.room.name : null,
            };
        }
        if (slice && (seen & 31) === 0 && slice.over()) {
            scan.skip = seen - 1;
            return false;
        }
        scan.n++;
        const mem = Game.creeps[name] && Game.creeps[name].memory;
        if (!mem) continue;
        if (mem.destination) scan.assigned[mem.destination] = (scan.assigned[mem.destination] || 0) + 1;
        if (!mem.role) continue;
        const role = mem.role;
        scan.empire[role] = (scan.empire[role] || 0) + 1;
        const colony = mem.colony;
        if (!colony) continue;
        let bag = scan.rooms[colony];
        if (!bag) bag = scan.rooms[colony] = Object.create(null);
        bag[role] = (bag[role] || 0) + 1;
    }
    d.roles = {empire: scan.empire, rooms: scan.rooms, assigned: scan.assigned, n: scan.n};
    d.roleScan = null;
    return true;
}

function noteBarrierHits(s, acc, kind) {
    if (!s || s.my === false) return;
    const h = s.hits || 0;
    if (kind === 'rampart') {
        if (!acc.rampartN || h < acc.rampartMin) acc.rampartMin = h;
        acc.rampartSum += h;
        acc.rampartN++;
    } else {
        if (!acc.wallN || h < acc.wallMin) acc.wallMin = h;
        acc.wallN++;
    }
    const max = s.hitsMax;
    if (max > 0 && h < max * 0.5) acc.backlog++;
}

function collectDefense(room) {
    const acc = {rampartMin: 0, rampartSum: 0, rampartN: 0, wallMin: 0, wallN: 0, backlog: 0};
    const ram = room && room.ramparts;
    if (ram) {
        for (let i = 0; i < ram.length; i++) noteBarrierHits(ram[i], acc, 'rampart');
    }
    const walls = room && (room.constructedWalls || room.walls);
    if (walls) {
        for (let i = 0; i < walls.length; i++) noteBarrierHits(walls[i], acc, 'wall');
    }
    return {
        rampartMin: acc.rampartMin,
        rampartAvg: acc.rampartN ? Math.round(acc.rampartSum / acc.rampartN) : 0,
        wallMin: acc.wallMin,
        repairBacklog: acc.backlog,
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

// Heap limit and external memory in MB, read at write time. Missing fields are omitted.
function heapStatsOut() {
    const out = {};
    if (!Game.cpu || typeof Game.cpu.getHeapStatistics !== 'function') return out;
    try {
        const hs = Game.cpu.getHeapStatistics();
        if (!hs) return out;
        if (hs.heap_size_limit != null) out.heapLimit = round1(hs.heap_size_limit / HEAP_MB);
        if (hs.external_memory != null) out.heapExternal = round1(hs.external_memory / HEAP_MB);
    } catch (e) {
        return out;
    }
    return out;
}

const ROLE_CAP = 32;

// Window means per role (cpu and calls per tick). A role absent on a tick counts as zero.
// Top ROLE_CAP roles by CPU are kept; the rest fold into 'other'. Keys that sanitize to the same name add up.
function roleStatsOut(win) {
    const ticks = win.roleTicks > 0 ? win.roleTicks : 1;
    const rows = [];
    for (const role in win.roles) {
        const row = win.roles[role];
        rows.push({key: keyName(role), cpu: row.cpu / ticks, n: row.n / ticks});
    }
    rows.sort((a, b) => b.cpu - a.cpu);
    const byRole = Object.create(null);
    const byRoleN = Object.create(null);
    for (let i = 0; i < rows.length; i++) {
        const key = i < ROLE_CAP ? rows[i].key : 'other';
        byRole[key] = (byRole[key] || 0) + rows[i].cpu;
        byRoleN[key] = (byRoleN[key] || 0) + rows[i].n;
    }
    for (const k in byRole) byRole[k] = round1(byRole[k]);
    for (const k in byRoleN) byRoleN[k] = round1(byRoleN[k]);
    return {byRole, byRoleN};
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
            const sample = require('remoteBudget').parkSampleFor(roomName);
            if (sample) out.parkSample = sample;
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

/** CPU average for a room from the monitor, or null when unknown. Lazy so grafana never loads the monitor at require time. */
function monitorRoomCpu(name) {
    try {
        const mod = require('module.monitor');
        const cpu = mod && typeof mod.roomCpuAvg === 'function' ? mod.roomCpuAvg(name) : null;
        return typeof cpu === 'number' && isFinite(cpu) ? cpu : null;
    } catch (e) {
        return null;
    }
}

/**
 * Per-room keys added to each owned room record. A missing key means unknown
 * or not applicable; 0 means a measured zero. lastSpawnAgo means "last seen
 * spawning", not "last started a spawn".
 */
function roomExtras(room, name, prevRcl, level, progress, lastSpawnTick) {
    const out = {};
    const cpu = monitorRoomCpu(name);
    if (cpu != null) out.cpu = cpu;
    if (room) {
        try {
            const list = room.constructionSites || [];
            let sites = 0;
            let siteProgress = 0;
            for (let i = 0; i < list.length; i++) {
                const s = list[i];
                if (!s || s.my === false) continue;
                sites++;
                siteProgress += num(s.progress);
            }
            out.sites = sites;
            if (sites > 0) out.siteProgress = Math.round(siteProgress);
        } catch (e) { /* unknown: omit sites/siteProgress */ }
        try {
            const piles = room.droppedEnergy || [];
            let dropped = 0;
            for (let i = 0; i < piles.length; i++) dropped += num(piles[i] && piles[i].amount);
            out.droppedEnergy = Math.round(dropped);
        } catch (e) { /* unknown: omit droppedEnergy */ }
    }
    // Omitted at RCL8 and when the level changed or there is no prior sample.
    if (level > 0 && level < 8 && prevRcl && prevRcl.l === level && prevRcl.p != null
        && isFinite(progress) && isFinite(prevRcl.p)) {
        out.ctrlDelta = progress - prevRcl.p;
    }
    if (lastSpawnTick > 0 && typeof Game !== 'undefined' && Game.time >= lastSpawnTick) {
        out.lastSpawnAgo = Game.time - lastSpawnTick;
    }
    return out;
}

let towerControllerMod = null;

/** Tower OK actions for this room since the last write. Reads and clears the counter. */
function takeTowerActions(name) {
    try {
        if (!towerControllerMod) towerControllerMod = require('module.towerController');
        const mod = towerControllerMod;
        return mod && typeof mod.takeTowerActions === 'function' ? mod.takeTowerActions(name) : 0;
    } catch (e) {
        towerControllerMod = null;
        return 0;
    }
}

let creepFaultModule = null;

function creepFaultMod() {
    try {
        if (!creepFaultModule) creepFaultModule = require('module.creepFault');
        return creepFaultModule;
    } catch (e) {
        creepFaultModule = null;
        return null;
    }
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
    Object.assign(rec, roomExtras(room, name, prevRcl, level, rec.controllerProgress, lastSpawnMap()[name]));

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
    let invaderCreeps = 0;
    let playerHostiles = 0;
    let keeperCreeps = 0;
    let underAttack = room && room.memory && room.memory.dangerousAttack ? 1 : 0;
    try {
        const hostiles = room && room.hostileCreeps;
        if (hostiles) {
            for (let i = 0; i < hostiles.length; i++) {
                const h = hostiles[i];
                if (!h) continue;
                const owner = h.owner && h.owner.username;
                if (owner === 'Invader') invaderCreeps++;
                else if (owner === 'Source Keeper') keeperCreeps++;
                else if (owner) playerHostiles++;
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
    rec.invaderCreeps = invaderCreeps;
    rec.playerHostiles = playerHostiles;
    rec.keeperCreeps = keeperCreeps;
    // Keep the segment schema numeric even if the optional controller is unavailable.
    rec.towerActions = num(takeTowerActions(name));
    const hostileTotals = empireAlerts && empireAlerts.hostiles;
    if (hostileTotals) {
        hostileTotals.invader += invaderCreeps;
        hostileTotals.player += playerHostiles;
        hostileTotals.keeper += keeperCreeps;
        if (playerHostiles > 0) hostileTotals.roomsWithPlayers++;
    }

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

function collectCycle() {
    const n = interval();
    return Game.time - (Game.time % n);
}

// CPU spent by incremental collection in the current cycle. Kept on global (not on the
// draft) so it also covers ticks that scan roles or return early before a draft exists.
function cycleCpu() {
    const cycle = collectCycle();
    let rec = global._grafanaCycleCpu;
    if (!rec || rec.cycle !== cycle) rec = global._grafanaCycleCpu = {cycle, spent: 0};
    return rec;
}

function cycleBudgetLeft() {
    return require('module.grafanaConstants').COLLECT_CYCLE_CPU_BUDGET - cycleCpu().spent;
}

// Enforces COLLECT_CYCLE_CPU_BUDGET: once the cycle has spent it, collection stops and
// the write tick skips with reason 'budget' instead of publishing a partial draft.
function stepCollectMetered() {
    // The tick veto is the shared schedule claim inside stepCollect; this wrapper
    // only enforces the per-cycle CPU budget.
    if (!(cycleBudgetLeft() > 0)) return false;
    // Do not start a step the cycle ceiling cannot absorb.
    if (cycleBudgetLeft() < require('module.grafanaConstants').COLLECT_STEP_RESERVE) return false;
    const t0 = Game.cpu.getUsed();
    const ran = stepCollect();
    cycleCpu().spent += Game.cpu.getUsed() - t0;
    return ran;
}

// Cheap identity of the rolling transfer log that segment 31 serializes
// (Memory._grafana.transferLog): length plus the first and last entry.
function transferLogFingerprint() {
    const log = Memory._grafana && Memory._grafana.transferLog;
    const n = log ? log.length : 0;
    if (!n) return '0';
    return n + '|' + JSON.stringify(log[0]) + '|' + JSON.stringify(log[n - 1]);
}

function getDraft() {
    const cycle = collectCycle();
    const old = global._grafanaDraft;
    // An unpublished draft survives the cycle boundary, so an empire too large to
    // collect inside one cycle budget still finishes and publishes. A published
    // draft, or one older than DRAFT_MAX_AGE_TICKS, is replaced.
    if (old && old.cycle !== cycle && !old.published
        && Game.time - old.born <= require('module.grafanaConstants').DRAFT_MAX_AGE_TICKS) {
        old.cycle = cycle;
        return old;
    }
    if (!old || old.cycle !== cycle) {
        global._grafanaDraft = {
            cycle,
            born: Game.time,
            published: false,
            roles: null,
            rooms: Object.create(null),
            remotes: Object.create(null),
            roomJson: Object.create(null),
            remoteJson: Object.create(null),
            seenRemote: Object.create(null),
            roomCursor: 0,
            incomeSum: 0,
            expenseSum: 0,
            spareSum: 0,
            stockSum: 0,
            rawSum: 0,
            lowPowerRooms: 0,
            energyHole: resetAge() < postResetTicks(),
            gapRooms: [],
            offensiveGatedRooms: 0,
            empireMinerals: Object.create(null),
            empireAlerts: {
                underAttack: 0, lowEnergy: 0, spawnIdle: 0, noStorage: 0,
                controllerDowngrade: 0, nukeIncoming: 0, nukes: 0, downgradeRooms: 0,
                hostiles: {invader: 0, player: 0, keeper: 0, roomsWithPlayers: 0},
            },
            remoteCount: 0,
        };
    }
    return global._grafanaDraft;
}

function jsonMapBlob(objs, jsons) {
    const parts = [];
    for (const name in objs) {
        const pre = jsons && jsons[name];
        parts.push('"' + name + '":' + (pre || JSON.stringify(objs[name])));
    }
    return '{' + parts.join(',') + '}';
}

function stringifyStats(stats) {
    const d = global._grafanaDraft;
    const use = d && d.cycle === collectCycle();
    const savedRooms = stats.rooms;
    const savedRemotes = stats.remotes;
    stats.rooms = {__g: 1};
    stats.remotes = {__g: 1};
    let json = JSON.stringify(stats);
    stats.rooms = savedRooms;
    stats.remotes = savedRemotes;
    json = json.replace('{"__g":1}', jsonMapBlob(savedRooms, use && d.roomJson));
    json = json.replace('{"__g":1}', jsonMapBlob(savedRemotes, use && d.remoteJson));
    return json;
}

function transferFingerprint() {
    const g = Memory._grafana || {};
    const src = g.transferLog || g.transfers || global._grafanaTransferLog || global._transferLog || null;
    if (src) return JSON.stringify(src);
    return JSON.stringify({out: g.tradeOut || null, in: g.tradeIn || null});
}

function stepCollectTail(d, slice) {
    if (!d.tail) d.tail = {step: 0};
    const tail = d.tail;
    if (!d.claimCreeps) {
        let list = (d.roles && d.roles.claimCreeps) || null;
        if (!list && d.roleScan && d.roleScan.claimByName) {
            list = [];
            for (const k in d.roleScan.claimByName) list.push(d.roleScan.claimByName[k]);
        }
        d.claimCreeps = list || [];
        tail.claimCreeps = d.claimCreeps;
    }
    while (tail.step < 6) {
        if (slice && slice.over()) return false;
        if (tail.step === 0) {
            try {
                const saved = typeof Memory !== 'undefined' && Memory._remoteBudget;
                const extra = saved && (saved.estEpc || saved.skip);
                if (extra) {
                    const names = Object.keys(saved.estEpc || {}).concat(Object.keys(saved.skip || {}));
                    for (let i = 0; i < names.length && d.remoteCount < MAX_REMOTES; i++) {
                        const rName = names[i];
                        if (!rName || d.seenRemote[rName] || d.rooms[rName]) continue;
                        d.seenRemote[rName] = 1;
                        d.remoteCount++;
                        d.remotes[rName] = collectRemote(rName);
                        d.remoteJson[rName] = JSON.stringify(d.remotes[rName]);
                    }
                }
            } catch (e) { /* optional */ }
            processTrades();
            tail.transferFingerprint = transferFingerprint();
            tail.combat = collectCombat(d.roles ? d.roles.assigned : null, d.claimCreeps);
            tail.denial = foldDenial(tail.combat.targets);
            tail.claimRoom = claimInProgress();
            tail.claimEta = claimEtaFor(tail.claimRoom, d.claimCreeps);
            tail.step++;
        } else if (tail.step === 1) {
            const gStore = Memory._grafana || {};
            tail.deals = bankerTotals();
            tail.orders = marketOrders();
            tail.myOrders = collectMyOrders();
            tail.cachedPrices = collectCachedPrices();
            tail.dealsToday = collectDealsToday(gStore);
            tail.energyPrice = cachedEnergyPrice();
            tail.tradeOut = emitTradeSide(gStore.tradeOut);
            tail.tradeIn = emitTradeSide(gStore.tradeIn);
            tail.allies = collectAllies(gStore);
            tail.requestsOut = collectRequestsOut(gStore);
            tail.requestsIn = collectRequestsIn(gStore);
            tail.step++;
        } else if (tail.step === 2) {
            const win = getWin();
            tail.readiness = getEmpireReadiness() || {};
            tail.byModule = collectByModule(win);
            tail.heapStats = heapStatsOut();
            tail.roleStats = roleStatsOut(win);
            tail.pathing = pathingOut(win);
            ingestCompleted(win);
            tail.completed = completedOut(win);
            tail.energyGovOn = 0;
            tail.energyGovLiquid = 0;
            tail.energyRecoveryRooms = 0;
            try {
                const govMod = require('module.energyGovernor');
                const govView = govMod.view();
                tail.energyGovOn = govView.on ? 1 : 0;
                tail.energyGovLiquid = Math.round(govView.pool || 0);
                tail.energyRecoveryRooms = govMod.recoveryCount();
            } catch (e) { /* governor optional */ }
            tail.boostsReady = collectBoostsReady();
            tail.boostGaps = collectBoostGaps();
            tail.step++;
        } else if (tail.step === 3) {
            tail.pixelLastHour = pixelLastHour();
            tail.spawnSkips = spawnSkipsOut();
            const ledgerOut = require('module.energyLedger').graphite();
            if (ledgerOut) tail.ledger = ledgerOut;
            try { tail.remoteDrop = require('module.remoteLedger').stats(); } catch (e) { /* optional */ }
            try { tail.segmentsStats = require('module.segmentManager').stats(); } catch (e) { /* optional */ }
            try { tail.plansStats = require('planStore').stats(); } catch (e) { /* optional */ }
            try { tail.snapsStats = require('snapStore').stats(); } catch (e) { /* optional */ }
            try { tail.labsStats = require('module.labController').stats(); } catch (e) { /* optional */ }
            tail.step++;
        } else if (tail.step === 4) {
            d.stats = collect(slice);
            tail.step++;
        } else if (tail.step === 5) {
            let json = stringifyStats(d.stats);
            if (!slice || !slice.over()) json = shrink(d.stats, json, 25000);
            if (json.length > MAX_SEGMENT) json = shrink(d.stats, json);
            d.json = json;
            tail.step++;
        }
    }
    return true;
}

/**
 * Incremental collection. This is the only place expensive domain snapshots are
 * computed. Each call is capped at STEP_COLLECT_CPU_CAP and never runs on the
 * energy-ledger ticks (slots 6 and 7) or the publication tick, which only
 * assembles the finished draft (see writeNow).
 */
function stepCollect() {
    if (!enabled()) return false;
    if (global.ticksSinceLastGlobalReset && global.ticksSinceLastGlobalReset() < 10) return false;
    const constants = require('module.grafanaConstants');
    const jobs = require('module.periodicJobs');
    // One shared schedule: refuses Grafana's publication tick, both energy-ledger
    // ticks (relocated pair included) and any tick whose combined periodic CPU
    // would exceed the shared cap.
    if (!jobs.claimKind(jobs.KIND.COLLECT, Game.time, constants.STEP_COLLECT_CPU_CAP)) return false;
    const slice = sliceBudget.begin('grafana', constants.STEP_COLLECT_CPU_CAP);
    slice.enter('roles');
    const d = getDraft();
    const owned = global.MY_ROOMS || [];
    const win = getWin();
    if (!stepCollectRoles(d, slice)) {
        slice.end();
        return true;
    }
    if (slice.over()) {
        slice.end();
        return true;
    }

    let gateMod = null;
    try {
        gateMod = require('offensiveGate');
    } catch (e) { /* boot */
    }
    const prev = global._grafanaPrev;
    while (d.roomCursor < owned.length) {
        if (slice.over()) {
            slice.end();
            return true;
        }
        slice.enter('room');
        const name = owned[d.roomCursor++];
        const rec = collectOwned(Game.rooms[name], name);
        decorateOwned(rec, name, Game.rooms[name], win, d.roles.rooms[name], d.empireMinerals, prev, d.empireAlerts);
        d.rooms[name] = rec;
        slice.enter('room.json');
        d.roomJson[name] = JSON.stringify(rec);
        d.incomeSum += rec.income || 0;
        d.expenseSum += rec.expense || 0;
        d.spareSum += rec.spare || 0;
        d.stockSum += rec.stockEnergy || 0;
        d.rawSum += rec.rawEnergy || 0;
        if (hasEnergyGap(rec)) {
            d.energyHole = true;
            d.gapRooms.push(name);
        }
        if (rec.lowPower) d.lowPowerRooms++;
        if (gateMod && Game.rooms[name]) {
            if (!gateMod.roomEligible(gateMod.roomView(Game.rooms[name]))) d.offensiveGatedRooms++;
        }
        const list = global.ROOM_REMOTE_TARGETS && global.ROOM_REMOTE_TARGETS[name];
        if (!list || d.remoteCount >= MAX_REMOTES) continue;
        for (let j = 0; j < list.length; j++) {
            if (d.remoteCount >= MAX_REMOTES) break;
            const rName = list[j] && list[j].room;
            if (!rName || d.seenRemote[rName] || d.rooms[rName]) continue;
            d.seenRemote[rName] = 1;
            d.remoteCount++;
            d.remotes[rName] = collectRemote(rName);
            d.remoteJson[rName] = JSON.stringify(d.remotes[rName]);
        }
    }
    // Tail steps are unsplittable units: start them only on a mostly fresh slice.
    if (slice.spent() < slice.cap * require('module.grafanaConstants').TAIL_FRESH_FRACTION) {
        slice.enter('tail');
        stepCollectTail(d, slice);
    }
    slice.end();
    return true;
}

function collect(slice) {
    remoteHaulMap = null;
    const d = global._grafanaDraft;
    const useDraft = d && d.cycle === collectCycle() && d.roles;
    const tail = useDraft && d.tail ? d.tail : null;
    const rooms = useDraft ? d.rooms : Object.create(null);
    const remotes = useDraft ? d.remotes : Object.create(null);
    const owned = global.MY_ROOMS || [];
    const seenRemote = useDraft ? d.seenRemote : Object.create(null);
    let remoteCount = useDraft ? d.remoteCount : 0;
    let incomeSum = useDraft ? d.incomeSum : 0;
    let expenseSum = useDraft ? d.expenseSum : 0;
    let spareSum = useDraft ? d.spareSum : 0;
    let stockSum = useDraft ? d.stockSum : 0;
    let rawSum = useDraft ? d.rawSum : 0;
    let lowPowerRooms = useDraft ? d.lowPowerRooms : 0;
    let energyHole = useDraft ? d.energyHole : resetAge() < postResetTicks();
    const gapRooms = useDraft ? d.gapRooms : [];
    let offensiveGatedRooms = useDraft ? d.offensiveGatedRooms : 0;
    let gateMod = null;
    try {
        gateMod = require('offensiveGate');
    } catch (e) { /* boot */
    }

    const win = getWin();
    const roles = useDraft ? d.roles : collectRoles();
    let claimCreeps = (d && d.claimCreeps) || (roles && roles.claimCreeps) || null;
    if (!claimCreeps && d && d.roleScan && d.roleScan.claimByName) {
        claimCreeps = [];
        for (const k in d.roleScan.claimByName) claimCreeps.push(d.roleScan.claimByName[k]);
    }
    if (!claimCreeps) claimCreeps = [];
    const creeps = roles.n;
    const empireMinerals = useDraft ? d.empireMinerals : Object.create(null);
    const prev = global._grafanaPrev;
    const empireAlerts = useDraft ? d.empireAlerts : {
        underAttack: 0, lowEnergy: 0, spawnIdle: 0, noStorage: 0,
        controllerDowngrade: 0, nukeIncoming: 0, nukes: 0, downgradeRooms: 0,
        hostiles: {invader: 0, player: 0, keeper: 0, roomsWithPlayers: 0},
    };

    if (!tail) processTrades();

    if (slice) slice.enter('room');
    for (let i = useDraft ? owned.length : 0; i < owned.length; i++) {
        if (slice && slice.over()) break;
        const name = owned[i];
        const rec = collectOwned(Game.rooms[name], name);
        decorateOwned(rec, name, Game.rooms[name], win, roles.rooms[name], empireMinerals, prev, empireAlerts);
        rooms[name] = rec;
        if (useDraft) {
            if (slice) slice.enter('room.json');
            d.roomJson[name] = JSON.stringify(rec);
            if (slice) slice.enter('room');
        }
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
            if (useDraft) d.remoteJson[rName] = JSON.stringify(remotes[rName]);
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
                if (useDraft) d.remoteJson[rName] = JSON.stringify(remotes[rName]);
            }
        }
    } catch (e) { /* optional */
    }

    let readiness = {};
    if (tail && tail.readiness) {
        readiness = tail.readiness;
    } else {
        try {
            readiness = getEmpireReadiness() || {};
        } catch (e) {
            readiness = {};
        }
    }
    const combat = tail && tail.combat ? tail.combat : collectCombat(roles.assigned);
    const denial = tail && tail.denial ? tail.denial : foldDenial(combat.targets);
    const cpu = Game.cpu;
    const gcl = Game.gcl;
    const gpl = Game.gpl;
    const banker = Memory._banker || {};
    const watch = Memory.cpuWatch || {};
    const deals = tail && tail.deals ? tail.deals : bankerTotals();
    const orders = tail && tail.orders ? tail.orders : marketOrders();
    const pixelKey = typeof PIXEL !== 'undefined' ? PIXEL : 'pixel';
    const militaryCreeps = (global.world && global.world.militaryCreeps && global.world.militaryCreeps.length) || 0;

    const claimRoom = claimInProgress();
    const gStore = Memory._grafana || {};
    const myOrders = tail && tail.myOrders ? tail.myOrders : collectMyOrders();
    const cachedPrices = tail && tail.cachedPrices ? tail.cachedPrices : collectCachedPrices();
    const dealsToday = tail && tail.dealsToday ? tail.dealsToday : collectDealsToday(gStore);
    const dt = prev && prev.tick ? Game.time - prev.tick : 0;
    const gclRate = round1(rateOverWindow(num(gcl.progress), prev && prev.gclP, !!(prev && prev.gclL != null && prev.gclL !== num(gcl.level)), dt));
    const gplRate = round1(rateOverWindow(num(gpl && gpl.progress), prev && prev.gplP, !!(prev && prev.gplL != null && prev.gplL !== num(gpl && gpl.level)), dt));

    const byModule = tail && tail.byModule ? tail.byModule : collectByModule(win);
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
    Object.assign(cpuOut, tail && tail.heapStats ? tail.heapStats : heapStatsOut(), tail && tail.roleStats ? tail.roleStats : roleStatsOut(win));
    cpuOut.overLimitTicks = num(win.overLimitTicks);
    const intentCensus = watch.intentCensus;
    if (intentCensus) {
        cpuOut.intents = num(intentCensus.total);
        cpuOut.intentDupes = num(intentCensus.dupTotal);
    }
    const pathing = tail && tail.pathing ? tail.pathing : pathingOut(win);
    if (pathing) cpuOut.pathing = pathing;
    if (!tail) ingestCompleted(win);
    const completed = tail && tail.completed ? tail.completed : completedOut(win);
    if (completed) cpuOut.completed = completed;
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
    const energyPrice = tail && tail.energyPrice != null ? tail.energyPrice : cachedEnergyPrice();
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
    if (tail && tail.energyGovOn != null) {
        energyGovOn = tail.energyGovOn;
        energyGovLiquid = tail.energyGovLiquid || 0;
        energyRecoveryRooms = tail.energyRecoveryRooms || 0;
    } else {
        try {
            const govMod = require('module.energyGovernor');
            const govView = govMod.view();
            energyGovOn = govView.on ? 1 : 0;
            energyGovLiquid = Math.round(govView.pool || 0);
            energyRecoveryRooms = govMod.recoveryCount();
        } catch (e) { /* governor optional on the stats tick */
        }
    }

    let remotesParked = 0;
    let remotesSkipped = 0;
    let remotesHeld = 0;
    let remoteHostileRooms = 0;
    for (const rName in remotes) {
        const r = remotes[rName];
        if (!r) continue;
        if (r.parked) remotesParked++;
        if (r.skip) remotesSkipped++;
        if (r.held) remotesHeld++;
        if (r.threat > 0) remoteHostileRooms++;
    }
    const faultMod = creepFaultMod();
    const creepFaults = faultMod ? num(faultMod.takeFaultCount()) : 0;
    const creepFaultsParked = faultMod ? num(faultMod.countParked(Game.time)) : 0;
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
        hostiles: empireAlerts.hostiles,
        creepFaults,
        creepFaultsParked,
        remotesParked,
        remotesSkipped,
        remotesHeld,
        remoteHostileRooms,
        expansion: {
            claimTarget: claimRoom ? 1 : 0,
            claimEta: tail && tail.claimEta != null ? tail.claimEta : claimEtaFor(claimRoom, claimCreeps),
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
    const boostsReady = tail && tail.boostsReady ? tail.boostsReady : collectBoostsReady();
    if (countKeys(boostsReady)) empire.boostsReady = boostsReady;
    const gaps = tail && tail.boostGaps ? tail.boostGaps : collectBoostGaps();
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
            out: tail && tail.tradeOut ? tail.tradeOut : emitTradeSide(gStore.tradeOut),
            in: tail && tail.tradeIn ? tail.tradeIn : emitTradeSide(gStore.tradeIn),
            energyCost: gStore.energyCost || {},
        },
        allies: tail && tail.allies ? tail.allies : collectAllies(gStore),
        requests: {
            out: tail && tail.requestsOut ? tail.requestsOut : collectRequestsOut(gStore),
            in: tail && tail.requestsIn ? tail.requestsIn : collectRequestsIn(gStore),
        },
        pixelGen: {lastHour: tail && tail.pixelLastHour != null ? tail.pixelLastHour : pixelLastHour()},
        spawnSkips: tail && tail.spawnSkips ? tail.spawnSkips : spawnSkipsOut(),
    };
    if (tail) {
        if (tail.ledger) stats.ledger = tail.ledger;
        if (tail.remoteDrop) stats.remoteDrop = tail.remoteDrop;
        if (tail.segmentsStats) stats.segments = tail.segmentsStats;
        if (tail.plansStats) stats.plans = tail.plansStats;
        if (tail.snapsStats) stats.snaps = tail.snapsStats;
        if (tail.labsStats) stats.labs = tail.labsStats;
    } else {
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
    }
    const out = diet(stats);
    // The tail's shrink mutates d.stats afterwards. The monitor reads this copy, taken
    // from the stats as collected, so segment 32 and the alerts never see dieted data.
    if (tail) d.monitorStats = JSON.parse(stringifyStats(out));
    return out;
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


function monitorSegmentId() {
    const id = typeof GRAFANA_MONITOR_SEGMENT === 'number' ? GRAFANA_MONITOR_SEGMENT : 32;
    return id >= 0 && id <= 99 ? id : 32;
}

// A grafana-side skip (CPU headroom) never reaches module.monitor.write. Tell the monitor so the
// skip is counted and the payload left in segment 32 is marked stale (sk.at > t).
function noteMonitorSkip(why) {
    try {
        require('module.monitor').noteSkip(why);
    } catch (e) { /* monitor optional on a skipped tick */
    }
}

function publishMonitor(stats) {
    const id = monitorSegmentId();
    // Not fetched this tick. The segment broker loads it on stats ticks.
    if (RawMemory.segments[id] === undefined) {
        segMiss(id, 'monitor');
        return;
    }
    try {
        const mon = require('module.monitor');
        const ok = mon.write(stats, getWin(), lastSpawnMap());
        const skipped = ok ? '' : mon.skippedNow();
        if (skipped) {
            // Skipped under CPU pressure: not a fresh write. Keep the previous payload (its
            // own t shows its age); the next real write reports the skip count in `sk`.
            // Only an empty segment gets a stub so a consumer never reads nothing.
            if (!RawMemory.segments[id]) {
                RawMemory.segments[id] = JSON.stringify({t: Game.time, v: 'm32', err: 'skip', why: skipped});
            }
            return;
        }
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

/** True once stepCollect has finished the draft for this cycle (all owned rooms, remotes and prebuilt tail fragments). */
function draftReady() {
    const d = global._grafanaDraft;
    const owned = global.MY_ROOMS || [];
    const maxAge = require('module.grafanaConstants').DRAFT_MAX_AGE_TICKS;
    return !!(d && !d.published && Game.time - d.born <= maxAge && d.roles && d.roomCursor >= owned.length && d.tail && d.tail.step >= 6 && d.stats && d.json && d.monitorStats);
}

// Publication promotes the window that sampled while the draft collected.
function rollWin() {
    global._grafanaWin = global._grafanaNext || emptyWin();
    global._grafanaNext = null;
}

function writeNow() {
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    const used = Game.cpu.getUsed();
    if (tickLimit - used < HEADROOM) {
        last.skipped = 'cpu';
        noteMonitorSkip('cpu');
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

    // The publication tick only assembles a finished draft. When it is not ready
    // nothing is collected here, not even the monitor fallback (publishMonitor(null)
    // rebuilds its summary live and scans Game.creeps). Segment 32 keeps its last
    // stamped payload until the next finished draft.
    if (!draftReady()) {
        last.skipped = cycleBudgetLeft() > 0 ? 'draft' : 'budget';
        return false;
    }
    const slice = sliceBudget.begin('grafana', require('module.grafanaConstants').WRITE_ASSEMBLE_CPU_CAP);
    const t0 = slice.start;
    const draft = global._grafanaDraft;
    const stats = draft.stats;
    const json = draft.json;
    try {
        // The copy taken in collect(), before the tail's shrink dieted d.stats.
        // Segment 30 JSON is unchanged.
        publishMonitor(draft.monitorStats);
        slice.enter('write.assemble');
    } catch (e) {
        slice.end();
        last.skipped = 'collect';
        log.e(`grafana collect: ${e && e.message || e}`);
        if (e && e.stack) log.d(e.stack);
        if (!stats) publishMonitor(null);
        return false;
    }
    const transferFingerprint = transferLogFingerprint();
    if (transferFingerprint !== global._grafanaTransferFingerprintLast) {
        writeTransferLog();
        global._grafanaTransferFingerprintLast = transferFingerprint;
    }
    if (json.length > MAX_SEGMENT) {
        slice.end();
        last.skipped = 'size';
        last.bytes = json.length;
        return false;
    }
    slice.enter('write.segment');
    RawMemory.segments[seg] = json;
    slice.end();
    last.tick = Game.time;
    last.bytes = json.length;
    last.cpu = Game.cpu.getUsed() - t0;
    last.skipped = '';
    draft.published = true;
    snapshotPrev(stats);
    rollWin();
    return true;
}

function run() {
    registerProfiler();
    if (!enabled()) return false;
    if (global.ticksSinceLastGlobalReset && global.ticksSinceLastGlobalReset() < 10) return false;
    // Publication tick only assembles. Incremental collection runs on every other tick.
    if (!shouldRun()) {
        stepCollectMetered();
        return false;
    }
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
    stepCollect,
    diet,
    shrink,
    collectLabs,
    collectFactory,
    collectNuker,
    collectPowerSpawn,
    _test: {
        completedOut,
        ingestCompleted,
        getWin,
        collectOwned,
        pruneEnergyFields,
        hasEnergyGap,
        setEmpireEnergy,
        errorGauge,
        memoryGauge,
        resetAge,
        postResetTicks,
        heapStatsOut,
        roleStatsOut,
        roomExtras,
        stringifyStats,
        collectDefense,
        collectRoles,
    },
    MAX_SEGMENT,
    BOOK_CAP,
    TRANSFER_LOG_MAX,
    TRANSFER_LOG_BYTES,
});
