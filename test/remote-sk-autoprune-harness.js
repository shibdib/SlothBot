'use strict';

/*
 * skap1 harness: source-keeper remotes that are dead, held, or money-losing
 * drop automatically in the budget pass.
 *   - a keeper remote with no staffed harvester and a full window that is
 *     empty (under DEAD_DELIVERED e/t) with net < 0 is judged like a measured
 *     window, parked with floor:1, and dropped by dropUnchosen;
 *   - a keeper remote CPU-drop-blocked with no staffed harvester for
 *     IDLE_BLOCKED_PASSES consecutive passes is parked with floor:1 and dropped;
 *   - a staffed keeper remote under the energy-per-CPU floor is parked and dropped;
 *   - nothing is judged on a window that follows a probe/reset;
 *   - non-keeper, neighbor and bootstrap-guard behaviour is unchanged.
 * No Screeps VM. Run: node test/remote-sk-autoprune-harness.js
 */

const path = require('path');
const Module = require('module');

const MOD = path.join(__dirname, '..', 'default', 'modules');
// Loaded by path before the name hook: remoteCpu is not resolvable by name
// here, so remoteBudget falls back to its own copy of the floor constants.
const rb = require(path.join(MOD, 'remoteBudget.js'));
const rc = require(path.join(MOD, 'remoteCpu.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const MIN = rb.MIN_SAMPLE;
const INTERVAL = rb.INTERVAL;

// Room holds in Memory._netPark. The active-sample snapshot (_act) shares that
// object and is not a hold.
function holdsOf() {
    const bag = global.Memory && global.Memory._netPark;
    if (!bag) return [];
    return Object.keys(bag).filter(function (k) { return k !== '_act'; });
}

let stat = null;
const resets = [];
const dropped = [];
let keeperRooms = {};
let neighborRooms = {};

const fakeCpu = {
    ENERGY_PER_CPU_FLOOR: rc.ENERGY_PER_CPU_FLOOR,
    ENERGY_PER_CPU_RESTORE: rc.ENERGY_PER_CPU_RESTORE,
    windowStats() { return stat; },
    resetWindow(name) { resets.push(name); },
};
const fakeMining = {
    isExitNeighbor(colony, room) { return !!neighborRooms[room]; },
    isKeeperYieldRoom(room) { return !!keeperRooms[room]; },
    dropRemoteFromColony(colony, room) {
        dropped.push(colony + ':' + room);
        const list = global.ROOM_REMOTE_TARGETS[colony] || [];
        global.ROOM_REMOTE_TARGETS[colony] = list.filter(function (s) { return s.room !== room; });
    },
};
let miningImpl = fakeMining;

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'remoteCpu') return fakeCpu;
    if (request === 'remoteMining') return miningImpl;
    if (request === 'remoteBudget') return rb;
    if (request === 'pathRoute') return {getRoute() { return null; }, nativeFindRoute() { return []; }};
    if (request === 'spawnFlow') return {ENERGY_ACCRUAL_FLOOR: 4, usableEnergyState() { return 2; }};
    if (request === 'skThreat') return origLoad.apply(this, [path.join(MOD, 'skThreat.js')]);
    return origLoad.apply(this, arguments);
};

function world(o) {
    const opts = o || {};
    global.MY_ROOMS = ['E1S1'];
    global.ROOM_REMOTE_TARGETS = {E1S1: [{room: 'E2S1', source: 'src1', score: 40}]};
    global.Memory = {};
    global.Game = {
        time: opts.time || 20000,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {E1S1: opts.noStorage ? {} : {storage: {my: true}}},
        creeps: opts.staffed
            ? {h1: {memory: {role: 'remoteHarvester', destination: 'E2S1'}}}
            : {},
    };
    dropped.length = 0;
    resets.length = 0;
    stat = null;
}

function pass(time) {
    global.Game.time = time;
    return rb.refresh();
}

const prev = {Game: global.Game, Memory: global.Memory, MY: global.MY_ROOMS, TG: global.ROOM_REMOTE_TARGETS,
    INTEL: global.INTEL, CQ: global.CREEP_QUEUES};

