'use strict';

/*
 * npdrop2 harness: net-park probe vs CPU drop (Memory._cpuDrop).
 * Run directly with node. Exit code 1 on any failed assert.
 */

const path = require('path');
const rb = require(path.join(__dirname, '..', 'default', 'modules', 'remoteBudget.js'));

const ROOM = 'E54S16';
const MIN = rb.MIN_SAMPLE;
let failed = 0;
let passed = 0;

function assert(cond, msg) {
    if (cond) {
        passed++;
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function setup(time, cpuDrop, netPark) {
    global.Game = {time: time, creeps: {}, cpu: {bucket: 10000, limit: 20}};
    global.Memory = {};
    if (cpuDrop) global.Memory._cpuDrop = cpuDrop;
    if (netPark) global.Memory._netPark = netPark;
}

// (a) Probe due while _cpuDrop is active: still net-held, probe deferred, no
// reset that would staff civilians under the drop.
function testProbeDeferredDuringDrop() {
    setup(1200, {[ROOM]: 1500}, {[ROOM]: {probe: 1000, reset: 0}});
    assert(rb.netHeld(ROOM) === true, '(a) netHeld stays true while _cpuDrop is active and probe is due');
    const held = {probe: 1000, reset: 0};
    const res = rb.applyNetDecision(held, {net: -5, measured: true, blocked: true, sticky: false, keeper: true}, 1200);
    assert(res.veto === true, '(a) veto is kept while the drop is active');
    assert(res.hold && res.hold.probe > 1200, '(a) probe is deferred past now while the drop is active');
    assert(res.hold && res.hold.reset === 0, '(a) probe is not armed (reset stays 0) under the drop');
    assert(res.resetWindow === true, '(a) sample window is cleared under the drop');
}

// (b) After _cpuDrop expires, a probe window opens and netHeld becomes false.
function testProbeOpensAfterDrop() {
    setup(1600, {[ROOM]: 1500}, {[ROOM]: {probe: 1000, reset: 0}});
    assert(rb.netHeld(ROOM) === false, '(b) netHeld is false once the drop has expired and probe is due');
    const held = {probe: 1000, reset: 0};
    const res = rb.applyNetDecision(held, {net: -5, measured: false, blocked: false, sticky: false, keeper: true}, 1600);
    assert(res.veto === false, '(b) probe opens with no veto after the drop clears');
    assert(res.resetWindow === true, '(b) a clean MIN_SAMPLE window starts after the drop');
    assert(res.hold && res.hold.reset === 1, '(b) the probe is marked as armed');
}

// (c) A negative sample taken during the drop or without miners does not renew the veto.
function testSampleDoesNotRenewVeto() {
    setup(1200, {[ROOM]: 1500}, null);
    const fresh = rb.applyNetDecision(null, {net: -10, measured: true, blocked: true, sticky: false, keeper: true}, 1200);
    assert(fresh.veto === false, '(c) a fresh remote gets no veto from a sample taken during the drop');

    const noMiners = rb.applyNetDecision(null, {net: -10, measured: false, blocked: false, sticky: false, keeper: true}, 1200);
    assert(noMiners.veto === false, '(c) a fresh remote gets no veto from a sample with no miners present');

    const held = {probe: 500, reset: 1};
    const renew = rb.applyNetDecision(held, {net: -10, measured: true, blocked: true, sticky: false, keeper: true}, 1200);
    assert(!(renew.hold && renew.hold.probe === 1200 + MIN),
        '(c) an existing veto is not renewed to a full MIN_SAMPLE by a dropped-period sample');
}

// (d) A full clean sample after the drop can renew or clear the veto as before.
function testCleanSampleAfterDrop() {
    setup(2000, null, null);
    const bad = rb.applyNetDecision({probe: 1000, reset: 1},
        {net: -5, measured: true, blocked: false, sticky: false, keeper: true}, 2000);
    assert(bad.veto === true, '(d) a clean negative sample renews the veto');
    assert(bad.hold && bad.hold.probe === 2000 + MIN, '(d) a renewed veto gets a full MIN_SAMPLE window');

    const good = rb.applyNetDecision({probe: 1000, reset: 1},
        {net: 5, measured: true, blocked: false, sticky: false, keeper: true}, 2000);
    assert(good.veto === false, '(d) a clean positive sample at or above NET_RESTORE clears the veto');
}

// (e) With no _cpuDrop, netHeld and role gating are unchanged.
function testNoDropUnchanged() {
    setup(1000, null, {[ROOM]: {probe: 5000, reset: 0}});
    assert(rb.netHeld(ROOM) === true, '(e) netHeld is true before the probe with no drop');
    assert(rb.cpuDropHeld(ROOM) === false, '(e) cpuDropHeld is false with no _cpuDrop');
    setup(6000, null, {[ROOM]: {probe: 5000, reset: 0}});
    assert(rb.netHeld(ROOM) === false, '(e) netHeld is false once the probe is due with no drop');
    setup(1000, null, null);
    assert(rb.netHeld(ROOM) === false, '(e) netHeld is false with no hold');

    const fresh = rb.applyNetDecision(null, {net: -5, measured: true, blocked: false, sticky: false, keeper: true}, 1000);
    assert(fresh.veto === true, '(e) an ordinary negative measured sample still vetoes a fresh keeper remote');
    assert(fresh.hold && fresh.hold.probe === 1000 + MIN, '(e) the ordinary veto probe is MIN_SAMPLE ahead');

    const stickyNeg = rb.applyNetDecision(null, {net: -5, measured: true, blocked: false, sticky: true, keeper: false}, 1000);
    assert(stickyNeg.veto === true, '(e) an exit-neighbor non-keeper remote is vetoed when measured net is clearly negative');
    const stickyOk = rb.applyNetDecision(null, {net: 5, measured: true, blocked: false, sticky: true, keeper: false}, 1000);
    assert(stickyOk.veto === false, '(e) an exit-neighbor non-keeper remote is kept when measured net is not clearly negative');
    const stickyUnmeas = rb.applyNetDecision(null, {net: -5, measured: false, blocked: false, sticky: true, keeper: false}, 1000);
    assert(stickyUnmeas.veto === false, '(e) an exit-neighbor non-keeper remote is not vetoed without a measured net');

    setup(1000, null, {[ROOM]: {probe: 5000, reset: 0}});
    assert(rb.netHeldBlocksRole('SKAttacker', ROOM) === true,
        '(e) a parked keeper room blocks SKAttacker (admission, not combat)');
    assert(rb.netHeldBlocksRole('remoteHarvester', ROOM) === true,
        '(e) civilian SK staff stays parked');
}

// (f) staffing timeout parks with reason staff, not floor. Direct
// applyNetDecision without staffing still uses the measured/floor path above.
function testStaffingTimeout() {
    const res = rb.applyNetDecision(null, {
        staffing: true, keeper: true, staffingSince: 100, staffTimeout: 600,
        net: 0, measured: false, windowTicks: 100, delivered: 0,
    }, 800);
    assert(res.veto === true && res.parkReason === 'staff', '(f) staffing timeout parks with reason staff');
    assert(res.hold && !res.hold.floor && res.hold.reason === 'staff',
        '(f) a staff park is not a floor hold');
    const early = rb.applyNetDecision(null, {
        staffing: true, keeper: true, staffingSince: 100, staffTimeout: 600,
        net: 0, measured: false, windowTicks: 100, delivered: 0,
    }, 500);
    assert(early.veto === false, '(f) staffing before the timeout is not judged');
}

// (f) A parked remote's residual window is ignored. After the drop clears, the
// corrected pre-harvest estimate decides: good arms the probe, bad keeps the hold.
function testParkedResidualIgnored() {
    setup(1600, {[ROOM]: 1500}, {[ROOM]: {probe: 1000, reset: 0, floor: 1}});
    const held = {probe: 1000, reset: 0, floor: 1};
    const residual = {parked: true, measured: true, net: -50, epc: -48.5, keeper: true, blocked: false};
    const bad = rb.applyNetDecision(held, Object.assign({corrected: {net: 2.4, cpu: 2, epc: 1.2}}, residual), 1600);
    assert(bad.veto === true && bad.hold && bad.hold.probe === 1600 + MIN && bad.hold.floor === 1,
        '(f) a bad corrected estimate keeps the hold for a full MIN_SAMPLE');
    assert(bad.resetWindow === false, '(f) a kept hold does not reset the sample window');
    const good = rb.applyNetDecision(held, Object.assign({corrected: {net: 6, cpu: 2, epc: 3}}, residual), 1600);
    assert(good.veto === false && good.hold && good.hold.reset === 1 && good.resetWindow === true,
        '(f) a good corrected estimate arms the probe even with a negative residual');
    const early = rb.applyNetDecision({probe: 5000, reset: 0, floor: 1},
        Object.assign({corrected: {net: 6, cpu: 2, epc: 3}}, residual), 1600);
    assert(early.veto === true && early.hold.probe === 5000, '(f) a good estimate does not skip the probe wait');
}

// (g) A CPU drop still pauses the sample. A parked residual after the drop is
// not a new actual and does not renew a full veto.
function testResidualAfterDropIsNotActual() {
    setup(1200, {[ROOM]: 1500}, {[ROOM]: {probe: 1000, reset: 0}});
    const held = {probe: 1000, reset: 0};
    const row = {parked: true, measured: true, net: -50, epc: -48, keeper: true};
    const during = rb.applyNetDecision(held, Object.assign({corrected: {epc: 3}, blocked: true}, row), 1200);
    assert(during.veto === true && during.hold.probe > 1200 && during.hold.reset === 0 && during.resetWindow === true,
        '(g) the drop still defers the probe and clears the window');
    const after = rb.applyNetDecision(during.hold, Object.assign({corrected: {epc: 3}, blocked: false}, row), during.hold.probe);
    assert(after.veto === false && after.hold.reset === 1, '(g) after the drop a good estimate arms the probe');
    assert(!(after.hold && after.hold.probe === during.hold.probe + MIN), '(g) the residual does not renew a MIN_SAMPLE veto');
}

// (h) The snapshot lives with the hold state and drives readmitOk.
function testSnapshotAndReadmit() {
    setup(22000, null, {[ROOM]: {probe: 21000, reset: 0, floor: 1}});
    assert(rb.holdParked({probe: 21000, reset: 0}, 22000) === true, '(h) an unarmed hold is parked');
    assert(rb.holdParked({probe: 21000, reset: 1}, 22000) === false, '(h) a due armed probe is not parked');
    assert(rb.readmitOk(ROOM, {net: 6, cpu: 2, epc: 3}) === true, '(h) a snapshot-less 3.0 estimate may return');
    assert(rb.readmitOk(ROOM, {net: 3.2, cpu: 2, epc: 1.6}) === false, '(h) a snapshot-less 1.6 estimate stays out');
    rb.writeSnap(ROOM, {an: -5, ac: 2.5, en: 6, ec: 2, t: 22000});
    assert(global.Memory._netPark._act && global.Memory._netPark._act[ROOM].t === 22000,
        '(h) the snapshot is stored inside Memory._netPark');
    assert(rb.readmitOk(ROOM, {net: 6, cpu: 2, epc: 3}) === false, '(h) a fresh loser snapshot keeps a 3.0 estimate out');
    global.Game.time = 22000 + 60000;
    global.Memory._netPark[ROOM] = {probe: 21000, reset: 0, floor: 1};
    assert(rb.readmitOk(ROOM, {net: 6, cpu: 2, epc: 3}) === true, '(h) after enough half-lives the loser may retry');
    assert(rb.readmitOk('OTHER', {net: 0, cpu: 2, epc: 0}) === true, '(h) a room with no hold is not blocked');
}

testProbeDeferredDuringDrop();
testProbeOpensAfterDrop();
testSampleDoesNotRenewVeto();
testCleanSampleAfterDrop();
testNoDropUnchanged();
testStaffingTimeout();
testParkedResidualIgnored();
testResidualAfterDropIsNotActual();
testSnapshotAndReadmit();

console.log('npdrop2 netpark-cpudrop: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
