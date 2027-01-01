'use strict';
/*
 * Regression test for the incremental energy ledger.
 *
 * Before: takeSnapshots/closeSample refreshed every tracked room on
 * phases 6 and 7 (unbounded finds + event-log folds in one tick).
 * After: per-room consecutive before/after pairs, at most ROOMS_PER_TICK
 * (2) rooms per tick, <=2 CPU per tick and <=10 CPU per 20-tick cycle
 * (cost model below), no collection on the grafana phase (13) or reserved phases,
 * and accounting for an equivalent pair is unchanged (harvest 10/tick
 * per room => inc.hv == samples*10, residual 0, remote samples match).
 *
 * Run: node test/energy-ledger-incremental.test.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

global.EVENT_HARVEST = 1;
global.EVENT_BUILD = 2;
global.EVENT_REPAIR = 3;
global.EVENT_ATTACK = 4;
global.EVENT_HEAL = 5;
global.EVENT_UPGRADE_CONTROLLER = 6;
global.EVENT_TRANSFER = 7;
global.FIND_DROPPED_RESOURCES = 101;
global.FIND_TOMBSTONES = 102;
global.FIND_RUINS = 103;
global.FIND_HOSTILE_CREEPS = 104;
global.RESOURCE_ENERGY = 'energy';
global.TOWER_ENERGY_COST = 10;
global.LINK_LOSS_RATIO = 0.03;
global.BODYPART_COST = {work: 100, carry: 50, move: 50, attack: 80, ranged_attack: 150, heal: 250, claim: 600, tough: 10};
global.WORK = 'work';

// Slice mock: over() returns this, so a test can stop a close early.
let forceOver = false;
let tickFinds = 0;
let tickEventLogs = 0;
let tickRooms = new Set();
// Cost model: a room.find costs 0.2 CPU, a getEventLog read 0.3 CPU.
let cpuUsed = 0;
const remoteSamples = [];
let trackerExports = null;

const trackerPath = path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js');
const ledgerPath = path.join(__dirname, '..', 'default', 'modules', 'module.energyLedger.js');
const schedPath = path.join(__dirname, '..', 'default', 'modules', 'module.tickSchedule.js');

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'tools.profiler') return {registerObject: () => {}};
    if (request === 'module.sliceBudget') {
        return {begin: () => ({enter: () => {}, over: () => forceOver, spent: () => 0, cap: 2, end: () => {}})};
    }
    if (request === 'module.tickSchedule') {
        return origLoad.call(this, schedPath, parent, isMain);
    }
    if (request === 'module.energyLedger') {
        return origLoad.call(this, ledgerPath, parent, isMain);
    }
    if (request === 'module.energyTracker') {
        if (!trackerExports) {
            trackerExports = origLoad.call(this, path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js'), parent, isMain);
        }
        return trackerExports;
    }
    if (request === 'module.remoteLedger') {
        return {noteSamples: (rows) => { for (const r of rows || []) remoteSamples.push(r); }};
    }
    return origLoad.apply(this, arguments);
};

delete require.cache[require.resolve(trackerPath)];
delete require.cache[require.resolve(ledgerPath)];
const tracker = require(trackerPath);
const ledger = require(ledgerPath);

function makeRoom(name, idx) {
    const sourceId = 'src' + idx;
    return {
        name,
        sources: [{id: sourceId}],
        containers: [{id: 'cont' + idx, store: {energy: 100}}],
        links: [],
        towers: [{id: 'tow' + idx, store: {energy: 50}}],
        spawns: [],
        extensions: [],
        labs: [],
        storage: {id: 'stor' + idx, my: true, store: {energy: 1000 + idx * 1000}},
        terminal: null,
        nuker: null,
        powerSpawn: null,
        factory: null,
        hostileCreeps: [],
        droppedEnergy: [],
        tombstones: [],
        ruins: [],
        _tombstones: [],
        _ruins: [],
        _mockEvents: [],
        _sourceId: sourceId,
        find() { tickFinds++; tickRooms.add(this.name); cpuUsed += 0.2; return []; },
        getEventLog() { tickEventLogs++; tickRooms.add(this.name); cpuUsed += 0.3; return this._mockEvents; },
    };
}

const ownedNames = ['W1N1', 'W2N1', 'W3N1'];
const remoteNames = ['W4N1', 'W5N1', 'W6N1'];
const allNames = ownedNames.concat(remoteNames);
const rooms = {};
allNames.forEach((n, i) => { rooms[n] = makeRoom(n, i); });

global.MY_ROOMS = ownedNames.slice();
global.ROOM_REMOTE_TARGETS = {
    W1N1: [{room: 'W4N1', source: 'src3'}],
    W2N1: [{room: 'W5N1', source: 'src4'}],
    W3N1: [{room: 'W6N1', source: 'src5'}],
};
global.Game = {
    time: 0,
    rooms,
    creeps: {},
    cpu: {bucket: 10000, getUsed: () => cpuUsed},
    market: {incomingTransactions: [], outgoingTransactions: [], orders: {}, calcTransactionCost: () => 0},
    getObjectById: () => null,
};
global.Memory = {};

const sched = ledger.schedule();
assert(sched, 'ledger.schedule() missing (pre-fix ledger has no shared schedule)');
assert.strictEqual(sched.grafanaPhase, 13, 'default grafana phase');
assert(sched.grafanaPhase !== sched.snapPhase && sched.grafanaPhase !== sched.closePhase, 'grafana overlaps ledger phases');
for (const slot of sched.slots) {
    assert.strictEqual(slot.after, slot.before + 1, 'slot phases must be consecutive');
    assert(sched.reservedPhases.indexOf(slot.before) === -1, 'before phase is reserved');
    assert(sched.reservedPhases.indexOf(slot.after) === -1, 'after phase is reserved');
}
// One shared schedule: the tracker serves exactly the ledger's resolver.
assert.deepStrictEqual(tracker.tickSchedule(), sched, 'tracker and ledger schedules differ');

const heap = ledger._heap();
const lastSeen = {};
const sampleTicks = [];
let maxFindsPerTick = 0;
let maxEventLogsPerTick = 0;
let maxRoomsPerTick = 0;
let maxTickCpu = 0;
const cycleCpu = {};
let grafanaViolations = 0;

// Storage grows 10 per tick and the event log harvests 10 per tick, so an
// equivalent consecutive pair always has hv 10, d 10, residual 0.
function beginTick(tick) {
    global.Game.time = tick;
    tickFinds = 0;
    tickEventLogs = 0;
    tickRooms = new Set();
    heap.lastCpu = 0;
    for (let i = 0; i < allNames.length; i++) {
        const room = rooms[allNames[i]];
        room.storage.store.energy = 1000 + i * 1000 + tick * 10;
        room._mockEvents = tick === 0 ? [] :
            [{event: global.EVENT_HARVEST, objectId: 'creep' + i, data: {amount: 10, targetId: room._sourceId}}];
    }
}

// 4 cycles: one snap/close pair per 20 ticks (2 rooms). 6 rooms rotate.
for (let tick = 0; tick < 80; tick++) {
    beginTick(tick);
    ledger.run();
    maxFindsPerTick = Math.max(maxFindsPerTick, tickFinds);
    maxEventLogsPerTick = Math.max(maxEventLogsPerTick, tickEventLogs);
    maxRoomsPerTick = Math.max(maxRoomsPerTick, tickRooms.size);
    maxTickCpu = Math.max(maxTickCpu, heap.lastCpu);
    const cycle = Math.floor(tick / 20);
    cycleCpu[cycle] = (cycleCpu[cycle] || 0) + heap.lastCpu;
    if (tick % 20 === sched.grafanaPhase && (tickFinds > 0 || tickEventLogs > 0)) grafanaViolations++;
    for (const name of allNames) {
        const r = heap.rooms[name];
        if (r && r.seen === tick && lastSeen[name] !== tick) {
            sampleTicks.push({name, tick});
            lastSeen[name] = tick;
        }
    }
}

// Bounded rooms per tick: pre-fix code refreshed all 6 rooms on phases 6/7;
// the fix must stay within ROOMS_PER_TICK rooms per tick (one FIND_DROPPED
// and at most one event-log fold per room).
const cap = ledger.ROOMS_PER_TICK;
assert(cap <= 2, 'ROOMS_PER_TICK over 2: ' + cap);
assert(maxRoomsPerTick <= cap, 'rooms per tick unbounded: ' + maxRoomsPerTick);
assert(maxFindsPerTick <= cap, 'finds per tick unbounded: ' + maxFindsPerTick);
assert(maxEventLogsPerTick <= cap, 'event-log folds per tick unbounded: ' + maxEventLogsPerTick);
assert(maxTickCpu <= 2, 'ledger CPU per tick over 2: ' + maxTickCpu);
for (const c in cycleCpu) {
    assert(cycleCpu[c] <= 10, 'ledger CPU per cycle over 10 in cycle ' + c + ': ' + cycleCpu[c]);
}
assert.strictEqual(grafanaViolations, 0, 'ledger collection ran on the grafana phase');

// Consecutive before/after per room: every sample lands on an after
// phase whose previous tick is that slot's before phase.
assert(sampleTicks.length > 0, 'no samples recorded');
for (const s of sampleTicks) {
    const phase = s.tick % 20;
    const slot = sched.slots.find((x) => x.after === phase);
    assert(slot, 'sample for ' + s.name + ' at tick ' + s.tick + ' is not on an after phase');
    assert.strictEqual(slot.before, phase - 1, 'sample pair is not consecutive per room');
}

// One pair per cycle: 2 rooms sampled, and every room is reached within
// 3 cycles (6 rooms / 2 per pair). Extra leftover pairs were a CPU regression.
for (let c = 0; c < 4; c++) {
    const n = sampleTicks.filter((s) => Math.floor(s.tick / 20) === c).length;
    assert.strictEqual(n, cap, 'cycle ' + c + ' sampled ' + n + ' rooms (want ' + cap + ')');
}
for (const name of allNames) {
    const n = sampleTicks.filter((s) => s.name === name).length;
    assert(n >= 1, 'room ' + name + ' never sampled in 80 ticks');
}

// Accounting equivalence for equivalent pairs.
let totalSamples = 0;
for (const name of allNames) {
    const r = heap.rooms[name];
    assert(r && r.n > 0, 'room ' + name + ' was never sampled (deferred work lost)');
    totalSamples += r.n;
}
const graphite = ledger.graphite();
assert(graphite, 'graphite() returned null after samples');
assert.strictEqual(graphite.inc.hv, totalSamples * 10, 'harvest accounting mismatch');
assert.strictEqual(graphite.res, 0, 'residual must be 0 for the harvest-only scenario');
assert.strictEqual(graphite.sp.bld || 0, 0, 'unexpected build spend');
assert(remoteSamples.length > 0, 'no remote samples forwarded');
for (const row of remoteSamples) {
    assert.strictEqual(row.flow.inc.hv, 10, 'remote sample harvest mismatch for ' + row.name);
    assert.strictEqual(row.flow.d, 10, 'remote sample delta mismatch for ' + row.name);
}

// Shared-schedule overrides: grafana must never land on snap/close or
// on a reserved job phase, and slots must never include grafana.
for (const ov of [{grafanaPhase: 6}, {grafanaPhase: 7}, {grafanaPhase: 8}, {snapPhase: 13}, {grafanaPhase: 13}]) {
    const s = tracker.resolveTickSchedule(ov);
    assert(s.grafanaPhase !== s.snapPhase, 'grafana overlaps snap for ' + JSON.stringify(ov));
    assert(s.grafanaPhase !== s.closePhase, 'grafana overlaps close for ' + JSON.stringify(ov));
    assert(s.reservedPhases.indexOf(s.snapPhase) === -1, 'snap is reserved');
    for (const slot of s.slots) {
        assert(slot.before !== s.grafanaPhase && slot.after !== s.grafanaPhase, 'slot includes grafana phase');
    }
}
global.GRAFANA_PHASE = 6;
const overridden = ledger.schedule();
assert(overridden.grafanaPhase !== 6 && overridden.grafanaPhase !== 7, 'global grafana override not shifted away from ledger');
delete global.GRAFANA_PHASE;

// Close stopped by the slice budget after one room: the unclosed room is
// re-queued (cursor rewound) and sampled on the next cycle's pair.
ledger.reset();
const onlySlot = ledger.schedule().slots[0];
assert(onlySlot, 'schedule has the snap/close pair');
const origin = 100;
const closeTick = origin + onlySlot.after;
const followCloseTick = origin + 20 + onlySlot.after;
let deferred = null;
for (let tick = origin; tick < origin + 80; tick++) {
    beginTick(tick);
    let groupNames = null;
    if (tick === closeTick) {
        groupNames = heap.slotGroup.map((g) => g.name);
        assert.strictEqual(groupNames.length, 2, 'before tick captured two rooms');
    }
    forceOver = tick === closeTick;
    ledger.run();
    forceOver = false;
    if (tick === closeTick) {
        const closed = groupNames.filter((n) => heap.rooms[n] && heap.rooms[n].seen === closeTick);
        assert.strictEqual(closed.length, 1, 'slice over: exactly one room closed');
        deferred = groupNames.find((n) => closed.indexOf(n) === -1);
        assert(!heap.rooms[deferred], 'deferred room must not be recorded from a partial close');
        assert(heap.requeued >= 1, 'unclosed room was not re-queued');
    }
    if (tick === followCloseTick) {
        assert(heap.rooms[deferred] && heap.rooms[deferred].seen === followCloseTick,
            'deferred room ' + deferred + ' not sampled on the next slot');
    }
}
for (const name of allNames) {
    assert(heap.rooms[name] && heap.rooms[name].n > 0, 'room ' + name + ' lost after a budget-stopped close');
    assert.strictEqual(heap.rooms[name].res, 0, 'residual after re-queue for ' + name);
}

// One shared schedule: grafana never shares a tick with a ledger slot or
// with another job, including under overrides.
const ts = require(schedPath);
for (const ov of [{}, {grafanaPhase: 6}, {grafanaPhase: 7}, {snapPhase: 12}, {snapPhase: 13}, {terminalPhase: 13}]) {
    const s = ts.resolve(ov);
    const ticks = [s.snapPhase, s.closePhase, s.terminalPhase, s.remotePhase, s.plannerPhase, s.grafanaPhase];
    assert.strictEqual(new Set(ticks).size, ticks.length, 'jobs share a tick for ' + JSON.stringify(ov));
    for (let t = 0; t < 40; t++) {
        if (ts.isGrafana(t, ov)) assert.strictEqual(ts.ledgerSlot(t, ov), null, 'grafana on a ledger tick ' + t);
    }
}

// Global override: the real ledger does no work on the resolved grafana tick.
ledger.reset();
global.GRAFANA_PHASE = 7;
let ovViolations = 0;
for (let tick = 200; tick < 280; tick++) {
    beginTick(tick);
    ledger.run();
    if (ts.isGrafana(tick) && tickRooms.size > 0) ovViolations++;
}
delete global.GRAFANA_PHASE;
assert.strictEqual(ovViolations, 0, 'ledger ran on the overridden grafana tick');
for (const name of allNames) {
    assert(heap.rooms[name] && heap.rooms[name].n > 0, 'room ' + name + ' not sampled under grafana override');
}

// The publisher gates on the same resolver.
const fs = require('fs');
const grafanaSrc = fs.readFileSync(path.join(__dirname, '..', 'default', 'modules', 'module.grafana.js'), 'utf8');
assert(grafanaSrc.indexOf("require('module.tickSchedule').isGrafana(Game.time)") !== -1,
    'grafana shouldRun does not gate on the shared schedule');

// cpu-scale A/B report: before was unbounded on phases 6/7; after is
// bounded per tick and per 20-tick cycle.
const report = ledger.cpuReport();
assert(report.cpuPerTick <= 2, 'cpuPerTick over budget: ' + report.cpuPerTick);
assert(report.cpuPerCycle <= 10, 'cpuPerCycle over budget: ' + report.cpuPerCycle);
assert(report.roomsPerTick <= 2, 'roomsPerTick over budget');
assert.strictEqual(report.before.roomsPerTick, allNames.length, 'before = every tracked room');
let worstCycle = 0;
for (const c in cycleCpu) worstCycle = Math.max(worstCycle, cycleCpu[c]);
console.log('cpu-scale A/B per tick: before=' + report.before.roomsPerTick + ' rooms (' + report.before.cpuPerTick +
    ' CPU est), after<=' + report.cpuPerTick + ' CPU est (' + report.roomsPerTick + ' rooms, measured<=' + maxTickCpu.toFixed(2) + ')');
console.log('cpu-scale A/B per cycle: before=' + report.before.cpuPerCycle + ' CPU est, after<=' + report.cpuPerCycle +
    ' CPU est (measured<=' + worstCycle.toFixed(2) + ') per 20 ticks');
console.log('energy-ledger-incremental: PASS samples=' + totalSamples + ' hv=' + graphite.inc.hv + ' res=' + graphite.res);
