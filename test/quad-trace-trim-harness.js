/*
 * Node checks for Memory._quadMoveTrace trimming in cleanMemory.
 * Run: node test/quad-trace-trim-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const tools = require(path.join(__dirname, '../default/misc/tools.misc.js'));
const siegeSquad = require(path.join(__dirname, '../default/modules/siegeSquad.js'));

function setup(time, memory) {
    global.Game = {
        time: time,
        creeps: {live: {}},
        rooms: {},
        cpu: {limit: 20, bucket: 10000},
    };
    global.log = {a: function () {}};
    global.Memory = memory;
}

function traceEntries(lastT, count) {
    const out = [];
    for (let i = 0; i < count; i++) {
        out.push({t: lastT - (count - 1 - i), name: 'c' + i, via: 'move', rc: 0});
    }
    return out;
}

function testStaleDeleted() {
    setup(10000, {_quadMoveTrace: traceEntries(10000 - 201, 3)});
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'a trace whose last t is 201 ticks old is deleted');
}

function testFreshKept() {
    setup(10000, {_quadMoveTrace: traceEntries(10000 - 50, 4)});
    const before = Memory._quadMoveTrace;
    const snapshot = JSON.stringify(before);
    tools.cleanMemory();
    assert.ok(Memory._quadMoveTrace === before, 'a fresh trace keeps the same array reference');
    assert.strictEqual(JSON.stringify(Memory._quadMoveTrace), snapshot, 'a fresh trace stays byte-identical');
}

function testEmptyDeleted() {
    setup(10000, {_quadMoveTrace: []});
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'an empty array is deleted');
}

function testNonArrayDeleted() {
    setup(10000, {_quadMoveTrace: {corrupt: true}});
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'a non-array value is deleted');

    setup(10000, {_quadMoveTrace: 'garbage'});
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'a string value is deleted');
}

function testMissingStaysMissing() {
    setup(10000, {spawnIn: 1});
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'a missing key stays missing');
}

function testOtherKeysUntouched() {
    const creeps = {a: {role: 'hauler'}};
    setup(10000, {creeps: creeps, spawnIn: 77, _quadMoveTrace: traceEntries(10000 - 300, 2), _banker: {marketHub: 'W10N10'}});
    tools.cleanMemory();
    assert.ok(Memory.creeps === creeps, 'Memory.creeps is untouched');
    assert.strictEqual(Memory.spawnIn, 77, 'Memory.spawnIn is untouched');
    assert.strictEqual(Memory._banker.marketHub, 'W10N10', 'other keys are untouched');
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'only the stale trace is removed');
}

function testIdempotentSameTick() {
    setup(10000, {_quadMoveTrace: traceEntries(10000 - 500, 5), spawnIn: 3});
    tools.cleanMemory();
    tools.cleanMemory();
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'repeated calls in one tick leave the stale trace removed');
    assert.strictEqual(Memory.spawnIn, 3, 'repeated calls keep other keys');
}

function testPushRecreatesAfterDelete() {
    setup(10000, {_quadMoveTrace: traceEntries(10000 - 500, 2)});
    tools.cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'stale trace is removed before a new window');
    const entry = {t: 10000, name: 'c9', via: 'move', rc: 0};
    Memory._quadMoveTrace = siegeSquad.pushQuadTrace(Memory._quadMoveTrace, entry, 400);
    assert.ok(Array.isArray(Memory._quadMoveTrace), 'pushQuadTrace recreates the array');
    assert.strictEqual(Memory._quadMoveTrace.length, 1, 'pushQuadTrace starts a fresh array');
    assert.strictEqual(Memory._quadMoveTrace[0], entry, 'the first pushed entry is kept');
}

testStaleDeleted();
testFreshKept();
testEmptyDeleted();
testNonArrayDeleted();
testMissingStaysMissing();
testOtherKeysUntouched();
testIdempotentSameTick();
testPushRecreatesAfterDelete();
delete global.Game;
delete global.Memory;
delete global.log;
console.log('quad trace trim harness ok');