try {
    // Constants are untouched.
    assert(rb.ENERGY_PER_CPU_FLOOR === 1.5 && rb.ENERGY_PER_CPU_RESTORE === 2.0, 'floor 1.5 / restore 2.0 unchanged');
    assert(MIN === 1500, 'MIN_SAMPLE unchanged');
    assert(rb.DEAD_DELIVERED === 0.5 && rb.IDLE_BLOCKED_PASSES === 3, 'dead-window thresholds are exported');
    assert(rb.deadWindow({delivered: 0, net: -1}, true, false, true) === true, 'deadWindow: empty negative unstaffed keeper');
    assert(rb.deadWindow({delivered: 0, net: -1}, true, true, true) === false, 'deadWindow: staffed is not dead');
    assert(rb.deadWindow({delivered: 0, net: -1}, true, false, false) === false, 'deadWindow: non-keeper is not dead');
    assert(rb.deadWindow({delivered: 0, net: -1}, false, false, true) === false, 'deadWindow: short window is not dead');
    assert(rb.deadWindow({delivered: 3, net: -1}, true, false, true) === false, 'deadWindow: delivering room is not dead');
    assert(rb.deadWindow({delivered: 0, net: 0}, true, false, true) === false, 'deadWindow: flat net is not dead');

    // (a) dead keeper remote: full window, unstaffed, ~0 delivered, net < 0.
    keeperRooms = {E2S1: true};
    neighborRooms = {};
    miningImpl = fakeMining;
    world({time: 20000, staffed: false});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 0.6, energyPerCpu: -8, net: -4.8, delivered: 0};
    let saved = rb.refresh();
    let park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(a) a dead keeper remote gets a floor hold');
    assert(saved.rooms.indexOf('E2S1') === -1, '(a) the dead keeper remote is not in the budget set');
    rb.dropUnchosen('E1S1');
    assert(dropped.indexOf('E1S1:E2S1') !== -1, '(a) dropUnchosen drops the dead keeper remote');
    assert(global.ROOM_REMOTE_TARGETS.E1S1.length === 0, '(a) the dead keeper remote leaves ROOM_REMOTE_TARGETS');
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1 && park.probe === 20000 + MIN, '(a) the drop holds for one MIN_SAMPLE before a probe');

    // (a2) a dead keeper window with ~0 CPU (no epc) is still parked with floor.
    world({time: 20000, staffed: false});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 0, energyPerCpu: 0, net: -1, delivered: 0};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(a2) a dead keeper window with no epc still gets floor:1');

    // (a3) unstaffed but delivering is not dead. A flat-net full window is
    // not dead either, but blended epc 0 is under the floor, so it parks.
    world({time: 20000, staffed: false});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 0.6, energyPerCpu: 5, net: 3, delivered: 3};
    rb.refresh();
    assert(!global.Memory._netPark, '(a3) an unstaffed keeper that still delivers is not parked');
    world({time: 20000, staffed: false});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 0.6, energyPerCpu: 0, net: 0, delivered: 0};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(a3) an unstaffed keeper with blended epc 0 is floor-parked');

    // (b) staffed keeper remote, epc 0.8: floor hold and drop.
    world({time: 20000, staffed: true});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 2, energyPerCpu: 0.8, net: 1.6, delivered: 6};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(b) a staffed keeper remote at epc 0.8 gets a floor hold');
    rb.dropUnchosen('E1S1');
    assert(dropped.indexOf('E1S1:E2S1') !== -1, '(b) the money-losing keeper remote is dropped');

    // (c) staffed keeper remote, epc 2.5, net > 0: kept.
    world({time: 20000, staffed: true});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 2, energyPerCpu: 2.5, net: 5, delivered: 9};
    saved = rb.refresh();
    assert(holdsOf().length === 0, '(c) a healthy keeper remote is not parked');
    assert(saved.rooms.indexOf('E2S1') !== -1, '(c) a healthy keeper remote keeps its budget slot');
    rb.dropUnchosen('E1S1');
    assert(dropped.length === 0 && global.ROOM_REMOTE_TARGETS.E1S1.length === 1, '(c) a healthy keeper remote is not dropped');

    // (d) CPU-drop-blocked keeper remote, no staffed harvester.
    world({time: 20000, staffed: false});
    global.Memory._cpuDrop = {E2S1: 999999};
    stat = null;
    pass(20000);
    assert(global.Memory._netIdle && global.Memory._netIdle.E2S1 && global.Memory._netIdle.E2S1.n === 1,
        '(d) pass 1 counts one blocked pass');
    assert(!global.Memory._netPark, '(d) pass 1 writes no hold');
    pass(21000);
    assert(global.Memory._netIdle.E2S1.n === 2, '(d) pass 2 counts two blocked passes');
    assert(!global.Memory._netPark, '(d) pass 2 writes no hold');
    rb.dropUnchosen('E1S1');
    assert(dropped.length === 0 && global.ROOM_REMOTE_TARGETS.E1S1.length === 1,
        '(d) a keeper remote blocked for 1-2 passes is kept');
    pass(22000);
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(d) the third blocked pass parks the keeper remote with floor:1');
    assert(park && park.probe === 22000 + MIN, '(d) the third-pass hold waits a full MIN_SAMPLE for a probe');
    assert(!global.Memory._netIdle, '(d) the idle counter clears once the room is parked');
    rb.dropUnchosen('E1S1');
    assert(dropped.indexOf('E1S1:E2S1') !== -1 && global.ROOM_REMOTE_TARGETS.E1S1.length === 0,
        '(d) the long-blocked keeper remote is dropped');

    // (d2) a staffed keeper under a CPU drop is never counted.
    world({time: 20000, staffed: true});
    global.Memory._cpuDrop = {E2S1: 999999};
    pass(20000);
    pass(21000);
    pass(22000);
    pass(23000);
    assert(!global.Memory._netIdle && !global.Memory._netPark, '(d2) a staffed keeper under a CPU drop is not counted or parked');

    // (d3) a gap between blocked passes breaks the run.
    world({time: 25000, staffed: false});
    global.Memory._cpuDrop = {E2S1: 999999};
    global.Memory._netIdle = {E2S1: {n: 2, tick: 20000}};
    pass(25000);
    assert(global.Memory._netIdle && global.Memory._netIdle.E2S1.n === 1 && !global.Memory._netPark,
        '(d3) a stale blocked run restarts at one pass');

    // (d4) direct applyNetDecision: counter, floor, and the non-keeper case.
    const blockedRow = {blocked: true, keeper: true, unstaffed: true, net: 0, measured: false};
    const r1 = rb.applyNetDecision(null, Object.assign({heldPasses: 0}, blockedRow), 1200);
    assert(r1.veto === false && r1.hold === null && r1.passes === 1 && r1.resetWindow === true, '(d4) first blocked pass');
    const r2 = rb.applyNetDecision(null, Object.assign({heldPasses: 1}, blockedRow), 1200);
    assert(r2.veto === false && r2.passes === 2, '(d4) second blocked pass');
    const r3 = rb.applyNetDecision(null, Object.assign({heldPasses: 2}, blockedRow), 1200);
    assert(r3.veto === true && r3.hold && r3.hold.floor === 1 && r3.hold.probe === 1200 + MIN && r3.passes === 0,
        '(d4) third blocked pass parks with floor:1');
    const r3h = rb.applyNetDecision({probe: 500, reset: 1}, Object.assign({heldPasses: 2}, blockedRow), 1200);
    assert(r3h.veto === true && r3h.hold && r3h.hold.floor === 1, '(d4) an existing hold also gets the floor flag on the third pass');
    const rStaffed = rb.applyNetDecision(null, Object.assign({}, blockedRow, {heldPasses: 2, unstaffed: false}), 1200);
    assert(rStaffed.veto === false && rStaffed.passes === 0, '(d4) a staffed keeper is never counted');

    // (e) just after a probe: the stale window is not evidence.
    const e1 = rb.applyNetDecision({probe: 1000, reset: 0},
        {net: -5, measured: true, dead: true, epc: 0.2, keeper: true, unstaffed: true, sticky: false}, 1200);
    assert(e1.veto === false && e1.resetWindow === true, '(e) a due probe resets the window and does not judge it');
    assert(e1.hold && e1.hold.reset === 1 && !e1.hold.floor, '(e) the probe is armed without a floor flag');
    world({time: 20000, staffed: false});
    global.Memory._netPark = {E2S1: {probe: 19000, reset: 0, floor: 0}};
    stat = {ticks: 1500, energyTicks: 1500, cpu: 0.6, energyPerCpu: -8, net: -4.8, delivered: 0};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 0 && park.reset === 1, '(e) a keeper at its probe is not floor-parked from the stale window');
    assert(resets.indexOf('E2S1') !== -1, '(e) the probe clears the remoteCpu window');
    world({time: 20000, staffed: false});
    stat = {ticks: 100, energyTicks: 100, cpu: 0.6, energyPerCpu: -8, net: -4.8, delivered: 0};
    rb.refresh();
    // A 100-tick window weights 100/1500, so blend stays on the pre-harvest
    // estimate. This 1-hop keeper is above the floor (~3.6 epc); parking
    // here would re-evict a probe that has not produced a sample.
    assert(!global.Memory._netPark, '(e) a short window after a reset is not judged');

    // (g) probe return only at epc >= ENERGY_PER_CPU_RESTORE.
    const parked = {probe: 1000, reset: 1, floor: 1};
    const keeperRow = {net: 5, measured: true, keeper: true, sticky: false};
    const g1 = rb.applyNetDecision(parked, Object.assign({epc: 1.6}, keeperRow), 1200);
    assert(g1.veto === true && g1.hold && g1.hold.floor === 1, '(g) a parked keeper at epc 1.6 stays parked');
    const g2 = rb.applyNetDecision(parked, Object.assign({epc: 2.0}, keeperRow), 1200);
    assert(g2.veto === false && g2.hold === null, '(g) a parked keeper at epc 2.0 returns');
    assert(rb.floorBelow(true, {measured: true, epc: 1.99, keeper: true}) === true, '(g) restore line is 2.0');
    assert(rb.floorBelow(true, {measured: true, epc: 2.0, keeper: true}) === false, '(g) epc 2.0 clears the restore line');
    assert(rb.floorBelow(false, {measured: true, epc: 1.49, keeper: true}) === true, '(g) a keeper under 1.5 is below the floor');

    // (h) non-keeper dead windows are not judged; neighbors use the same floor.
    const h1 = rb.applyNetDecision(null,
        {blocked: true, keeper: false, unstaffed: true, heldPasses: 5, net: 0, measured: false}, 1200);
    assert(h1.veto === false && h1.hold === null && !h1.passes, '(h) a non-keeper is never counted blocked');
    keeperRooms = {};
    neighborRooms = {};
    world({time: 20000, staffed: false});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 0.6, energyPerCpu: -8, net: -4.8, delivered: 0};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(h) an unstaffed non-keeper with blended epc under the floor is parked');
    neighborRooms = {E2S1: true};
    world({time: 20000, staffed: true, noStorage: true});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 2.16, energyPerCpu: 0.19, net: 0.4, delivered: 3};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(h) a neighbor of a home without storage is still floor-parked at epc 0.19');
    world({time: 20000, staffed: true});
    stat = {ticks: 1500, energyTicks: 1500, cpu: 2.16, energyPerCpu: 0.19, net: 0.4, delivered: 3};
    rb.refresh();
    park = global.Memory._netPark && global.Memory._netPark.E2S1;
    assert(park && park.floor === 1, '(h) a neighbor of a home with storage at epc 0.19 is still floor-parked');

    // (i) A parked keeper's residual window is not evidence. The corrected
    // pre-harvest estimate decides, and keeper and normal remotes share the line.
    const parkedHold = {probe: 1000, reset: 0, floor: 1};
    const okEst = rb.correctedEstimate({net: 6, cpu: 2, epc: 3}, null, 1200);
    const badEst = rb.correctedEstimate({net: 3.2, cpu: 2, epc: 1.6}, null, 1200);
    assert(okEst.epc === 3 && okEst.ratioNet === 1, '(i) a snapshot-less correction is the raw estimate');
    [true, false].forEach(function (isKeeper) {
        const tag = isKeeper ? 'keeper' : 'normal';
        const residualRow = {parked: true, measured: true, net: -4.2, epc: -48.5, keeper: isKeeper,
            unstaffed: true, dead: true};
        const back = rb.applyNetDecision(parkedHold, Object.assign({corrected: okEst}, residualRow), 1200);
        assert(back.veto === false && back.hold && back.hold.reset === 1 && back.resetWindow === true,
            '(i) a parked ' + tag + ' remote with estEpc 3.0 is re-admitted despite its residual');
        const out = rb.applyNetDecision(parkedHold, Object.assign({corrected: badEst}, residualRow), 1200);
        assert(out.veto === true && out.hold && out.hold.floor === 1 && out.hold.probe === 1200 + MIN
            && out.resetWindow === false,
            '(i) a parked ' + tag + ' remote with estEpc 1.6 stays out');
    });

    // (f) After the drop the room is gone from the guard list and stays out until its probe.
    keeperRooms = {};
    neighborRooms = {};
    const realMining = require(path.join(MOD, 'spawning', 'remoteMining.js'));
    miningImpl = realMining;
    const colonyRoom = {name: 'E23N24', level: 7, memory: {}, sources: [], controller: {level: 7, my: true}};
    global.INTEL = {E24N24: {name: 'E24N24', sk: true, sources: 3}};
    global.MY_ROOMS = ['E23N24'];
    global.CREEP_QUEUES = {};
    global.ROOM_REMOTE_TARGETS = {E23N24: [{room: 'E24N24', source: 's1', score: 32}]};
    global.Memory = {
        _netPark: {E24N24: {probe: 21500, reset: 0, floor: 1}},
        _remoteBudget: {rooms: [], closed: 0, tick: 20000},
    };
    global.Game = {
        time: 20000,
        cpu: {bucket: 10000, limit: 20, getUsed() { return 0; }},
        rooms: {E23N24: colonyRoom},
        creeps: {},
        map: {
            describeExits(name) { return name === 'E23N24' ? {1: 'E24N24'} : null; },
            getRoomLinearDistance() { return 1; },
        },
    };
    assert(realMining.getColonySkGuardRooms('E23N24').indexOf('E24N24') !== -1,
        '(f) before the drop the keeper room is a guard room');
    rb.dropUnchosen('E23N24');
    assert(global.ROOM_REMOTE_TARGETS.E23N24.length === 0, '(f) dropUnchosen removes the floor-parked keeper room');
    assert(realMining.getColonySkGuardRooms('E23N24').length === 0,
        '(f) the dropped keeper room is no longer a guard room, so no SKAttacker is queued for it');
    assert(global.Memory._netPark.E24N24.probe === 20000 + MIN && global.Memory._netPark.E24N24.floor === 1,
        '(f) the hold waits a full MIN_SAMPLE');
    global.Game.time = 21499;
    assert(realMining.canIngestRemoteSource(colonyRoom, {room: 'E24N24', source: 's1', score: 32}) === false,
        '(f) the dropped keeper room is not re-ingested before its probe');
    global.Game.time = 21500;
    assert(realMining.canIngestRemoteSource(colonyRoom, {room: 'E24N24', source: 's1', score: 32}) === true,
        '(g) the keeper room may be ingested again once its probe window opens');
} finally {
    Module._load = origLoad;
    if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
    if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
    if (prev.MY === undefined) delete global.MY_ROOMS; else global.MY_ROOMS = prev.MY;
    if (prev.TG === undefined) delete global.ROOM_REMOTE_TARGETS; else global.ROOM_REMOTE_TARGETS = prev.TG;
    if (prev.INTEL === undefined) delete global.INTEL; else global.INTEL = prev.INTEL;
    if (prev.CQ === undefined) delete global.CREEP_QUEUES; else global.CREEP_QUEUES = prev.CQ;
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('skap1 remote sk autoprune harness ok');
