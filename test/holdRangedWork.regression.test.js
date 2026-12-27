'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const world = require('./hold-ranged-work-yield-once-harness');

test('off-road creep in range of a rampart returns without scanning its 3x3 or moving', () => {
    const room = world.makeRoom({roads: []});
    const target = world.makeTarget(room, 12, 10);
    const creep = world.makeCreep(room, 10, 10);
    world.setTime(world.BASE_TIME);
    assert.equal(creep.holdRangedWork(target, 3), false);
    assert.equal(room.lookAtAreaCalls, 0);
    assert.deepEqual(creep.moves, []);
});

test('creep on a road yields once, then does not re-run move or scan over 10 ticks', () => {
    const run = world.runYieldScenario(10);
    assert.equal(run.results[0], true);
    assert.equal(run.moves.length, 1);
    assert.equal(run.creep.pos.checkForRoad(), false);
    for (let i = 1; i < run.results.length; i++) {
        assert.equal(run.results[i], false, `tick ${i} result`);
        assert.equal(run.lookScans[i], 0, `tick ${i} lookAtArea scans`);
    }
    assert.equal(run.moves.length, 1);
    assert.ok(run.roadChecks <= 1, `roadChecks=${run.roadChecks}`);
});

test('waller does not re-run holdRangedWork after yielding off the road', () => {
    const run = world.runWallerScenario(10);
    assert.deepEqual(run.results, new Array(10).fill(true));
    assert.equal(run.repairs, 10);
    assert.equal(run.moves.length, 1);
    assert.equal(run.holdCalls, 1);
    assert.deepEqual(run.lookScans.slice(1), new Array(9).fill(0));
    assert.ok(run.roadChecks <= 1, `roadChecks=${run.roadChecks}`);
});

test('ranged yield memo is scoped by roomName, creep id, and range', () => {
    world.setTime(world.BASE_TIME);
    const roomA = world.makeRoom({name: 'W2N2', roads: ['10,10']});
    const targetA = world.makeTarget(roomA, 12, 10);
    const creepA = world.makeCreep(roomA, 10, 10, {id: 'iso-1', name: 'isoWaller1'});
    assert.equal(creepA.hasRangedYieldFor(targetA, 3), false);
    assert.equal(creepA.holdRangedWork(targetA, 3), true);
    assert.equal(creepA.hasRangedYieldFor(targetA, 3), true);
    assert.equal(creepA.hasRangedYieldFor(targetA, 1), false);

    const landedX = creepA.pos.x;
    const landedY = creepA.pos.y;
    const landedRoad = `${landedX},${landedY}`;

    const roomB = world.makeRoom({name: 'W3N3', roads: [landedRoad]});
    const targetB = world.makeTarget(roomB, 12, 10);
    const creepB = world.makeCreep(roomB, landedX, landedY, {id: 'iso-1', name: 'isoWaller1'});
    assert.equal(creepB.hasRangedYieldFor(targetB, 3), false);
    assert.equal(creepB.holdRangedWork(targetB, 3), true);
    assert.equal(creepB.moves.length, 1);

    const roomC = world.makeRoom({name: 'W3N3', roads: [`${creepB.pos.x},${creepB.pos.y}`]});
    const targetC = world.makeTarget(roomC, 12, 10);
    const creepC = world.makeCreep(roomC, creepB.pos.x, creepB.pos.y, {id: 'iso-2', name: 'isoWaller1'});
    assert.equal(creepC.hasRangedYieldFor(targetC, 3), false);
    assert.equal(creepC.holdRangedWork(targetC, 3), true);
    assert.equal(creepC.moves.length, 1);
});
