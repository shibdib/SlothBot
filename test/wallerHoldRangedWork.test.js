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

test('waller retries yielding if an engine move is canceled and pos stays on the road', () => {
    world.setTime(world.BASE_TIME);
    const room = world.makeRoom({name: 'W5N5', roads: ['10,10']});
    const target = world.makeTarget(room, 12, 10);
    const creep = world.makeCreep(room, 10, 10, {id: 'cancel-1', name: 'cancelWaller1'});
    creep.move = function (dir) {
        this.moves.push(dir);
        return OK;
    };
    assert.equal(creep.holdRangedWork(target, 3), true);
    assert.equal(creep.hasRangedYieldFor(target, 3), false);
    world.setTime(world.BASE_TIME + 1);
    assert.equal(creep.holdRangedWork(target, 3), true);
    assert.equal(creep.moves.length, 2);
});
