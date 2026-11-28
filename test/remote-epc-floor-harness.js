'use strict';

/*
 * epcf1 harness: absolute energy-per-CPU floor for non-neighbor remotes.
 * A full 1500-tick window under ENERGY_PER_CPU_FLOOR (1.5) parks the remote.
 * It comes back only at ENERGY_PER_CPU_RESTORE (2.0). Exit-neighbor non-keepers
 * stay exempt from the floor unless a full measured net is strictly negative
 * (the #198 rule). The pre-harvest gate in remoteMining needs game globals, so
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

// (b) measured epc 0.88 with net +2 does not veto a sticky exit-neighbor non-keeper.
const b = rb.applyNetDecision(null, {net: 2, measured: true, epc: 0.88, sticky: true, keeper: false}, NOW);
assert(b.veto === false, '(b) an exit-neighbor non-keeper at epc 0.88 with net +2 is kept');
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

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('epcf1 remote epc floor harness ok');
