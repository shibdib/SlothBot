'use strict';
// Behavioral harness for storeIntel's pending payload (default/modules/module.segmentManager.js).
// Loads the real module in a vm sandbox with stubbed Screeps globals.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.join(__dirname, '..', 'default', 'modules', 'module.segmentManager.js');
const code = fs.readFileSync(SRC, 'utf8');
const INTEL_SEGS = [0, 1, 2, 3];
const BLOCKER_IDS = [40, 41, 42, 43, 44, 45, 46, 47, 48, 49];

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeRooms(n) {
    const rooms = {};
    for (let i = 0; i < n; i++) {
        const name = 'W' + i + 'N1';
        rooms[name] = {name: name, x: i};
    }
    return rooms;
}

function load(roomCount) {
    const counter = {stringify: 0};
    const sandbox = {
        console: console,
        module: {exports: {}},
        require: (name) => {
            if (name === 'module.memoryPersist') return require(path.join(__dirname, '..', 'default', 'modules', 'module.memoryPersist.js'));
            throw new Error('require not stubbed');
        },
        _: {size: (o) => (o ? Object.keys(o).length : 0)},
        log: {d() {}, a() {}, e() {}},
        INTEL_VERSION: 7,
        PATHFINDER_VERSION: 1,
        INTEL_ROOM_PURGE: [],
        Game: {time: 100},
        Memory: {intelVersion: 7},
        RawMemory: {segments: {0: '{}', 1: '{}', 2: '{}', 3: '{}'}},
        rebuildIntelIndexes() {},
        JSON: {
            parse: JSON.parse,
            stringify(v, r, s) {
                counter.stringify++;
                return JSON.stringify(v, r, s);
            },
        },
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: SRC});
    const mod = sandbox.module.exports;
    mod.retrieveIntel();
    sandbox.INTEL = makeRooms(roomCount);
    counter.stringify = 0;
    return {sandbox, mod, counter};
}

function setBlockers(env, on) {
    for (const id of BLOCKER_IDS) {
        if (on) env.sandbox.RawMemory.segments[id] = 'x';
        else delete env.sandbox.RawMemory.segments[id];
    }
}

function tick(env, t) {
    env.sandbox.Game.time = t;
    env.mod.storeIntel();
}

function countWritten(env) {
    let n = 0;
    for (const id of INTEL_SEGS) {
        const raw = env.sandbox.RawMemory.segments[id];
        n += Object.keys(JSON.parse(raw || '{}')).length;
    }
    return n;
}

function testCleanWrite() {
    const env = load(3);
    tick(env, 100);
    assert(env.counter.stringify === 4, 'clean write builds the four segments once');
    assert(countWritten(env) === 3, 'clean write stores all three rooms');
}

function testDeferThenLand() {
    const env = load(3);
    setBlockers(env, true);
    tick(env, 100);
    assert(env.counter.stringify === 4, 'deferred first attempt builds the four segments once');
    for (const id of INTEL_SEGS) {
        assert(env.sandbox.RawMemory.segments[id] === '{}', 'deferred write is all-or-none (segment ' + id + ' untouched)');
    }

    tick(env, 101);
    assert(env.counter.stringify === 4, 'deferred retry does not re-stringify');

    setBlockers(env, false);
    tick(env, 102);
    assert(env.counter.stringify === 4, 'landing retry does not rebuild');
    assert(countWritten(env) === 3, 'landed retry stores all three rooms');

    // Successful write sets lastIntelStore: no rewrite until the 500-tick gate reopens.
    for (const id of INTEL_SEGS) env.sandbox.RawMemory.segments[id] = 'sentinel';
    for (let t = 103; t <= 601; t++) tick(env, t);
    assert(env.counter.stringify === 4, 'no rebuild during the 500-tick gate');
    assert(env.sandbox.RawMemory.segments[0] === 'sentinel', 'no rewrite during the 500-tick gate');

    tick(env, 603);
    assert(env.counter.stringify === 8, 'gate reopening rebuilds once');
    assert(env.sandbox.RawMemory.segments[0] !== 'sentinel', 'gate reopening rewrites intel');
}

function testRoomCountChangeRebuilds() {
    const env = load(3);
    setBlockers(env, true);
    tick(env, 100);
    env.sandbox.INTEL.W7N7 = {name: 'W7N7'};
    tick(env, 101);
    assert(env.counter.stringify === 8, 'room count change drops pending and rebuilds');

    setBlockers(env, false);
    tick(env, 102);
    assert(countWritten(env) === 4, 'landed write contains the new room');
    assert(env.counter.stringify === 8, 'landing after rebuild does not rebuild again');
}

function testPurgeDropsPending() {
    const env = load(3);
    setBlockers(env, true);
    tick(env, 100);
    env.sandbox.INTEL_ROOM_PURGE.push('W0N1');
    tick(env, 101);
    assert(env.counter.stringify === 8, 'purge drops pending and rebuilds');
    assert(!('W0N1' in env.sandbox.INTEL), 'purged room is removed from INTEL');

    setBlockers(env, false);
    tick(env, 102);
    assert(countWritten(env) === 2, 'landed write omits the purged room');
}

function testForceIntelDropsPending() {
    const env = load(3);
    setBlockers(env, true);
    tick(env, 100);
    env.sandbox.Memory.forceIntel = true;
    tick(env, 101);
    assert(env.counter.stringify === 8, 'forceIntel drops pending and rebuilds');
    assert(env.sandbox.Memory.forceIntel === undefined, 'rebuild clears forceIntel');

    setBlockers(env, false);
    tick(env, 102);
    assert(countWritten(env) === 3, 'landed write after forceIntel stores all rooms');
}

try {
    testCleanWrite();
    testDeferThenLand();
    testRoomCountChangeRebuilds();
    testPurgeDropsPending();
    testForceIntelDropsPending();
} catch (e) {
    failed++;
    console.error('FAIL harness threw: ' + (e && e.stack ? e.stack : e));
}

if (failed) {
    console.error('storeintel-pending-harness: ' + failed + ' failure(s)');
    process.exitCode = 1;
} else {
    console.log('storeintel-pending-harness: all asserts passed');
}
