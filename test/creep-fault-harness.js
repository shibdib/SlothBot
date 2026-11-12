/*
 * Park-on-error backoff. No Screeps VM.
 * Run: node test/creep-fault-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

const fault = require(path.join(__dirname, '../default/modules/module.creepFault.js'));

function throwStreak(state, start, count) {
    let now = start;
    let current = state;
    const logs = [];
    for (let i = 0; i < count; i++) {
        const step = fault.noteCreepError(current, now);
        if (step.log) logs.push(step.state ? step.state.n : 'park');
        assert.strictEqual(step.retire, false);
        assert.strictEqual(step.skip, false);
        current = step.state;
        now += 1;
    }
    return {state: current, now: now - 1, logs};
}

function testStreakAndFirstPark() {
    const open = throwStreak(null, 1000, 9);
    assert.deepStrictEqual(open.logs, [1, 5], 'log the first error and every fifth, not the rest');
    assert.strictEqual(open.state.n, 9);
    assert.strictEqual(open.state.parks, 0);

    const parked = fault.noteCreepError(open.state, open.now + 1);
    assert.strictEqual(parked.skip, true);
    assert.strictEqual(parked.log, true);
    assert.strictEqual(parked.retire, false);
    assert.strictEqual(parked.backoff, 16);
    assert.strictEqual(parked.parks, 1);
    assert.strictEqual(parked.state.until, open.now + 1 + 16);
    assert.strictEqual(parked.state.n, 0, 'the streak resets once the cooldown starts');
}

function testCooldownThenLongerPark() {
    let state = null;
    let now = 2000;
    for (let i = 0; i < fault.ERRORS_BEFORE_PARK; i++) {
        const step = fault.noteCreepError(state, now);
        state = step.state;
        now += 1;
    }
    const until = state.until;
    assert.strictEqual(until, 2009 + 16);

    const held = fault.noteCreepError(state, until);
    assert.strictEqual(held.skip, true);
    assert.strictEqual(held.log, false, 'a parked tick does not log');
    assert.strictEqual(held.state.parks, 1, 'the cooldown does not count as another failure');
    assert.strictEqual(held.state.until, until);

    const again = fault.noteCreepError(state, until + 1);
    assert.strictEqual(again.skip, true);
    assert.strictEqual(again.backoff, 32);
    assert.strictEqual(again.parks, 2);
    assert.strictEqual(again.state.until, until + 1 + 32);
    return again.state;
}

function testRetireAfterFourCooldowns() {
    let state = null;
    let now = 3000;
    const backoffs = [];
    for (let park = 0; park < fault.PARKS_BEFORE_RETIRE; park++) {
        const throws = park === 0 ? fault.ERRORS_BEFORE_PARK : 1;
        let step;
        for (let i = 0; i < throws; i++) {
            step = fault.noteCreepError(state, now);
            state = step.state;
            if (!step.skip) now += 1;
        }
        assert.strictEqual(step.retire, false);
        assert.strictEqual(step.backoff, fault.PARK_BASE_TICKS << park);
        backoffs.push(step.backoff);
        now = step.state.until + 1;
    }
    assert.deepStrictEqual(backoffs, [16, 32, 64, 128]);

    const dead = fault.noteCreepError(state, now);
    assert.strictEqual(dead.retire, true);
    assert.strictEqual(dead.state, null);
    assert.strictEqual(dead.log, true);
    assert.strictEqual(dead.parks, fault.PARKS_BEFORE_RETIRE + 1);
}

function testCleanTickForgets() {
    const once = fault.noteCreepError(null, 4000);
    assert.strictEqual(once.state.n, 1);
    const fresh = fault.noteCreepError(null, 4001);
    assert.strictEqual(fresh.state.n, 1, 'a caller that drops state on a clean tick starts over');
    assert.strictEqual(fresh.skip, false);
}

function testLegacyCount() {
    const step = fault.noteCreepError(9, 5000);
    assert.strictEqual(step.backoff, 16);
    assert.strictEqual(step.parks, 1);
}

function main() {
    testStreakAndFirstPark();
    testCooldownThenLongerPark();
    testRetireAfterFourCooldowns();
    testCleanTickForgets();
    testLegacyCount();
    console.log('creep-fault-harness: ok');
}

main();
