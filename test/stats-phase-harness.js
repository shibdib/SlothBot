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
    'cpuPhases': {},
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

Object.assign(global, {
    FIND_STRUCTURES: 1, FIND_DROPPED_RESOURCES: 2, FIND_TOMBSTONES: 3, FIND_RUINS: 4,
    FIND_HOSTILE_CREEPS: 5, FIND_SOURCES: 6,
    EVENT_HARVEST: 1, EVENT_BUILD: 2, EVENT_REPAIR: 3, EVENT_ATTACK: 4, EVENT_HEAL: 5,
    EVENT_UPGRADE_CONTROLLER: 6, EVENT_TRANSFER: 7,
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

function remoteEmpireFold(remotes) {
    let parked = 0;
    let skipped = 0;
    let held = 0;
    let hostile = 0;
    let income = 0;
    const names = [];
    for (const rName in remotes) {
        const r = remotes[rName];
        if (!r) continue;
        names.push(rName);
        if (r.parked) parked++;
        if (r.skip) skipped++;
        if (r.held) held++;
        if (r.threat > 0) hostile++;
        income += r.income || 0;
    }
    names.sort();
    return {names: names.join(','), parked, skipped, held, hostile, income, n: names.length};
}

function testGrafanaYieldKeepsEmpireTotals() {
    global.GRAFANA_STATS = true;
    setGame(20);
    global.MY_ROOMS = ['W1N1', 'W2N1'];
    Game.rooms = {
        W1N1: Object.assign(fakeRoom('W1N1'), {energyInfo: {income: 10, expense: 0, spareIncome: 0}}),
        W2N1: Object.assign(fakeRoom('W2N1'), {energyInfo: {income: 10, expense: 0, spareIncome: 0}}),
    };
    Game.creeps = {};
    global._grafanaDraft = null;
    Game.cpu.getUsed = () => Object.keys((global._grafanaDraft && global._grafanaDraft.rooms) || {}).length * 5;
    grafana.stepCollect();
    const d = global._grafanaDraft;
    const n = Object.keys((d && d.rooms) || {}).length;
    assert(n === 2, 'both rooms are in the draft after an early yield, n=' + n);
    assert(d.incomeSum === 20, 'empire totals include every serialized room, incomeSum=' + d.incomeSum);
    global._grafanaDraft = null;
    Game.cpu.getUsed = () => 0;
}

function testGrafanaYieldKeepsRemoteTotals() {
    global.GRAFANA_STATS = true;
    setGame(20);
    global.MY_ROOMS = ['W1N1', 'W2N1'];
    Game.rooms = {
        W1N1: Object.assign(fakeRoom('W1N1'), {energyInfo: {income: 10, expense: 0, spareIncome: 0}}),
        W2N1: Object.assign(fakeRoom('W2N1'), {energyInfo: {income: 10, expense: 0, spareIncome: 0}}),
    };
    Game.creeps = {};
    global.ROOM_REMOTE_TARGETS = {
        W1N1: [{room: 'E1N1'}],
        W2N1: [{room: 'E2N1'}],
    };
    STUBS['module.energyTracker'].snapshot = function (name) {
        if (name === 'E1N1') return {income: 7, expense: 1, harvestPot: 10, idleSources: 0};
        if (name === 'E2N1') return {income: 8, expense: 1, harvestPot: 10, idleSources: 0};
        return {income: 0, expense: 0, harvestPot: 0, idleSources: 0};
    };

    global._grafanaDraft = null;
    Game.cpu.getUsed = () => 0;
    grafana.stepCollect();
    const full = remoteEmpireFold((global._grafanaDraft && global._grafanaDraft.remotes) || {});
    assert(full.n === 2, 'non-yield collect has both remotes, n=' + full.n + ' names=' + full.names);
    assert(full.income === 15, 'non-yield remote income is 7+8, income=' + full.income);

    global._grafanaDraft = null;
    Game.cpu.getUsed = () => Object.keys((global._grafanaDraft && global._grafanaDraft.rooms) || {}).length * 5;
    grafana.stepCollect();
    const yielded = remoteEmpireFold((global._grafanaDraft && global._grafanaDraft.remotes) || {});
    assert(yielded.names === full.names, 'yield keeps per-room remotes, got ' + yielded.names + ' want ' + full.names);
    assert(yielded.income === full.income, 'yield remote income matches non-yield, got ' + yielded.income);
    assert(yielded.parked === full.parked && yielded.skipped === full.skipped
        && yielded.held === full.held && yielded.hostile === full.hostile,
        'yield empire remote totals match non-yield');
    assert(global._grafanaDraft.rooms.W1N1 && global._grafanaDraft.rooms.W2N1,
        'owned rooms stay present with remotes');

    delete global.ROOM_REMOTE_TARGETS;
    STUBS['module.energyTracker'].snapshot = function () { return {last: null}; };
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

function testGrafanaReusesPrevWhenSliceTight() {
    global.GRAFANA_STATS = true;
    setGame(20);
    const sliceBudget = require(path.join(__dirname, '../default/modules/module.sliceBudget.js'));
    let used = 0;
    Game.cpu.getUsed = () => used;
    const slice = sliceBudget.begin('grafana', 8);
    used = 7;
    const rec = {
        controllerLevel: 8,
        controllerProgress: 0,
        controllerProgressTotal: 0,
        gclSink: false,
        energyState: 2,
        income: 0,
        expense: 0,
        spare: 0,
        stockEnergy: 0,
    };
    const win = {n: 1, spawnSlots: {}, spawnBusy: {}, spend: {}};
    let defenseWalks = 0;
    const room = fakeRoom('W1N1');
    room.ramparts = [{
        get hits() { defenseWalks++; return 100; },
        hitsMax: 300,
        my: true,
        structureType: 'rampart',
    }];
    room.constructedWalls = [];
    room.droppedEnergy = [{amount: 99}];
    room.hostileCreeps = [];
    const prevDefense = {rampartMin: 9, rampartAvg: 10, wallMin: 1};
    const prev = {
        tick: 1,
        rooms: {
            W1N1: {droppedEnergy: 12, defense: prevDefense, repairBacklog: 3},
        },
        rcl: {W1N1: {l: 8, p: 0}},
    };
    grafana._test.decorateOwned(rec, 'W1N1', room, win, null, {}, prev, null, slice);
    assert(defenseWalks === 0, 'tight grafana slice does not walk ramparts, walks=' + defenseWalks);
    assert(rec.droppedEnergy === 12, 'tight slice reuses prev droppedEnergy, got ' + rec.droppedEnergy);
    assert(rec.defense && rec.defense.rampartMin === 9, 'tight slice reuses prev defense keys');
    assert(rec.repairBacklog === 3, 'tight slice keeps repairBacklog');
    const keys = Object.keys(rec.defense).sort().join(',');
    assert(keys === 'rampartAvg,rampartMin,wallMin', 'defense keys stay identical, got ' + keys);
    Game.cpu.getUsed = () => 0;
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

testGrafanaStepCollectCap();
testGrafanaYieldKeepsEmpireTotals();
testGrafanaYieldKeepsRemoteTotals();
testGrafanaIncrementalStringify();
testGrafanaReusesPrevWhenSliceTight();
testCollectDefenseUsesTypedLists();
testStatsWriteDue();
testShouldRunAgrees();
testSegmentRequests();
testLedgerPhase();
testPhaseOverride();
testPeriodicJobsAvoidStats();

console.log(`stats-phase-harness: ${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
