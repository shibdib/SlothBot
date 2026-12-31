'use strict';
/*
 * stats-phase-harness: the stats write (segments 30/31/32), the energy ledger
 * sample pair and the segment requests each sit on their own phase, never on
 * the shared Game.time % 20 === 0 gameplay tick.
 * Run: node test/stats-phase-harness.js
 */
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..', 'default', 'modules');
const memoryPersist = require(path.join(ROOT, 'module.memoryPersist.js'));

// Engine globals and sibling modules are stubbed so the real grafana, segment
// and ledger code can load under plain node.
const STUBS = {
    'tools.profiler': {registerFN() {}, registerClass() {}},
    'module.energyTracker': {snapshot() { return {last: null}; }},
    'hcReadiness': {getEmpireReadiness() { return {}; }},
    'hcState': {},
    'cpuPhases': {
        phaseDeltas() { return {deltas: {}, colonyWall: null}; },
        topKeysBySize() { return []; },
        // Complete mock of the API module.grafana uses: CPU not attributed to any module.
        unlabeled(byModule, avgTickCpu) {
            if (avgTickCpu == null) return 0;
            let labeled = 0;
            for (const k in byModule || {}) {
                if (typeof byModule[k] === 'number') labeled += byModule[k];
            }
            return Math.max(0, avgTickCpu - labeled);
        },
    },
    'module.remoteLedger': {noteSamples() {}},
    'module.memoryPersist': memoryPersist,
};
const realLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    return realLoad.apply(this, arguments);
};

