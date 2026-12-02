'use strict';
/*
 * exits-cache-spawnplan-harness
 * Verifies unownedNeighborRemotes (spawnGlobal.js) and getUndefendedExits
 * (planUtils.js) resolve exits through roomExits when provided, fall back to
 * Game.map.describeExits when absent, and return identical results for a
 * small fixture map.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SPAWN_GLOBAL = path.join(ROOT, 'default', 'modules', 'spawning', 'spawnGlobal.js');
const PLAN_UTILS = path.join(ROOT, 'default', 'modules', 'roomPlanner', 'planUtils.js');

// Pull a single top-level function declaration out of a source file.
function extractFunction(src, name) {
    const start = src.indexOf('function ' + name + '(');
    assert.ok(start !== -1, 'missing function ' + name);
    const open = src.indexOf('{', start);
    let depth = 0;
    for (let i = open; i < src.length; i++) {
        if (src[i] === '{') {
            depth++;
        } else if (src[i] === '}') {
            depth--;
            if (depth === 0) return src.slice(start, i + 1);
        }
    }
    throw new Error('unterminated function ' + name);
}

// Small fixture map. Keys are room names, values are describeExits results.
const EXITS = {
    E1N1: {'1': 'E1N2', '3': 'E2N1', '5': 'E1N0', '7': 'E0N1'},
    E1N2: {'5': 'E1N1'},
    E2N1: {'1': 'E2N2', '3': 'E3N1', '5': 'E2N0', '7': 'E1N1'},
    E1N0: {'1': 'E1N1', '3': 'E2N0', '7': 'E0N0'},
    E0N1: {'3': 'E1N1'},
};

function makeSandbox(withRoomExits) {
    const calls = {describeExits: 0, roomExits: 0};
    const describeExits = (name) => {
        calls.describeExits++;
        return EXITS[name] || null;
    };
    const sandbox = {
        Game: {map: {describeExits}},
        INTEL: {},
        MY_USERNAME: 'me',
        FRIENDLIES: [],
        FIND_EXIT_TOP: 1,
        FIND_EXIT_RIGHT: 3,
        FIND_EXIT_BOTTOM: 5,
        FIND_EXIT_LEFT: 7,
        calls: calls,
    };
    sandbox.global = sandbox;
    if (withRoomExits) {
        sandbox.roomExits = (name) => {
            calls.roomExits++;
            return EXITS[name] || null;
        };
    }
    vm.createContext(sandbox);
    return sandbox;
}

function load(file, fnName, sandbox) {
    const src = fs.readFileSync(file, 'utf8');
    vm.runInContext(extractFunction(src, fnName), sandbox);
    assert.strictEqual(typeof sandbox[fnName], 'function', fnName + ' did not load');
    return sandbox[fnName];
}

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failures++;
        console.log('FAIL ' + name + ': ' + (e && e.message));
    }
}

test('unownedNeighborRemotes uses roomExits when provided', () => {
    const sb = makeSandbox(true);
    const fn = load(SPAWN_GLOBAL, 'unownedNeighborRemotes', sb);
    const result = Array.from(fn('E1N1'));
    assert.deepStrictEqual(result, ['E2N1', 'E1N0']);
    assert.strictEqual(sb.calls.describeExits, 0, 'describeExits must not be called when roomExits exists');
    assert.ok(sb.calls.roomExits > 0, 'roomExits should be called');
});

test('unownedNeighborRemotes falls back to describeExits when roomExits absent', () => {
    const sb = makeSandbox(false);
    const fn = load(SPAWN_GLOBAL, 'unownedNeighborRemotes', sb);
    const result = Array.from(fn('E1N1'));
    assert.deepStrictEqual(result, ['E2N1', 'E1N0']);
    assert.ok(sb.calls.describeExits > 0, 'describeExits should be used when roomExits absent');
});

test('unownedNeighborRemotes returns empty list for unknown room', () => {
    const sb = makeSandbox(true);
    const fn = load(SPAWN_GLOBAL, 'unownedNeighborRemotes', sb);
    assert.deepStrictEqual(Array.from(fn('X9X9')), []);
});

test('getUndefendedExits uses roomExits when provided', () => {
    const sb = makeSandbox(true);
    const fn = load(PLAN_UTILS, 'getUndefendedExits', sb);
    const result = Array.from(fn('E1N1'));
    assert.deepStrictEqual(result, [1, 7]);
    assert.strictEqual(sb.calls.describeExits, 0, 'describeExits must not be called when roomExits exists');
    assert.ok(sb.calls.roomExits > 0, 'roomExits should be called');
});

test('getUndefendedExits falls back to describeExits when roomExits absent', () => {
    const sb = makeSandbox(false);
    const fn = load(PLAN_UTILS, 'getUndefendedExits', sb);
    const result = Array.from(fn('E1N1'));
    assert.deepStrictEqual(result, [1, 7]);
    assert.ok(sb.calls.describeExits > 0, 'describeExits should be used when roomExits absent');
});

test('cached and raw paths return identical results', () => {
    const cached = makeSandbox(true);
    const raw = makeSandbox(false);
    const remotesCached = Array.from(load(SPAWN_GLOBAL, 'unownedNeighborRemotes', cached)('E1N1'));
    const remotesRaw = Array.from(load(SPAWN_GLOBAL, 'unownedNeighborRemotes', raw)('E1N1'));
    assert.deepStrictEqual(remotesCached, remotesRaw);
    const undefCached = Array.from(load(PLAN_UTILS, 'getUndefendedExits', cached)('E1N1'));
    const undefRaw = Array.from(load(PLAN_UTILS, 'getUndefendedExits', raw)('E1N1'));
    assert.deepStrictEqual(undefCached, undefRaw);
});

if (failures) {
    console.log(failures + ' test(s) failed');
    process.exit(1);
}
console.log('exits-cache-spawnplan-harness: all tests passed');
