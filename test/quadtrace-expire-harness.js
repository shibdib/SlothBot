/*
 * Node checks for Memory._quadMoveTrace expiry and size cap in cleanMemory.
 * Run: node test/quadtrace-expire-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

const MISC = path.resolve(__dirname, '../default/misc/tools.misc.js');

function loadTools() {
    delete require.cache[require.resolve(MISC)];
    return require(MISC);
}

function stubWorld(opts) {
    const o = opts || {};
    global.log = { a: function () {} };
    global.Game = Object.assign({
        time: 10000,
        creeps: { keepAlive: {} },
        rooms: {},
    }, o.Game || {});
    global.Memory = o.Memory || {};
}

// (a) newest entry 1501 ticks old -> deleted
function testStaleDeleted() {
    stubWorld({
        Game: { time: 10000, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { _quadMoveTrace: [{ t: 8499 }] },
    });
    loadTools().cleanMemory();
    assert.strictEqual(Memory._quadMoveTrace, undefined, 'a: newest entry 1501 ticks old is deleted');
}

// (b) newest entry 10 ticks old, length <= 400 -> kept, untouched (same array object)
function testFreshUntouched() {
    const arr = [{ t: 9980 }, { t: 9990 }];
    stubWorld({
        Game: { time: 10000, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { _quadMoveTrace: arr },
    });
    loadTools().cleanMemory();
    assert.strictEqual(Memory._quadMoveTrace, arr, 'b: same array object is kept');
    assert.strictEqual(Memory._quadMoveTrace.length, 2, 'b: length unchanged');
    assert.strictEqual(Memory._quadMoveTrace[1].t, 9990, 'b: newest entry untouched');
}

// (c) missing -> no error, nothing created
function testMissing() {
    stubWorld({
        Game: { time: 10000, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { spawnIn: 1 },
    });
    loadTools().cleanMemory();
    assert.strictEqual('_quadMoveTrace' in Memory, false, 'c: missing list is not created');
}

// (d) empty array or non-array -> deleted
function testEmptyOrNonArray() {
    stubWorld({
        Game: { time: 10000, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { _quadMoveTrace: [] },
    });
    loadTools().cleanMemory();
    assert.strictEqual(Memory._quadMoveTrace, undefined, 'd: empty array is deleted');

    stubWorld({
        Game: { time: 10000, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { _quadMoveTrace: { t: 10000 } },
    });
    loadTools().cleanMemory();
    assert.strictEqual(Memory._quadMoveTrace, undefined, 'd: non-array is deleted');
}

// (e) the once-per-global wipe path still behaves as before
function testWipeOncePerGlobal() {
    stubWorld({
        Game: { time: 5000, creeps: {}, rooms: {} },
        Memory: { leftover: 1, creeps: { ghost: {} }, _quadMoveTrace: [{ t: 1 }] },
    });
    const tools = loadTools();
    tools.cleanMemory();
    assert.strictEqual(Memory.leftover, undefined, 'e: leftover Memory is wiped');
    assert.strictEqual(Memory.creeps, undefined, 'e: Memory.creeps is wiped');
    assert.strictEqual(Memory.spawnIn, 5000, 'e: spawnIn set to Game.time on wipe');
    assert.strictEqual(Memory._quadMoveTrace, undefined, 'e: wipe removes the trace list');

    Memory.leftover = 2;
    tools.cleanMemory();
    assert.strictEqual(Memory.leftover, 2, 'e: second call does not wipe again');
    assert.strictEqual(Memory.spawnIn, 5000, 'e: spawnIn preserved after first wipe');
}

// (f) a fresh array of 401 entries is trimmed to 400, newest entry kept, oldest dropped
function testFreshOversizedTrimmed() {
    const arr = [];
    for (let i = 0; i < 401; i++) arr.push({ t: 9900 + i, id: i });
    stubWorld({
        Game: { time: 10300, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { _quadMoveTrace: arr },
    });
    const tools = loadTools();
    assert.strictEqual(tools.QUAD_TRACE_CAP, 400);
    assert.strictEqual(tools.QUAD_TRACE_TTL, 1500);
    tools.cleanMemory();
    assert.strictEqual(Memory._quadMoveTrace, arr, 'f: same array object after trim');
    assert.strictEqual(Memory._quadMoveTrace.length, 400, 'f: trimmed to 400');
    assert.strictEqual(Memory._quadMoveTrace[0].id, 1, 'f: oldest entry dropped');
    assert.strictEqual(Memory._quadMoveTrace[399].id, 400, 'f: newest entry kept');
}

// (g) a stale oversized array is deleted, not merely trimmed
function testStaleOversizedDeleted() {
    const arr = [];
    for (let i = 0; i < 401; i++) arr.push({ t: 1000 + i, id: i });
    stubWorld({
        Game: { time: 2901, creeps: { keepAlive: {} }, rooms: {} },
        Memory: { _quadMoveTrace: arr },
    });
    loadTools().cleanMemory();
    assert.strictEqual(Memory._quadMoveTrace, undefined, 'g: stale oversized array is deleted, not trimmed');
}

function main() {
    testStaleDeleted();
    testFreshUntouched();
    testMissing();
    testEmptyOrNonArray();
    testWipeOncePerGlobal();
    testFreshOversizedTrimmed();
    testStaleOversizedDeleted();
    console.log('ok');
}

main();
