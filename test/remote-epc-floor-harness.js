'use strict';

/*
 * epcf1 harness: absolute energy-per-CPU floor for non-neighbor remotes.
 * A full 1500-tick window under ENERGY_PER_CPU_FLOOR (1.5) parks the remote.
 * It comes back only at ENERGY_PER_CPU_RESTORE (2.0). Exit neighbors are judged
 * on the same floor; the one exemption is the bootstrap guard (a neighbor of a
 * home with no own storage), which is kept unless a full measured net is
 * strictly negative (the #198 rule). The pre-harvest gate in remoteMining needs game globals, so
 * it is not run here. No Screeps VM. Run: node test/remote-epc-floor-harness.js
 */

const path = require('path');
const rb = require(path.join(__dirname, '..', 'default', 'modules', 'remoteBudget.js'));
const rc = require(path.join(__dirname, '..', 'default', 'modules', 'remoteCpu.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const NOW = 10000;
const MIN = rb.MIN_SAMPLE;

// Constants: one floor, owned by remoteCpu and re-used by remoteBudget.
assert(rc.ENERGY_PER_CPU_FLOOR === 1.5, 'the energy-per-CPU floor is 1.5');
assert(rc.ENERGY_PER_CPU_RESTORE === 2.0, 'the energy-per-CPU restore line is 2.0');
assert(rb.ENERGY_PER_CPU_FLOOR === rc.ENERGY_PER_CPU_FLOOR,
    'remoteBudget reads the same floor as remoteCpu');
assert(rb.ENERGY_PER_CPU_RESTORE === rc.ENERGY_PER_CPU_RESTORE,
    'remoteBudget reads the same restore line as remoteCpu');

// (a) measured epc 0.88 with net +2 vetoes a non-neighbor remote.
const a = rb.applyNetDecision(null, {net: 2, measured: true, epc: 0.88, sticky: false, keeper: false}, NOW);
assert(a.veto === true, '(a) a non-neighbor remote at epc 0.88 with net +2 is vetoed');
assert(a.hold && a.hold.floor === 1, '(a) the veto is marked as a floor hold');
assert(a.hold && a.hold.probe === NOW + MIN, '(a) the floor hold waits a full MIN_SAMPLE before a probe');

const aKeeper = rb.applyNetDecision(null, {net: 2, measured: true, epc: 0.88, sticky: false, keeper: true}, NOW);
assert(aKeeper.veto === true, '(a) a source-keeper remote at epc 0.88 is vetoed by the floor');

// (b) measured epc 0.88 with net +2 does not veto a bootstrap exit-neighbor non-keeper
// (its home has no storage yet).
const b = rb.applyNetDecision(null,
    {net: 2, measured: true, epc: 0.88, sticky: true, keeper: false, bootstrap: true}, NOW);
assert(b.veto === false, '(b) a bootstrap exit-neighbor non-keeper at epc 0.88 with net +2 is kept');
assert(b.hold === null, '(b) the exempt neighbor carries no hold');

// (c) epc 1.72 is kept, epc 1.49 is vetoed (both with net +2).
const c1 = rb.applyNetDecision(null, {net: 2, measured: true, epc: 1.72, sticky: false, keeper: false}, NOW);
assert(c1.veto === false, '(c) a non-neighbor at epc 1.72 is not vetoed');
const c2 = rb.applyNetDecision(null, {net: 2, measured: true, epc: 1.49, sticky: false, keeper: false}, NOW);
assert(c2.veto === true, '(c) a non-neighbor at epc 1.49 is vetoed');

// (d) a parked non-neighbor stays parked at epc 1.6 and unparks at epc 2.0.
const parkedHold = {probe: 1000, reset: 1};
const d1 = rb.applyNetDecision(parkedHold, {net: 5, measured: true, epc: 1.6, sticky: false, keeper: false}, 1200);
assert(d1.veto === true, '(d) a parked non-neighbor at epc 1.6 stays parked (below restore 2.0)');
assert(d1.hold && d1.hold.floor === 1, '(d) the parked hold keeps its floor flag');
const d2 = rb.applyNetDecision(parkedHold, {net: 5, measured: true, epc: 2.0, sticky: false, keeper: false}, 1200);
assert(d2.veto === false && d2.hold === null, '(d) a parked non-neighbor at epc 2.0 unparks');

// (e) a short or unmeasured sample does not veto on the energy-per-CPU floor,
// and an already-held room with a short sample is not evicted by the estimate.
const e1 = rb.applyNetDecision(null, {net: 0, measured: false, epc: 0.5, sticky: false, keeper: false}, NOW);
assert(e1.veto === false, '(e) an unmeasured fresh non-neighbor is not vetoed by epc alone');
const e2 = rb.applyNetDecision({probe: 1000, reset: 1},
    {net: 0, measured: false, epc: 0.5, sticky: false, keeper: false}, 1200);
assert(e2.veto === false, '(e) an already-held room with a short sample is not evicted by epc alone');

// (f) pickRemoteToDrop selects a non-neighbor below the floor with no CPU pressure,
// and never a net-positive exit neighbor for low epc alone.
const rowsF = [
    {room: 'E1N1', cpu: 1, energyPerCpu: 0.9, ticks: 2000, energyTicks: 2000, exitNeighbor: false, badSince: 0, badSeen: 0},
    {room: 'E2N1', cpu: 1, energyPerCpu: 0.4, ticks: 2000, energyTicks: 2000, exitNeighbor: true, badSince: 0, badSeen: 0},
];
const pf = rc.pickRemoteToDrop(rowsF, {pressure: false, now: 5000, lastDrop: 0});
assert(pf.room === 'E1N1', '(f) the floor drops a below-floor non-neighbor without CPU pressure');
const pn = rc.pickRemoteToDrop([rowsF[1]], {pressure: false, now: 5000, lastDrop: 0});
assert(pn.room === null, '(f) a low-epc exit neighbor is not dropped by the floor alone');
const pAbove = rc.pickRemoteToDrop([
    {room: 'E3N1', cpu: 1, energyPerCpu: 1.6, ticks: 2000, energyTicks: 2000, exitNeighbor: false, badSince: 0, badSeen: 0},
], {pressure: false, now: 5000, lastDrop: 0});
assert(pAbove.room === null, '(f) a non-neighbor at epc 1.6 is not dropped without pressure');
const pCool = rc.pickRemoteToDrop(rowsF, {pressure: false, now: 5000, lastDrop: 4900});
assert(pCool.room === null, '(f) the drop cooldown still applies to the floor');

// (g) a sticky exit neighbor with a clearly negative net stays a veto.
const g1 = rb.applyNetDecision(null, {net: -5, measured: true, epc: 3, sticky: true, keeper: false}, NOW);
assert(g1.veto === true, '(g) a sticky exit neighbor at net -5 is vetoed');
const g2 = rb.applyNetDecision(null, {net: -5, measured: true, epc: 0.88, sticky: true, keeper: false}, NOW);
assert(g2.veto === true, '(g) a sticky exit neighbor at net -5 stays vetoed at low epc');

// (h) exit neighbors are judged on the same floor (home has storage).
const nbr = {sticky: true, keeper: false, bootstrap: false};
const h1 = rb.applyNetDecision(null, Object.assign({net: 0.4, measured: true, epc: 0.2}, nbr), NOW);
assert(h1.veto === true, '(h) a neighbor with a full window at epc 0.2 is vetoed by the floor');
assert(h1.hold && h1.hold.floor === 1 && h1.hold.probe === NOW + MIN && h1.hold.reset === 0,
    '(h) the neighbor gets the same floor hold a non-neighbor gets');
const h2 = rb.applyNetDecision(null, Object.assign({net: 3, measured: true, epc: 2.5}, nbr), NOW);
assert(h2.veto === false && h2.hold === null, '(h) a neighbor at epc 2.5 is kept');
const h3 = rb.applyNetDecision(null, Object.assign({net: 0, measured: false, epc: null}, nbr), NOW);
assert(h3.veto === false && h3.hold === null, '(h) an unmeasured neighbor is kept');
const h4 = rb.applyNetDecision(null, Object.assign({net: 0.4, measured: true, epc: 0.2}, nbr, {bootstrap: true}), NOW);
assert(h4.veto === false && h4.hold === null,
    '(h) a neighbor of a home without storage at epc 0.2 is kept (bootstrap guard)');
const h5 = rb.applyNetDecision(null, Object.assign({net: 0.4, measured: true, epc: 1.72}, nbr), NOW);
assert(h5.veto === false, '(h) a neighbor at epc 1.72 is above the floor and kept');

// (i) a parked neighbor returns only at epc >= 2.0 after the probe.
const nParked = {probe: 1000, reset: 1, floor: 1};
const i1 = rb.applyNetDecision(nParked, Object.assign({net: 5, measured: true, epc: 1.6}, nbr), 1200);
assert(i1.veto === true && i1.hold && i1.hold.floor === 1,
    '(i) a parked neighbor at epc 1.6 stays parked and keeps the floor flag');
const i2 = rb.applyNetDecision(nParked, Object.assign({net: 5, measured: true, epc: 2.0}, nbr), 1200);
assert(i2.veto === false && i2.hold === null, '(i) a parked neighbor at epc 2.0 unparks');
const i3 = rb.applyNetDecision({probe: 5000, reset: 0, floor: 1},
    Object.assign({net: 0, measured: false, epc: null}, nbr), 1200);
assert(i3.veto === true && i3.hold && i3.hold.floor === 1 && i3.hold.probe === 5000,
    '(i) a parked neighbor before its probe stays parked and keeps the floor flag');

// (j) the budget pass and dropUnchosen, with remoteCpu / remoteMining stubbed by name.
(function budgetPass() {
    const Module = require('module');
    const origLoad = Module._load;
    const prev = {Game: global.Game, Memory: global.Memory, MY: global.MY_ROOMS, TG: global.ROOM_REMOTE_TARGETS};
    const dropped = [];
    let stat = null;
    const fakeCpu = {windowStats() { return stat; }, resetWindow() {}};
    const fakeMining = {
        isExitNeighbor() { return true; },
        isKeeperYieldRoom() { return false; },
        dropRemoteFromColony(colony, room) { dropped.push(colony + ':' + room); },
    };
    Module._load = function (request) {
        if (request === 'remoteCpu') return fakeCpu;
        if (request === 'remoteMining') return fakeMining;
        return origLoad.apply(this, arguments);
    };
    function world(home, staffed) {
        global.MY_ROOMS = ['E1S1'];
        global.ROOM_REMOTE_TARGETS = {E1S1: [{room: 'E2S1'}]};
        global.Memory = {};
        global.Game = {
            time: 20000,
            cpu: {bucket: 10000, limit: 20},
            rooms: {E1S1: home},
            creeps: staffed ? {h1: {memory: {role: 'remoteHarvester', destination: 'E2S1'}}} : {},
        };
    }
    try {
        stat = {ticks: 1500, energyTicks: 1500, cpu: 2.16, energyPerCpu: 0.19, net: 0.4};

        world({storage: {my: true}}, true);
        let rows = rb.collectRows(null);
        assert(rows.length === 1 && rows[0].veto === true && rows[0].sticky === true,
            '(j) a measured neighbor of a storage home at epc 0.19 is vetoed');
        const park = global.Memory._netPark && global.Memory._netPark.E2S1;
        assert(park && park.floor === 1, '(j) the veto is written as a floor hold');
        global.Memory._remoteBudget = {rooms: [], closed: 0, tick: 20000};
        rb.dropUnchosen('E1S1');
        assert(dropped.length === 1 && dropped[0] === 'E1S1:E2S1',
            '(j) dropUnchosen drops the floor-parked neighbor through dropRemoteFromColony');

        dropped.length = 0;
        world({}, true);
        rows = rb.collectRows(null);
        assert(rows[0].veto === false && !global.Memory._netPark,
            '(j) a neighbor of a home with no storage is kept (bootstrap guard)');

        world({storage: {my: false}}, true);
        rows = rb.collectRows(null);
        assert(rows[0].veto === false, '(j) a home whose storage is not ours counts as bootstrap');

        world({storage: {my: true}}, false);
        rows = rb.collectRows(null);
        assert(rows[0].veto === false && !global.Memory._netPark,
            '(j) a neighbor with no harvester staffed is not judged');

        world({storage: {my: true}}, true);
        global.Memory._netPark = {E2S1: {probe: 30000, reset: 0, floor: 0}};
        global.Memory._remoteBudget = {rooms: [], closed: 1, tick: 20000};
        rb.dropUnchosen('E1S1');
        assert(dropped.length === 0, '(j) a non-floor neighbor still keeps its paper in dropUnchosen');
        global.Memory._netPark = null;
        rb.dropUnchosen('E1S1');
        assert(dropped.length === 0, '(j) an unparked neighbor is not dropped by dropUnchosen');
    } finally {
        Module._load = origLoad;
        if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
        if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
        if (prev.MY === undefined) delete global.MY_ROOMS; else global.MY_ROOMS = prev.MY;
        if (prev.TG === undefined) delete global.ROOM_REMOTE_TARGETS; else global.ROOM_REMOTE_TARGETS = prev.TG;
    }
})();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('epcf1 remote epc floor harness ok');
