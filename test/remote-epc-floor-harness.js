'use strict';

/*
 * epcf1 harness: absolute energy-per-CPU floor for remotes.
 * A blended energy-per-CPU under ENERGY_PER_CPU_FLOOR (1.5) parks the remote.
 * It comes back only at ENERGY_PER_CPU_RESTORE (2.0). Exit neighbors and
 * keeper rooms use the same floor; there is no bootstrap exemption.
 * The pre-harvest estimator math lives in test/remote-estimate-harness.js.
 * No Screeps VM. Run: node test/remote-epc-floor-harness.js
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
// Staffing (no first harvest) is not this path. A keeper ramp is judged
// only after firstHarvestTick; see test/sk-lifecycle-harness.js. Direct
// applyNetDecision without staffing still uses the same floor as every remote.
const aStaff = rb.applyNetDecision(null,
    {net: 2, measured: true, epc: 0.88, keeper: true, staffing: true, staffingSince: NOW, staffTimeout: 600}, NOW);
assert(aStaff.veto === false, '(a) a staffing keeper is not floor-judged on the guard-only ramp');

// (b) measured epc 0.88 with net +2 vetoes a bootstrap exit-neighbor non-keeper.
const b = rb.applyNetDecision(null,
    {net: 2, measured: true, epc: 0.88, sticky: true, keeper: false, bootstrap: true}, NOW);
assert(b.veto === true, '(b) a bootstrap exit-neighbor non-keeper at epc 0.88 is floor-parked');
assert(b.hold && b.hold.floor === 1, '(b) the neighbor carries a floor hold');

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

// (e) a fresh estimate under the floor is vetoed before harvest. A probe that
// has not produced a sample is not re-judged on the stale estimate.
const e1 = rb.applyNetDecision(null, {net: 0, measured: false, epc: 0.5, sticky: false, keeper: false}, NOW);
assert(e1.veto === true, '(e) a fresh remote with estimated epc 0.5 is vetoed before harvest');
const e2 = rb.applyNetDecision({probe: 1000, reset: 1},
    {net: 0, measured: false, epc: 0.5, sticky: false, keeper: false}, 1200);
assert(e2.veto === false, '(e) a probe with a short sample is not evicted by the estimate');

// (f) pickRemoteToDrop selects the lowest below-floor remote with no CPU pressure,
// exit neighbors included.
const rowsF = [
    {room: 'E1N1', cpu: 1, energyPerCpu: 0.9, ticks: 2000, energyTicks: 2000, exitNeighbor: false, badSince: 0, badSeen: 0},
    {room: 'E2N1', cpu: 1, energyPerCpu: 0.4, ticks: 2000, energyTicks: 2000, exitNeighbor: true, badSince: 0, badSeen: 0},
];
const pf = rc.pickRemoteToDrop(rowsF, {pressure: false, now: 5000, lastDrop: 0});
assert(pf.room === 'E2N1', '(f) the floor drops the worst below-floor remote, neighbor included');
const pn = rc.pickRemoteToDrop([rowsF[1]], {pressure: false, now: 5000, lastDrop: 0});
assert(pn.room === 'E2N1', '(f) a low-epc exit neighbor is dropped by the floor');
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
assert(h4.veto === true && h4.hold && h4.hold.floor === 1,
    '(h) a neighbor of a home without storage at epc 0.2 is floor-parked');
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
        assert(rows.length === 1 && rows[0].veto === true,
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
        assert(rows.length === 1 && rows[0].veto === true,
            '(j) a neighbor of a home with no storage is still floor-parked at epc 0.19');

        world({storage: {my: false}}, true);
        rows = rb.collectRows(null);
        assert(rows[0].veto === true, '(j) a home whose storage is not ours is not exempt');

        world({storage: {my: true}}, false);
        rows = rb.collectRows(null);
        assert(rows[0].veto === true, '(j) an unstaffed neighbor with a full low-epc window is still judged');

        world({storage: {my: true}}, true);
        global.Memory._netPark = {E2S1: {probe: 30000, reset: 0, floor: 0}};
        global.Memory._remoteBudget = {rooms: [], closed: 1, tick: 20000};
        rb.dropUnchosen('E1S1');
        assert(dropped.length === 0, '(j) a non-floor parked neighbor still keeps its paper in dropUnchosen');
        dropped.length = 0;
        global.Memory._netPark = null;
        rb.dropUnchosen('E1S1');
        assert(dropped.length === 1 && dropped[0] === 'E1S1:E2S1',
            '(j) an unparked neighbor not in a closed set is dropped');
    } finally {
        Module._load = origLoad;
        if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
        if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
        if (prev.MY === undefined) delete global.MY_ROOMS; else global.MY_ROOMS = prev.MY;
        if (prev.TG === undefined) delete global.ROOM_REMOTE_TARGETS; else global.ROOM_REMOTE_TARGETS = prev.TG;
    }
})();

// (k) A parked room's residual window is ignored. Re-admission uses the
// pre-harvest estimate corrected by the decayed actual/estimate snapshot.
(function correctedReadmit() {
    const Module = require('module');
    const origLoad = Module._load;
    const prev = {Game: global.Game, Memory: global.Memory, MY: global.MY_ROOMS, TG: global.ROOM_REMOTE_TARGETS};
    const resets = [];
    const seen = [];
    let stat = null;
    const est = {net: 6, cpu: 2, epc: 3};
    const fakeCpu = {windowStats() { return stat; }, resetWindow(name) { resets.push(name); }};
    const fakeMining = {
        isExitNeighbor() { return false; },
        isKeeperYieldRoom() { return false; },
        dropRemoteFromColony() {},
    };
    const fakeEst = {
        forRemote(room, name, opts) {
            const s = opts && opts.stat;
            seen.push(s ? 'stat' : 'none');
            const row = {net: est.net, cpu: est.cpu, epc: est.epc, bNet: est.net, bCpu: est.cpu, bEpc: est.epc};
            if (s) {
                row.bNet = s.net;
                row.bCpu = s.cpu;
                row.bEpc = s.energyPerCpu;
            }
            return row;
        },
        cached() { return null; },
    };
    Module._load = function (request) {
        if (request === 'remoteCpu') return fakeCpu;
        if (request === 'remoteMining') return fakeMining;
        if (request === 'remoteEstimate') return fakeEst;
        return origLoad.apply(this, arguments);
    };
    function pass(time, staffed) {
        global.MY_ROOMS = ['E1S1'];
        global.ROOM_REMOTE_TARGETS = {E1S1: [{room: 'E2S1'}]};
        global.Game = {
            time: time,
            cpu: {bucket: 10000, limit: 20},
            rooms: {E1S1: {storage: {my: true}}},
            creeps: staffed ? {h1: {memory: {role: 'remoteHarvester', destination: 'E2S1'}}} : {},
        };
        resets.length = 0;
        seen.length = 0;
        return rb.refresh();
    }
    function full(cpu, net, epc, delivered) {
        return {ticks: 1500, energyTicks: 1500, cpu: cpu, net: net, energyPerCpu: epc, delivered: delivered};
    }
    function holdOf() {
        return global.Memory._netPark && global.Memory._netPark.E2S1;
    }
    const residual = full(0.1, -4.2, -42, 0);
    try {
        // (a) healthy ACTIVE actuals, then parked with a bad residual: re-admitted.
        global.Memory = {};
        est.net = 6; est.cpu = 2; est.epc = 3;
        stat = full(2, 6, 3, 9);
        pass(20000, true);
        let snap = rb.snapOf('E2S1');
        assert(snap && snap.t === 20000 && snap.an === 6 && snap.ac === 2 && snap.en === 6 && snap.ec === 2,
            '(k)(a) a staffed full window writes the active snapshot under Memory._netPark');
        assert(!holdOf(), '(k)(a) a healthy staffed window is not parked');
        global.Memory._netPark.E2S1 = {probe: 21000, reset: 0, floor: 1};
        stat = residual;
        let saved = pass(22000, false);
        assert(seen[0] === 'none', '(k)(a) the parked residual window is not handed to the estimator');
        assert(holdOf() && holdOf().reset === 1 && !holdOf().floor,
            '(k)(a) a parked healthy remote is re-admitted from the corrected estimate');
        assert(saved.rooms.indexOf('E2S1') !== -1, '(k)(a) the re-admitted room takes a budget slot');
        assert(resets.indexOf('E2S1') !== -1, '(k)(a) the residual window is cleared on re-admit');
        assert(rb.netHeld('E2S1') === false, '(k)(a) netHeld agrees with the re-admit');
        assert(rb.snapOf('E2S1').t === 20000, '(k)(a) a parked residual never rewrites the snapshot');

        // (b) a proven loser stays out until the correction fades.
        global.Memory = {};
        stat = full(2.5, -5, -2, 1);
        pass(20000, true);
        assert(holdOf() && holdOf().floor === 1 && holdOf().probe === 20000 + rb.MIN_SAMPLE,
            '(k)(b) a staffed full window at epc -2 is floor-parked');
        snap = rb.snapOf('E2S1');
        assert(snap && snap.an === -5 && snap.ac === 2.5 && snap.en === 6 && snap.ec === 2,
            '(k)(b) the loser snapshot records actual and estimate net / CPU');
        const fade = function (age) {
            const d = Math.pow(0.5, age / rb.CORRECTION_HALF_LIFE);
            return 3 * (1 + (-5 / 6 - 1) * d) / (1 + (1.25 - 1) * d);
        };
        stat = residual;
        saved = pass(21500, false);
        let c = rb.correctedEstimate(est, snap, 21500);
        assert(Math.abs(c.epc - fade(1500)) < 1e-9 && c.epc < rb.ENERGY_PER_CPU_RESTORE,
            '(k)(b) shortly after the park the corrected epc stays under restore, got ' + c.epc);
        assert(holdOf() && holdOf().floor === 1 && holdOf().reset === 0 && holdOf().probe === 21500 + rb.MIN_SAMPLE,
            '(k)(b) the hold is renewed even though the paper estimate is 3.0 and the budget is open');
        assert(saved.rooms.indexOf('E2S1') === -1, '(k)(b) the loser is not in the budget set');
        assert(rb.netHeld('E2S1') === true, '(k)(b) netHeld agrees with the renewed hold');
        saved = pass(60000, false);
        c = rb.correctedEstimate(est, snap, 60000);
        assert(c.epc < rb.ENERGY_PER_CPU_RESTORE && Math.abs(c.epc - fade(40000)) < 1e-9,
            '(k)(b) two half-lives on, the correction is still too strong, got ' + c.epc);
        assert(holdOf() && holdOf().reset === 0 && holdOf().probe === 60000 + rb.MIN_SAMPLE,
            '(k)(b) still out at two half-lives');
        saved = pass(80000, false);
        c = rb.correctedEstimate(est, snap, 80000);
        assert(c.epc >= rb.ENERGY_PER_CPU_RESTORE && Math.abs(c.epc - fade(60000)) < 1e-9,
            '(k)(b) three half-lives on, the faded correction clears restore, got ' + c.epc);
        assert(holdOf() && holdOf().reset === 1, '(k)(b) after the decay the loser gets a retry');
        assert(saved.rooms.indexOf('E2S1') !== -1, '(k)(b) the retry takes a budget slot');

        // (c) no ACTIVE actuals: the raw pre-harvest estimate decides.
        global.Memory = {_netPark: {E2S1: {probe: 21000, reset: 0, floor: 1}}};
        est.net = 6; est.cpu = 2; est.epc = 3;
        stat = residual;
        pass(22000, false);
        assert(holdOf() && holdOf().reset === 1, '(k)(c) a snapshot-less parked room with estEpc 3.0 re-admits');
        assert(rb.snapOf('E2S1') === null, '(k)(c) a residual is never treated as actuals');
        global.Memory = {_netPark: {E2S1: {probe: 21000, reset: 0, floor: 1}}};
        est.net = 3.2; est.cpu = 2; est.epc = 1.6;
        saved = pass(22000, false);
        assert(holdOf() && holdOf().reset === 0 && holdOf().floor === 1 && holdOf().probe === 22000 + rb.MIN_SAMPLE,
            '(k)(c) a snapshot-less parked room with estEpc 1.6 stays out');
        assert(saved.rooms.indexOf('E2S1') === -1, '(k)(c) the 1.6 room is not in the budget set');
        assert(rb.snapOf('E2S1') === null, '(k)(c) still no actuals after the second pass');
        est.net = 6; est.cpu = 2; est.epc = 3;

        // A staffed full window at epc 0.8 still parks.
        const park08 = rb.applyNetDecision(null, {net: 1.6, measured: true, epc: 0.8}, NOW);
        assert(park08.veto === true && park08.hold && park08.hold.floor === 1,
            '(k) a staffed full window at epc 0.8 still parks');

        // A closed budget blocks a qualifying room that does not fit.
        global.Memory = {};
        const sel = rb.selectRows([
            {room: 'E2S1', cpu: 9, energyPerCpu: 3, measured: false, held: false, veto: false},
            {room: 'E3S1', cpu: 2, energyPerCpu: 2.5, measured: false, held: false, veto: false},
        ], 7, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
        assert(sel.rooms.indexOf('E2S1') === -1 && sel.rooms.indexOf('E3S1') !== -1 && sel.closed === true,
            '(k) a qualifying room that does not fit the budget is left out');
        global.Memory._remoteBudget = {rooms: sel.rooms, closed: 1, tick: 20000};
        assert(rb.admit('E2S1') === false, '(k) a closed budget blocks the room that does not fit');
        assert(rb.admit('E3S1') === true, '(k) the room that fits is admitted');

        // SK and normal remotes use the same line and the same correction.
        const sk = rb.selectRows([
            {room: 'N1', cpu: 2, energyPerCpu: 2.5, measured: false, held: false, veto: false, keeper: false},
            {room: 'K1', cpu: 2, energyPerCpu: 3.5, measured: false, held: false, veto: false, keeper: true},
        ], 3, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
        assert(sk.rooms.length === 1 && sk.rooms[0] === 'K1', '(k) a better SK candidate takes the slot from a worse normal remote');
        const nk = rb.selectRows([
            {room: 'N1', cpu: 2, energyPerCpu: 4, measured: false, held: false, veto: false, keeper: false},
            {room: 'K1', cpu: 2, energyPerCpu: 3.5, measured: false, held: false, veto: false, keeper: true},
        ], 3, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
        assert(nk.rooms.length === 1 && nk.rooms[0] === 'N1', '(k) a better normal remote takes the slot from a worse SK candidate');
        const badSnap = {an: -5, ac: 2.5, en: 6, ec: 2, t: 100};
        const cn = rb.correctedEstimate({net: 6, cpu: 2, epc: 3}, badSnap, 5000);
        const ck = rb.correctedEstimate({net: 6, cpu: 2, epc: 3}, badSnap, 5000);
        assert(cn.epc === ck.epc, '(k) keeper and normal remotes share the same corrected estimate');

        // readmitOk follows the corrected estimate for a parked room whose probe is due.
        global.Game = {time: 22000, cpu: {bucket: 10000, limit: 20}};
        global.Memory = {_netPark: {E2S1: {probe: 21000, reset: 0, floor: 1}}};
        assert(rb.readmitOk('E2S1', {net: 3.2, cpu: 2, epc: 1.6}) === false, '(k) readmitOk keeps a 1.6 room out');
        assert(rb.readmitOk('E2S1', {net: 6, cpu: 2, epc: 3}) === true, '(k) readmitOk lets a 3.0 room back');
        rb.writeSnap('E2S1', {an: -5, ac: 2.5, en: 6, ec: 2, t: 22000});
        assert(rb.readmitOk('E2S1', {net: 6, cpu: 2, epc: 3}) === false,
            '(k) readmitOk keeps a proven loser out right after its sample');
        assert(global.Memory._netPark._act && global.Memory._netPark._act.E2S1,
            '(k) the snapshot lives under Memory._netPark, not a new root');
    } finally {
        Module._load = origLoad;
        if (prev.Game === undefined) delete global.Game; else global.Game = prev.Game;
        if (prev.Memory === undefined) delete global.Memory; else global.Memory = prev.Memory;
        if (prev.MY === undefined) delete global.MY_ROOMS; else global.MY_ROOMS = prev.MY;
        if (prev.TG === undefined) delete global.ROOM_REMOTE_TARGETS; else global.ROOM_REMOTE_TARGETS = prev.TG;
    }
})();

// (swap) selectRows swaps come from the greedy decision, not a list pairing.
(function swapFromDecision() {
    const withColony = {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2, colony: 'E1S1'};
    const heldRow = function (room, epc) {
        return {room: room, cpu: 2, energyPerCpu: epc, measured: true, held: true, veto: false};
    };
    const newRow = function (room, epc) {
        return {room: room, cpu: 2, energyPerCpu: epc, measured: false, held: false, veto: false};
    };

    // (a) two held rooms displaced by two better candidates: each pairs with the one it lost to.
    const a = rb.selectRows([
        heldRow('H1', 2.0), heldRow('H2', 1.8), newRow('C1', 6), newRow('C2', 5),
    ], 4, withColony);
    assert(a.rooms.indexOf('C1') !== -1 && a.rooms.indexOf('C2') !== -1
        && a.rooms.indexOf('H1') === -1 && a.rooms.indexOf('H2') === -1,
        '(swap a) the two candidates take the slots and both held rooms are dropped');
    assert(a.swaps.length === 2, '(swap a) two displaced held rooms give two swaps, got ' + a.swaps.length);
    const pairA = {};
    for (let i = 0; i < a.swaps.length; i++) pairA[a.swaps[i].drop] = a.swaps[i].add;
    assert(pairA.H1 === 'C1' && pairA.H2 === 'C2', '(swap a) each held room pairs with the candidate that displaced it');
    assert(a.swaps[0].add !== a.swaps[1].add, '(swap a) each candidate appears in at most one swap');
    const s0 = a.swaps[0];
    assert(s0 && s0.colony === 'E1S1' && typeof s0.drop === 'string' && typeof s0.add === 'string'
        && s0.dropEpc != null && s0.addEpc != null,
        '(swap a) a swap keeps the {colony, drop, add, dropEpc, addEpc} shape');

    // (b) a held room displaced only by another held room has no candidate to pair with.
    const b = rb.selectRows([heldRow('H0', 3), heldRow('H1', 2)], 2, withColony);
    assert(b.rooms.indexOf('H0') !== -1 && b.rooms.indexOf('H1') === -1,
        '(swap b) the stronger held room keeps the slot');
    assert(b.swaps.length === 0, '(swap b) a displaced held room with no outranking candidate emits no swap');

    // (c) an add-on never appears in a swap and does not consume a drop.
    const c = rb.selectRows([
        newRow('C1', 6),
        heldRow('H1', 2),
        {room: 'A1', cpu: 0.5, energyPerCpu: 9, measured: false, held: false, veto: false, addon: true, parent: 'C1'},
    ], 2.5, withColony);
    assert(c.rooms.indexOf('A1') !== -1, '(swap c) the add-on still rides with its parent');
    assert(c.swaps.length === 1 && c.swaps[0].drop === 'H1' && c.swaps[0].add === 'C1',
        '(swap c) only the real candidate pairs with the displaced held room, got ' + JSON.stringify(c.swaps));
    const addonInSwap = c.swaps.some(function (s) { return s.add === 'A1' || s.drop === 'A1'; });
    assert(!addonInSwap, '(swap c) an add-on never appears in a swap');

    // (d) a vetoed row is never a swap candidate.
    const d = rb.selectRows([
        heldRow('H0', 3),
        heldRow('H1', 2),
        {room: 'V', cpu: 0.5, energyPerCpu: 8, measured: true, held: false, veto: true},
    ], 2, withColony);
    assert(d.rooms.indexOf('V') === -1, '(swap d) a vetoed row is not admitted');
    assert(d.swaps.length === 0, '(swap d) a vetoed row is never a swap add');

    // (e) without a colony there are no swaps.
    const e = rb.selectRows([
        heldRow('H1', 2.0), heldRow('H2', 1.8), newRow('C1', 6), newRow('C2', 5),
    ], 4, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
    assert(Array.isArray(e.swaps) && e.swaps.length === 0, '(swap e) no colony means no swaps');
})();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('epcf1 remote epc floor harness ok');
