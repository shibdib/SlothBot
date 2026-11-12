/*
 * Threat decay curve. No Screeps VM.
 * Run: node test/threat-decay-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

const decay = require(path.join(__dirname, '../default/modules/module.threatDecay.js'));

const SPAN = decay.THREAT_DECAY_TICKS;

function testSnapAndHold() {
    const seen = decay.observeThreat(null, 4, 1000);
    assert.strictEqual(seen.level, 4);
    assert.strictEqual(seen.peak, 4);
    assert.strictEqual(seen.since, 1000);

    const still = decay.observeThreat(seen, 4, 1500);
    assert.strictEqual(still.level, 4, 'hostiles still in the room do not decay');
    assert.strictEqual(still.since, 1500, 'the clock restarts on a live sighting');

    const empty = decay.observeThreat(null, 0, 1000);
    assert.strictEqual(empty.level, 0);
    assert.strictEqual(empty.peak, 0);
}

function testLine() {
    const anchor = {peak: 4, since: 1000};
    assert.strictEqual(decay.observeThreat(anchor, 0, 1000).level, 4);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1050).level, 3);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1100).level, 2);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1150).level, 1);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1200).level, 0);
    assert.strictEqual(decay.observeThreat(anchor, 0, 1200).peak, 0, 'the anchor clears at the end of the window');

    let prev = 4;
    for (let t = 0; t <= SPAN; t += 1) {
        const level = decay.observeThreat(anchor, 0, 1000 + t).level;
        assert.ok(level <= prev + 1e-9, 'the line never rises, t=' + t);
        assert.ok(Math.abs(level - (t >= SPAN ? 0 : 4 * (1 - t / SPAN))) < 1e-9, 'linear at t=' + t);
        prev = level;
    }
}

function testInstantReturn() {
    const anchor = {peak: 4, since: 1000};
    const weaker = decay.observeThreat(anchor, 2, 1050);
    assert.strictEqual(weaker.level, 2, 'a live sighting replaces the line the same tick');
    assert.strictEqual(weaker.since, 1050);
    assert.strictEqual(weaker.peak, 2);

    const bigger = decay.observeThreat(anchor, 5, 1100);
    assert.strictEqual(bigger.level, 5);
    assert.strictEqual(bigger.peak, 5);
    assert.strictEqual(bigger.since, 1100);
}

function testReadAndHold() {
    assert.strictEqual(decay.readThreat(null, 1100), 0);
    assert.strictEqual(decay.readThreat({threatLevel: 3, _tp: 1, _tt: 1000}, 1800), 3,
        'a live classification beats a stale anchor');

    const cooling = {_tp: 4, _tt: 1000};
    assert.strictEqual(decay.readThreat(cooling, 1100), 2);
    assert.strictEqual(decay.readThreat(cooling, 1200), 0);

    const level2 = {_tp: 2, _tt: 1000};
    assert.ok(decay.readThreat(level2, 1001) < 2, 'a level-2 line drops under 2 immediately');
    assert.strictEqual(decay.threatHolds(level2, 1001, 2), true, 'the tail still counts as the contact');
    assert.strictEqual(decay.threatHolds(level2, 1199, 2), true);
    assert.strictEqual(decay.threatHolds(level2, 1200, 2), false);

    assert.strictEqual(decay.threatHolds({threatLevel: 4}, 5000, 3), true);
    assert.strictEqual(decay.threatHolds({threatLevel: 1, _tp: 1, _tt: 1000}, 1000, 2), false);
}

function testAnchorWrites() {
    const intel = {};
    assert.strictEqual(decay.writeThreatAnchor(intel, 4, 1000), 4);
    assert.strictEqual(intel._tp, 4);
    assert.strictEqual(intel._tt, 1000);

    decay.writeThreatAnchor(intel, 4, 1003);
    assert.strictEqual(intel._tt, 1003);

    const since = intel._tt;
    const level = decay.writeThreatAnchor(intel, 0, 1103);
    assert.strictEqual(level, 2);
    assert.strictEqual(intel._tt, since, 'an empty room does not move the anchor');
    assert.strictEqual(intel._tp, 4);

    decay.writeThreatAnchor(intel, 0, 1003 + SPAN);
    assert.ok(!intel._tp && !intel._tt, 'expired anchors leave intel');

    const snap = {};
    decay.writeThreatAnchor(snap, 5, 2000);
    decay.writeThreatAnchor(snap, 2, 2001);
    assert.strictEqual(snap._tp, 2);
    assert.strictEqual(decay.readThreat(snap, 2001), 2);
}

function main() {
    testSnapAndHold();
    testLine();
    testInstantReturn();
    testReadAndHold();
    testAnchorWrites();
    console.log('threat-decay-harness: ok');
}

main();