let passed = 0;
let failed = 0;
function assert(cond, msg) {
    if (cond) {
        passed++;
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Standard Screeps constants (real values) so no module under test sees an undefined global.
Object.assign(global, {
    FIND_CREEPS: 101, FIND_MY_CREEPS: 102, FIND_HOSTILE_CREEPS: 103, FIND_SOURCES_ACTIVE: 104,
    FIND_SOURCES: 105, FIND_DROPPED_RESOURCES: 106, FIND_STRUCTURES: 107, FIND_MY_STRUCTURES: 108,
    FIND_HOSTILE_STRUCTURES: 109, FIND_FLAGS: 110, FIND_CONSTRUCTION_SITES: 111, FIND_MY_SPAWNS: 112,
    FIND_HOSTILE_SPAWNS: 113, FIND_MY_CONSTRUCTION_SITES: 114, FIND_HOSTILE_CONSTRUCTION_SITES: 115,
    FIND_MINERALS: 116, FIND_NUKES: 117, FIND_TOMBSTONES: 118, FIND_POWER_CREEPS: 119,
    FIND_MY_POWER_CREEPS: 120, FIND_HOSTILE_POWER_CREEPS: 121, FIND_DEPOSITS: 122, FIND_RUINS: 123,
    EVENT_ATTACK: 1, EVENT_OBJECT_DESTROYED: 2, EVENT_ATTACK_CONTROLLER: 3, EVENT_BUILD: 4,
    EVENT_HARVEST: 5, EVENT_HEAL: 6, EVENT_REPAIR: 7, EVENT_RESERVE_CONTROLLER: 8,
    EVENT_UPGRADE_CONTROLLER: 9, EVENT_EXIT: 10, EVENT_POWER: 11, EVENT_TRANSFER: 12,
    MOVE: 'move', WORK: 'work', CARRY: 'carry', ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack',
    TOUGH: 'tough', HEAL: 'heal', CLAIM: 'claim',
    BODYPART_COST: {move: 50, work: 100, attack: 80, carry: 50, heal: 250, ranged_attack: 150, tough: 10, claim: 600},
    RESOURCE_ENERGY: 'energy', RESOURCE_POWER: 'power',
    STRUCTURE_POWER_BANK: 'powerBank',
    CONTROLLER_SAFE_MODE_DURATION: 20000, TOWER_ENERGY_COST: 10, LINK_LOSS_RATIO: 0.03,
});
global.GRAFANA_STATS = true;
global.ticksSinceLastGlobalReset = () => 1000;

function setGame(time) {
    global.Game = {
        time,
        cpu: {bucket: 10000, limit: 20, tickLimit: 500, getUsed: () => 0},
        creeps: {},
        rooms: {},
        market: null,
        gcl: {level: 1, progress: 0, progressTotal: 1000},
        gpl: {level: 1, progress: 0, progressTotal: 1000},
    };
    global.Memory = {};
}

function fakeRoom(name) {
    return {
        name,
        controller: {my: true, level: 1, progress: 0, progressTotal: 1},
        sources: [],
        find() { return []; },
        getEventLog() { return []; },
        energyAvailable: 0,
        energyCapacityAvailable: 0,
    };
}

const grafana = require(path.join(ROOT, 'module.grafana.js'));
const grafanaConstants = require(path.join(ROOT, 'module.grafanaConstants.js'));
const segments = require(path.join(ROOT, 'module.segmentManager.js'));
const ledger = require(path.join(ROOT, 'module.energyLedger.js'));

function staticIds(t) {
    return segments.staticWants(t).map((p) => p[0]);
}

// (a) statsWriteDue fires once per 20 ticks, on % 20 === 13, never on % 20 === 0.
function testStatsWriteDue() {
    const fired = [];
    for (let t = 1; t <= 200; t++) {
        if (memoryPersist.statsWriteDue(t, 1000, true, 20)) fired.push(t);
    }
    assert(fired.length === 10, `statsWriteDue fires once per 20 ticks (got ${fired.length})`);
    assert(fired.every((t) => t % 20 === 13), 'statsWriteDue fires on time % 20 === 13');
    assert(!fired.some((t) => t % 20 === 0), 'statsWriteDue never fires on time % 20 === 0');
    assert(!memoryPersist.statsWriteDue(13, 5, true, 20), 'statsWriteDue is false while sinceReset < 10');
    assert(!memoryPersist.statsWriteDue(13, 1000, false, 20), 'statsWriteDue is false when disabled');
}

// (b) grafana shouldRun agrees with statsWriteDue on every tick of a 100-tick span.
function testShouldRunAgrees() {
    let fires = 0;
    for (let t = 1; t <= 100; t++) {
        setGame(t);
        const run = grafana.shouldRun();
        if (run) fires++;
        assert(run === memoryPersist.statsWriteDue(t, 1000, true, 20),
            `shouldRun agrees with statsWriteDue at t=${t}`);
    }
    assert(fires === 5, `shouldRun fires 5 times in 100 ticks (got ${fires})`);
}

// (c) segments 30/31/32 are requested exactly on the grafana write ticks.
function testSegmentRequests() {
    for (let t = 1; t <= 100; t++) {
        const ids = staticIds(t);
        const onStats = t % 20 === 13;
        for (const id of [30, 31, 32]) {
            assert(ids.includes(id) === onStats,
                `segment ${id} requested only on stats ticks (t=${t})`);
        }
    }
}

// (d) ledger snapshots on % 20 === 6, closes on % 20 === 7, and does nothing else.
function testLedgerPhase() {
    ledger.reset();
    global.MY_ROOMS = ['W1N1'];
    const heap = ledger._heap();
    let snaps = 0;
    let closes = 0;
    for (let t = 1; t <= 100; t++) {
        setGame(t);
        global.Game.rooms.W1N1 = fakeRoom('W1N1');
        const prevBefore = heap.prev;
        const samplesBefore = heap.samples;
        ledger.run();
        const phase = t % 20;
        if (phase === 6) {
            snaps++;
            assert(heap.prev && heap.prev.tick === t, `ledger snapshot on t=${t}`);
        } else if (phase === 7) {
            closes++;
            assert(heap.prev === null, `ledger close clears the snapshot on t=${t}`);
            assert(heap.samples === samplesBefore + 1, `ledger close accumulates a sample on t=${t}`);
        } else {
            assert(heap.prev === prevBefore, `no ledger work on t=${t} (phase ${phase})`);
            assert(heap.samples === samplesBefore, `no ledger sample on t=${t}`);
        }
    }
    assert(snaps === 5 && closes === 5, `ledger runs 5 snapshot/close pairs (got ${snaps}/${closes})`);
    assert(heap.samples >= 4, `ledger samples still accumulate (got ${heap.samples})`);
}

// (e) GRAFANA_PHASE override moves the stats write, grafana run and segment requests together.
function testPhaseOverride() {
    global.GRAFANA_PHASE = 3;
    try {
        assert(memoryPersist.statsWriteDue(23, 1000, true, 20), 'statsWriteDue follows GRAFANA_PHASE=3');
        assert(!memoryPersist.statsWriteDue(13, 1000, true, 20), 'statsWriteDue leaves phase 13 with GRAFANA_PHASE=3');
        setGame(23);
        assert(grafana.shouldRun(), 'shouldRun follows GRAFANA_PHASE=3');
        setGame(13);
        assert(!grafana.shouldRun(), 'shouldRun leaves phase 13 with GRAFANA_PHASE=3');
        const on = staticIds(23);
        assert(on.includes(30) && on.includes(31) && on.includes(32),
            'segments 30/31/32 requested on GRAFANA_PHASE=3 ticks');
        const off = staticIds(13);
        assert(!off.includes(30) && !off.includes(31) && !off.includes(32),
            'segments 30/31/32 not requested on phase 13 with GRAFANA_PHASE=3');
    } finally {
        delete global.GRAFANA_PHASE;
    }
}

const jobs = require(path.join(ROOT, 'module.periodicJobs.js'));

function testPeriodicJobsAvoidStats() {
    jobs._resetForTest();
    for (let t = 1; t <= 100; t++) {
        const grafana = memoryPersist.statsWriteDue(t, 1000, true, 20);
        if (grafana) {
            assert(!jobs.tickOpen(t), 'periodic jobs stay off grafana t=' + t);
        }
        const phase = t % 20;
        if (phase === 6 || phase === 7) {
            assert(!jobs.tickOpen(t), 'periodic jobs stay off energy ledger t=' + t);
        }
    }
    global.GRAFANA_PHASE = 15;
    jobs._resetForTest();
    try {
        assert(!jobs.tickOpen(15), 'override grafana 15 is reserved');
        assert(!jobs.tickOpen(6) && !jobs.tickOpen(7), 'energy ticks stay reserved under override');
        assert(jobs.tickOpen(13), 'default 13 is free when grafana moves');
    } finally {
        delete global.GRAFANA_PHASE;
        jobs._resetForTest();
    }
}

function testGrafanaStepCollectCap() {
    global.GRAFANA_STATS = true;
    setGame(20);
    global.MY_ROOMS = [];
    Game.rooms = {};
    for (let i = 0; i < 16; i++) {
        const name = 'W' + i + 'N1';
        global.MY_ROOMS.push(name);
        Game.rooms[name] = fakeRoom(name);
    }
    Game.time = 20;
    Game.cpu.getUsed = () => Object.keys((global._grafanaDraft && global._grafanaDraft.rooms) || {}).length * 3;
    global._grafanaDraft = null;
    grafana.stepCollect();
    const n = Object.keys((global._grafanaDraft && global._grafanaDraft.rooms) || {}).length;
    assert(n >= 1, 'grafana stepCollect makes room progress');
    assert(n < 16, 'grafana stepCollect returns once over COLLECT_CPU_CAP, n=' + n);
    const cap = grafanaConstants.COLLECT_CPU_CAP;
    assert(n * 3 <= cap + 3, 'grafana slice stays near the collect cap, n=' + n + ' cap=' + cap);
    global._grafanaDraft = null;
    Game.cpu.getUsed = () => 0;
}

function testGrafanaIncrementalStringify() {
    global.GRAFANA_STATS = true;
    setGame(20);
    global.MY_ROOMS = ['W1N1', 'W2N1'];
    Game.rooms = {W1N1: fakeRoom('W1N1'), W2N1: fakeRoom('W2N1')};
    Game.creeps = {};
    global._grafanaDraft = null;
    grafana.stepCollect();
    const d = global._grafanaDraft;
    assert(d && d.roomJson && typeof d.roomJson.W1N1 === 'string',
        'stepCollect pre-stringifies each owned room');
    assert(typeof d.roomJson.W2N1 === 'string', 'every collected room has a JSON fragment');
    const stats = {time: 20, rooms: d.rooms, remotes: {}};
    const json = grafana._test.stringifyStats(stats);
    const parsed = JSON.parse(json);
    assert(parsed.time === 20, 'assembled json keeps non-room fields');
    assert(parsed.rooms.W1N1 && parsed.rooms.W2N1, 'assembled json injects pre-stringified rooms');
    global._grafanaDraft = null;
}

function testCollectDefenseUsesTypedLists() {
    let structWalks = 0;
    const room = {
        get structures() {
            structWalks++;
            return [];
        },
        ramparts: [{hits: 100, hitsMax: 300, my: true, structureType: 'rampart'}],
        constructedWalls: [{hits: 50, hitsMax: 300, my: true, structureType: 'constructedWall'}],
    };
    const def = grafana._test.collectDefense(room);
    assert(structWalks === 0, 'collectDefense does not walk room.structures, walks=' + structWalks);
    assert(def.rampartMin === 100, 'rampart min comes from room.ramparts');
    assert(def.wallMin === 50, 'wall min comes from room.constructedWalls');
}

// (f) the publication tick only assembles a finished draft: no Game.creeps scan, no draft started.
function testWriteTickDoesNotRecollect() {
    setGame(33);
    global.GRAFANA_STATS = true;
    global.MY_ROOMS = ['W1N1'];
    Game.rooms = {W1N1: fakeRoom('W1N1')};
    let scans = 0;
    let firstStack = '';
    Game.creeps = new Proxy({}, {
        ownKeys(target) {
            if (!scans) firstStack = new Error().stack;
            scans++;
            return Reflect.ownKeys(target);
        },
    });
    global.RawMemory = {segments: new Proxy({}, {get: (t, p) => (p in t ? t[p] : '')})};
    global._grafanaDraft = null;
    grafana.run();
    assert(scans === 0, 'write tick does not scan Game.creeps, scans=' + scans + '\n' + firstStack);
    assert(global._grafanaDraft === null, 'write tick does not start or rebuild a draft');
    assert(last_skipped_is('draft'), 'write tick skips when the draft is not finished');
    global._grafanaDraft = null;
    Game.creeps = {};
}

function last_skipped_is(reason) {
    assert(typeof grafana.status === 'function', 'grafana.status is exported');
    return grafana.status().skipped === reason;
}

// Energy ledger samples on its own ticks; incremental grafana collection never runs there.
function testStepCollectSkipsLedgerSlots() {
    for (const phase of [ledger.SNAP_PHASE, ledger.LEDGER_PHASE]) {
        setupGrafanaGame(40 + phase, ['W1N1']);
        assert(Game.time % ledger.PERIOD === phase, 'test tick sits on ledger phase ' + phase);
        assert(grafana.stepCollect() === false, 'stepCollect is idle on ledger phase ' + phase);
        assert(global._grafanaDraft === null, 'stepCollect starts no draft on ledger phase ' + phase);
    }
    global._grafanaDraft = null;
}

function setupGrafanaGame(time, roomNames) {
    setGame(time);
    global.GRAFANA_STATS = true;
    global.MY_ROOMS = roomNames.slice();
    Game.gcl = {level: 1, progress: 10, progressTotal: 1000};
    Game.gpl = {level: 1, progress: 0, progressTotal: 1000};
    Game.market = {credits: 123, orders: []};
    Game.resources = {};
    Game.map = {getRoomLinearDistance: function (a, b) { return a === b ? 0 : 1; }};
    Game.rooms = {};
    roomNames.forEach(function (name) {
        const r = fakeRoom(name);
        r.energyAvailable = 100;
        r.energyCapacityAvailable = 300;
        r.labs = [];
        r.factory = null;
        r.nuker = null;
        r.powerSpawn = null;
        r.terminal = null;
        r.storage = null;
        r.structures = [];
        r.ramparts = [];
        r.constructedWalls = [];
        r.towers = [];
        r.controller = {my: true, level: 2, progress: 10, progressTotal: 1000, safeMode: 0, ticksToDowngrade: 10000};
        Game.rooms[name] = r;
    });
    Game.creeps = {
        c1: {memory: {role: 'claimer', destination: 'W3N1', colony: roomNames[0]}, room: {name: roomNames[0]}},
        c2: {memory: {role: 'harvester', colony: roomNames[0]}, room: {name: roomNames[0]}},
    };
    global.ROOM_REMOTE_TARGETS = {};
    global.INTEL = {};
    global.MY_USERNAME = 'me';
    global._grafanaDraft = null;
    global._grafanaPrev = null;
    global._grafanaCycleCpu = null;
    delete global._grafanaWin;
    delete global._grafanaNext;
    const segWrites = [];
    const segData = {30: '', 31: '', 32: ''};
    global.RawMemory = {segments: new Proxy(segData, {
        set: function (t, p, v) { segWrites.push(String(p)); t[p] = v; return true; },
        get: function (t, p) { return p in t ? t[p] : ''; },
    })};
    return {segWrites: segWrites, segData: segData};
}

function testWriteTickAssemblesPrebuiltDraft() {
    const ctx = setupGrafanaGame(20, ['W1N1', 'W2N1']);
    Memory._grafana = {transferLog: [{id: 't1', amount: 5}]};
    global._grafanaTransferFingerprintLast = undefined;
    grafana.stepCollect();
    const d = global._grafanaDraft;
    assert(d && d.tail && d.tail.step >= 6, 'stepCollect completes tail fragments');
    assert(d && d.json && d.json.indexOf('W1N1') !== -1, 'prebuilt json contains rooms');
    assert(d && d.stats && d.stats.rooms && d.stats.rooms.W1N1, 'draft stats contains W1N1');
    assert(d && d.stats && d.stats.rooms && d.stats.rooms.W2N1, 'draft stats contains W2N1');
    assert(d && d.stats && d.stats.empire && d.stats.empire.rooms === 2, 'empire rooms preserved');
    assert(d && d.stats && d.stats.combat && d.stats.market && d.stats.cpu && d.stats.events && d.stats.trade && d.stats.allies && d.stats.requests, 'non-room fields preserved');
    assert(d && d.stats && d.stats.spawnSkips, 'spawnSkips preserved');
    Game.time = 33;
    let scans = 0;
    Game.creeps = new Proxy(Game.creeps, {ownKeys: function (t) { scans++; return Reflect.ownKeys(t); }});
    const before30 = ctx.segWrites.filter(function (x) { return x === '30'; }).length;
    grafana.run();
    assert(scans === 0, 'write tick does zero Game.creeps scans, scans=' + scans);
    assert(ctx.segWrites.filter(function (x) { return x === '30'; }).length === before30 + 1, 'write tick writes segment 30 once');
    assert(ctx.segData[30] === d.json, 'segment 30 is prebuilt draft json');
    const parsed = JSON.parse(ctx.segData[30]);
    assert(parsed.rooms && parsed.rooms.W1N1 && parsed.empire, 'segment 30 json parses with rooms and empire');
    global._grafanaDraft = null;
    Game.creeps = {};
}

function testStepCollectDistributesRooms() {
    const names = [];
    for (let i = 0; i < 16; i++) names.push('W' + i + 'N1');
    setupGrafanaGame(20, names);
    Game.cpu.getUsed = function () { return Object.keys((global._grafanaDraft && global._grafanaDraft.rooms) || {}).length * 3; };
    global._grafanaDraft = null;
    Game.time = 20;
    grafana.stepCollect();
    const n1 = Object.keys((global._grafanaDraft && global._grafanaDraft.rooms) || {}).length;
    assert(n1 >= 1, 'first stepCollect makes room progress, n=' + n1);
    assert(n1 < 16, 'first stepCollect distributes rooms across ticks, n=' + n1);
    const cap = grafanaConstants.STEP_COLLECT_CPU_CAP || grafanaConstants.COLLECT_CPU_CAP;
    assert(cap <= 1.5, 'step collect cap <=1.5, cap=' + cap);
    assert(n1 * 3 <= cap + 3, 'step collect stays near cap, n=' + n1 + ' cap=' + cap);
    let done = false;
    for (let t = 21; t < 40; t++) {
        Game.time = t;
        grafana.stepCollect();
        if (Object.keys(global._grafanaDraft.rooms || {}).length >= 16) { done = true; break; }
    }
    assert(done, 'per-room collection completes within the cycle window');
    Game.cpu.getUsed = function () { return 0; };
    global._grafanaDraft = null;
}

function testTransferLogNotRewrittenWhenUnchanged() {
    const ctx = setupGrafanaGame(20, ['W1N1']);
    Memory._grafana = {transferLog: [{id: 't1'}]};
    global._grafanaTransferFingerprintLast = undefined;
    grafana.stepCollect();
    Game.time = 33;
    grafana.run();
    const afterFirst31 = ctx.segWrites.filter(function (x) { return x === '31'; }).length;
    assert(afterFirst31 === 1, 'first write writes transfer log segment 31 once, n=' + afterFirst31);
    Game.time = 40;
    grafana.stepCollect();
    Game.time = 53;
    grafana.run();
    const afterSecond31 = ctx.segWrites.filter(function (x) { return x === '31'; }).length;
    assert(afterSecond31 === afterFirst31, 'unchanged transfer log is not rewritten, n=' + afterSecond31);
    assert(ctx.segWrites.filter(function (x) { return x === '30'; }).length === 2, 'segment 30 written in both cycles');
    Memory._grafana.transferLog = [{id: 't1'}, {id: 't2'}];
    Game.time = 60;
    grafana.stepCollect();
    Game.time = 73;
    grafana.run();
    const afterThird31 = ctx.segWrites.filter(function (x) { return x === '31'; }).length;
    assert(afterThird31 === afterSecond31 + 1, 'changed transfer log is rewritten, n=' + afterThird31);
    delete global._grafanaTransferFingerprintLast;
    global._grafanaDraft = null;
}

function testWriteTickRefusesStaleDraft() {
    const ctx = setupGrafanaGame(20, ['W1N1']);
    Memory._grafana = {transferLog: [{id: 't1'}]};
    grafana.stepCollect();
    Game.time = 33;
    grafana.run();
    const before30 = ctx.segWrites.filter(function (x) { return x === '30'; }).length;
    assert(before30 === 1, 'fresh draft writes segment 30');
    let scans = 0;
    Game.creeps = new Proxy(Game.creeps, {ownKeys: function (t) { scans++; return Reflect.ownKeys(t); }});
    Game.time = 53;
    grafana.run();
    assert(scans === 0, 'stale write tick does zero Game.creeps scans');
    assert(ctx.segWrites.filter(function (x) { return x === '30'; }).length === before30, 'stale draft is not assembled on write tick');
    assert(last_skipped_is('draft'), 'stale draft skips with reason draft');
    global._grafanaDraft = null;
    Game.creeps = {};
}

function testClaimEtaUsesSharedPass() {
    const combat = require(path.join(ROOT, 'module.grafanaCombat.js'));
    setGame(20);
    Game.map = {getRoomLinearDistance: function (a, b) { return a === b ? 0 : 2; }};
    global.MY_ROOMS = ['W1N1'];
    let scans = 0;
    Game.creeps = new Proxy({c1: {memory: {role: 'claimer', destination: 'W9N9'}, room: {name: 'W1N1'}}}, {
        ownKeys: function (t) { scans++; return Reflect.ownKeys(t); },
    });
    const eta = combat.claimEtaFor('W3N1', [{destination: 'W3N1', roomName: 'W2N1'}]);
    assert(eta === 100, 'claimEtaFor uses shared list distance, eta=' + eta);
    assert(scans === 0, 'claimEtaFor with shared list does not scan Game.creeps');
    const eta2 = combat.claimEtaFor('W2N1', [{destination: 'W2N1', roomName: 'W2N1'}]);
    assert(eta2 === 1, 'claimEtaFor shared list in-room eta is 1');
    const eta3 = combat.claimEtaFor('W3N1', []);
    assert(eta3 === 100, 'claimEtaFor empty shared list falls back to owned rooms, eta=' + eta3);
    assert(scans === 0, 'claimEtaFor fallback with shared list does not scan Game.creeps');
    Game.creeps = {};
}

// Rising CPU clock: every collected room and every finished tail step costs a fixed unit.
function installCpuModel(roomCost, stepCost) {
    Game.cpu.getUsed = function () {
        const d = global._grafanaDraft;
        if (!d) return 0;
        return Object.keys(d.rooms || {}).length * roomCost + ((d.tail && d.tail.step) || 0) * stepCost;
    };
}

function roomNameList(count) {
    const names = [];
    for (let i = 0; i < count; i++) names.push('W' + i + 'N1');
    return names;
}

// Incremental collection through run(): bounded per tick, bounded per cycle, draft complete
// for the write tick, and the monitor copy is independent of the shrinkable stats.
function testIncrementalCostPerTickAndCycle() {
    const ctx = setupGrafanaGame(20, roomNameList(16));
    Memory._grafana = {transferLog: [{id: 't1'}]};
    const roomCost = 0.25;
    const stepCost = 0.25;
    installCpuModel(roomCost, stepCost);
    const cap = grafanaConstants.STEP_COLLECT_CPU_CAP;
    const budget = grafanaConstants.COLLECT_CYCLE_CPU_BUDGET;
    let total = 0;
    let worst = 0;
    for (let t = 20; t <= 32; t++) {
        Game.time = t;
        const before = Game.cpu.getUsed();
        grafana.run();
        const cost = Game.cpu.getUsed() - before;
        total += cost;
        worst = Math.max(worst, cost);
    }
    console.log('cpu-scale (modeled, after): worst incremental tick ' + worst.toFixed(2) + ' CPU (cap ' + cap +
        '), cycle total ' + total.toFixed(2) + ' CPU (budget ' + budget + ')');
    assert(worst <= cap + Math.max(roomCost, stepCost) + 1e-9, 'every incremental tick stays near the cap, worst=' + worst + ' cap=' + cap);
    assert(total <= budget + 1e-9, 'incremental collection stays within the cycle budget, total=' + total + ' budget=' + budget);
    assert(Math.abs(global._grafanaCycleCpu.spent - total) < 1e-9, 'cycle ledger matches measured CPU, spent=' + global._grafanaCycleCpu.spent + ' total=' + total);
    const d = global._grafanaDraft;
    assert(d && d.tail && d.tail.step >= 6 && d.stats && d.json && d.monitorStats, 'draft is complete before the write tick');
    assert(d.monitorStats !== d.stats, 'monitor gets its own copy of the stats');
    assert(Object.keys(d.monitorStats.rooms).length === 16, 'monitor copy has every room');
    const room0 = Object.keys(d.stats.rooms)[0];
    const kept = d.stats.rooms[room0];
    d.stats.rooms[room0] = {shrunk: 1};
    assert(d.monitorStats.rooms[room0] && !d.monitorStats.rooms[room0].shrunk, 'shrinking d.stats leaves the monitor copy intact');
    d.stats.rooms[room0] = kept;
    Game.time = 33;
    let scans = 0;
    Game.creeps = new Proxy(Game.creeps, {ownKeys: function (t) { scans++; return Reflect.ownKeys(t); }});
    grafana.run();
    assert(scans === 0, 'write tick after the cycle does zero Game.creeps scans, scans=' + scans);
    assert(ctx.segData[30] === d.json, 'write tick publishes the prebuilt json');
    Game.cpu.getUsed = function () { return 0; };
    Game.creeps = {};
    global._grafanaDraft = null;
    global._grafanaCycleCpu = null;
}

// Expensive rooms: the cycle budget stops collection and the write tick reports why.
function testCycleBudgetStopsCollection() {
    setupGrafanaGame(20, roomNameList(16));
    Memory._grafana = {transferLog: [{id: 't1'}]};
    const roomCost = 3;
    installCpuModel(roomCost, 0);
    const budget = grafanaConstants.COLLECT_CYCLE_CPU_BUDGET;
    for (let t = 20; t <= 32; t++) {
        Game.time = t;
        grafana.run();
    }
    const total = Game.cpu.getUsed();
    const collected = Object.keys(global._grafanaDraft.rooms).length;
    assert(total <= budget + roomCost + 1e-9, 'cycle budget stops incremental collection, total=' + total + ' budget=' + budget);
    assert(collected < 16, 'budget left the draft unfinished, collected=' + collected);
    Game.time = 33;
    grafana.run();
    assert(grafana.status().skipped === 'budget', 'write tick reports the exhausted cycle budget');
    Game.cpu.getUsed = function () { return 0; };
    global._grafanaDraft = null;
    global._grafanaCycleCpu = null;
}

// The energy ledger never samples on the tick Grafana publishes on, including overrides.
function testLedgerYieldsToGrafanaPhase() {
    ledger.reset();
    global.MY_ROOMS = ['W1N1'];
    const heap = ledger._heap();
    global.GRAFANA_PHASE = 6;
    setGame(26);
    global.Game.rooms.W1N1 = fakeRoom('W1N1');
    ledger.run();
    assert(heap.prev === null, 'ledger does not snapshot on a tick Grafana owns');
    delete global.GRAFANA_PHASE;
    setGame(26);
    global.Game.rooms.W1N1 = fakeRoom('W1N1');
    ledger.run();
    assert(heap.prev && heap.prev.tick === 26, 'ledger snapshots on its own phase when Grafana is elsewhere');
    const samplesBefore = heap.samples;
    global.GRAFANA_PHASE = 7;
    setGame(27);
    global.Game.rooms.W1N1 = fakeRoom('W1N1');
    ledger.run();
    assert(heap.prev && heap.prev.tick === 26 && heap.samples === samplesBefore, 'ledger does not close on a tick Grafana owns');
    delete global.GRAFANA_PHASE;
    ledger.reset();
}

// The ledger never samples on Grafana's tick, and keeps sampling when an override
// lands on its default pair (it relocates instead of going silent).
function testLedgerNeverOverlapsGrafana() {
    const overrides = [undefined, 3, 6, 7, 13, 16, 17];
    for (let k = 0; k < overrides.length; k++) {
        const gp = overrides[k];
        ledger.reset();
        global.MY_ROOMS = ['W1N1'];
        const heap = ledger._heap();
        if (gp === undefined) delete global.GRAFANA_PHASE;
        else global.GRAFANA_PHASE = gp;
        const owner = gp === undefined ? 13 : gp % 20;
        let snaps = 0;
        let closes = 0;
        for (let t = 1; t <= 200; t++) {
            setGame(t);
            global.Game.rooms.W1N1 = fakeRoom('W1N1');
            const samplesBefore = heap.samples;
            ledger.run();
            const snapped = !!(heap.prev && heap.prev.tick === t);
            const closed = heap.samples === samplesBefore + 1;
            if (snapped) snaps++;
            if (closed) closes++;
            assert(!((snapped || closed) && t % 20 === owner),
                'ledger sampled on the grafana tick t=' + t + ' override=' + gp);
            assert(!(ledger.isSamplingTick(t) && t % 20 === owner),
                'isSamplingTick overlaps grafana at t=' + t + ' override=' + gp);
        }
        assert(snaps === 10 && closes === 10,
            'ledger keeps sampling under override=' + gp + ' (snaps=' + snaps + ' closes=' + closes + ')');
    }
    delete global.GRAFANA_PHASE;
    ledger.reset();
}

// Incremental collection also stays off the relocated ledger pair.
function testCollectionSkipsRelocatedLedgerTicks() {
    global.GRAFANA_PHASE = 6;
    try {
        for (const t of [36, 37]) {
            setupGrafanaGame(t, ['W1N1']);
            assert(ledger.isSamplingTick(t), 'relocated ledger pair covers t=' + t);
            grafana.run();
            assert(global._grafanaDraft === null, 'no incremental collection on relocated ledger tick t=' + t);
        }
        setupGrafanaGame(38, ['W1N1']);
        grafana.run();
        assert(global._grafanaDraft !== null, 'collection runs on a free tick t=38');
    } finally {
        delete global.GRAFANA_PHASE;
        global._grafanaDraft = null;
        global._grafanaCycleCpu = null;
    }
}

// Every GRAFANA_PHASE override: incremental collection starts on exactly the open ticks of the
// shared schedule, never on Grafana's tick or a ledger tick (relocated pair included).
function testCollectionRunsOnlyOnOpenTicks() {
    for (let p = -1; p < 20; p++) {
        if (p < 0) delete global.GRAFANA_PHASE;
        else global.GRAFANA_PHASE = p;
        for (let t = 20; t < 60; t++) {
            jobs._resetForTest();
            setupGrafanaGame(t, ['W1N1']);
            grafana.stepCollect();
            const started = global._grafanaDraft !== null;
            assert(started === jobs.tickOpen(t),
                'collection started=' + started + ' but tickOpen=' + jobs.tickOpen(t) + ' at t=' + t + ' override=' + p);
            if (jobs.isGrafanaTick(t) || ledger.isSamplingTick(t)) {
                assert(!started, 'no collection on a grafana or ledger tick t=' + t + ' override=' + p);
            }
        }
    }
    delete global.GRAFANA_PHASE;
    jobs._resetForTest();
    global._grafanaDraft = null;
    global._grafanaCycleCpu = null;
}

// An empire too large for one cycle budget still publishes: the draft carries over.
function testLargeEmpirePublishesAcrossCycles() {
    const ctx = setupGrafanaGame(20, roomNameList(16));
    Memory._grafana = {transferLog: [{id: 't1'}]};
    installCpuModel(3, 0);
    let wroteAt = 0;
    for (let t = 20; t < 20 + 20 * 14 && !wroteAt; t++) {
        Game.time = t;
        grafana.run();
        if (ctx.segWrites.filter(function (x) { return x === '30'; }).length) wroteAt = t;
    }
    assert(wroteAt > 0, 'large empire eventually publishes segment 30');
    assert(wroteAt % 20 === 13, 'large empire publishes on the write tick, t=' + wroteAt);
    assert(wroteAt > 33, 'large empire needed more than one cycle, t=' + wroteAt);
    const parsed = JSON.parse(ctx.segData[30]);
    assert(Object.keys(parsed.rooms).length === 16, 'carried draft publishes every room');
    assert(global._grafanaDraft && global._grafanaDraft.published === true, 'published draft is marked published');
    Game.cpu.getUsed = function () { return 0; };
    global._grafanaDraft = null;
    global._grafanaCycleCpu = null;
}

// Samples noted while the draft collects live in a pending window; publication promotes it
// instead of discarding it, and starts a fresh window when nothing is pending.
function testWindowSurvivesCollectionToPublication() {
    setupGrafanaGame(20, ['W1N1']);
    Memory._grafana = {transferLog: [{id: 't1'}]};
    grafana.stepCollect();
    assert(global._grafanaDraft && global._grafanaDraft.published === false,
        'draft is unpublished before the write tick');
    const pending = {marker: 'sampled while collecting'};
    global._grafanaNext = pending;
    Game.time = 33;
    grafana.run();
    assert(global._grafanaDraft.published === true, 'write tick published the draft');
    assert(global._grafanaWin === pending, 'publication promotes the pending window instead of discarding it');
    assert(global._grafanaNext === null, 'pending window slot is cleared after promotion');

    setupGrafanaGame(20, ['W1N1']);
    Memory._grafana = {transferLog: [{id: 't1'}]};
    grafana.stepCollect();
    Game.time = 33;
    grafana.run();
    assert(global._grafanaWin && global._grafanaWin !== pending, 'publication without pending samples starts a fresh window');
    delete global._grafanaWin;
    delete global._grafanaNext;
    global._grafanaDraft = null;
}

// A ledger snapshot cannot close once the bucket is low on its close tick: it is dropped.
function testLedgerDropsSnapshotOnLowBucket() {
    ledger.reset();
    global.MY_ROOMS = ['W1N1'];
    const heap = ledger._heap();
    setGame(26);
    global.Game.rooms.W1N1 = fakeRoom('W1N1');
    ledger.run();
    assert(heap.prev && heap.prev.tick === 26, 'ledger snapshot taken before the low bucket');
    const samplesBefore = heap.samples;
    setGame(27);
    global.Game.cpu.bucket = 1000;
    global.Game.rooms.W1N1 = fakeRoom('W1N1');
    ledger.run();
    assert(heap.prev === null, 'low bucket drops the snapshot that can no longer close');
    assert(heap.samples === samplesBefore && heap.skipped >= 1, 'low bucket records a skip and no sample');
    ledger.reset();
}

testWindowSurvivesCollectionToPublication();
testLedgerDropsSnapshotOnLowBucket();
testGrafanaStepCollectCap();
testGrafanaIncrementalStringify();
testCollectDefenseUsesTypedLists();
testLedgerNeverOverlapsGrafana();
testCollectionSkipsRelocatedLedgerTicks();
testCollectionRunsOnlyOnOpenTicks();
testLargeEmpirePublishesAcrossCycles();
testWriteTickDoesNotRecollect();
testWriteTickAssemblesPrebuiltDraft();
testStepCollectDistributesRooms();
testTransferLogNotRewrittenWhenUnchanged();
testWriteTickRefusesStaleDraft();
testClaimEtaUsesSharedPass();
testIncrementalCostPerTickAndCycle();
testCycleBudgetStopsCollection();
testLedgerYieldsToGrafanaPhase();
testStepCollectSkipsLedgerSlots();
testStatsWriteDue();
testShouldRunAgrees();
testSegmentRequests();
testLedgerPhase();
testPhaseOverride();
testPeriodicJobsAvoidStats();

console.log(`stats-phase-harness: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
