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
}

testProbeDeferredDuringDrop();
testProbeOpensAfterDrop();
testSampleDoesNotRenewVeto();
testCleanSampleAfterDrop();
testNoDropUnchanged();

console.log('npdrop2 netpark-cpudrop: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
