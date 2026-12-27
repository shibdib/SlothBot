'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const world = require('./hold-ranged-work-yield-once-harness');

test('waller on a road in range 3 of a rampart yields once, then only repairs over 10 ticks', () => {
    const run = world.runWallerScenario(10);
    assert.deepEqual(run.results, new Array(10).fill(true));
    assert.equal(run.repairs, 10);
    assert.equal(run.moves.length, 1);
    assert.deepEqual(run.lookScans.slice(1), new Array(9).fill(0));
    assert.equal(run.holdCalls, 1);
    assert.equal(run.creep._holdCalls, 1);
    assert.ok(run.roadChecks <= 1, `roadChecks=${run.roadChecks}`);
});
