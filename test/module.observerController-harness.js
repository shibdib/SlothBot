'use strict';
/*
 * Regression harness: while the observer carries a live PWR_OPERATE_OBSERVER
 * effect, target selection may pick an out-of-range stale-intel room. Without
 * the effect, or once it has expired, selection stays within OBSERVER_RANGE.
 *
 * Loads the real module.observerController and powerSpec modules from
 * default/. Screeps-style bare requires resolve by file basename. Only the
 * profiler, supportList (the module carries its own fallbacks) and cpuSpread
 * are stubbed; every global the module reads is preloaded.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const DEFAULT_DIR = path.join(__dirname, '..', 'default');

const PWR_OPERATE_OBSERVER = 7;

Object.assign(global, {
    OK: 0,
    PWR_OPERATE_OBSERVER,
    CREEP_LIFE_TIME: 1500,
    OBSERVER_RANGE: 10,
    // Below 4 skips the nearby-highway sweep so it cannot inject priority-93
    // targets that would mask the selection under test.
    MAX_LEVEL: 3,
    MY_ROOMS: ['E5S5'],
});

global.roomStatus = () => 'normal';

const STUBS = {
    'tools.profiler': {registerClass() {}, wrap: (fn) => fn},
    supportList: {},
    cpuSpread: {observerIssueDue: () => true},
};

function indexSources(dir, out) {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            indexSources(full, out);
        } else if (entry.name.endsWith('.js')) {
            const name = entry.name.slice(0, -3);
            if (!out[name]) out[name] = full;
        }
    }
    return out;
}

const SOURCES = indexSources(DEFAULT_DIR, {});
const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (has(STUBS, request)) return STUBS[request];
    if (has(SOURCES, request)) return originalLoad.call(this, SOURCES[request], parent, isMain);
    return originalLoad.apply(this, arguments);
};

const ObserverControl = require(path.join(DEFAULT_DIR, 'modules', 'module.observerController.js'));

const HOME = 'E5S5';
const FAR = 'E30S5';   // chebyshev distance 25 from HOME, beyond OBSERVER_RANGE
const NEAR = 'E8S5';   // distance 3

let testIndex = 0;

function setup(opts) {
    testIndex++;
    const time = 100000 + testIndex * 1000;
    const calls = [];
    const observer = {
        effects: opts.effects || [],
        observeRoom(name) {
            calls.push(name);
            return OK;
        },
    };
    const room = {name: HOME, observer, memory: {}};
    global.Game = {
        time,
        rooms: {[HOME]: room},
        creeps: {},
        cpu: {getUsed: () => 0, tickLimit: 500, limit: 20},
        map: {describeExits: () => ({})},
    };
    global.Memory = {expansionScoutRooms: opts.scouts || []};
    global.INTEL = opts.intel || {};
    return {calls, observer, control: new ObserverControl(), room};
}

const live = () => [{effect: PWR_OPERATE_OBSERVER, ticksRemaining: 120}];
const expired = () => [{effect: PWR_OPERATE_OBSERVER, ticksRemaining: 0}];

let total = 0;
let failed = 0;
function test(name, fn) {
    total++;
    try {
        fn();
        console.log('ok   - ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL - ' + name);
        console.log(e && e.stack ? e.stack : e);
    }
}

test('resolveUnlimitedRange is true only for a live OPERATE_OBSERVER effect', () => {
    const resolve = ObserverControl.resolveUnlimitedRange;
    assert.strictEqual(resolve({effects: live()}), true);
    assert.strictEqual(resolve({effects: []}), false);
    assert.strictEqual(resolve({effects: expired()}), false);
    assert.strictEqual(resolve({effects: [{effect: 99, ticksRemaining: 50}]}), false);
    assert.strictEqual(resolve({effects: [{effect: PWR_OPERATE_OBSERVER, ticksRemaining: -1}]}), false);
    assert.strictEqual(resolve({effects: [{power: PWR_OPERATE_OBSERVER, ticksRemaining: 50}]}), true);
    assert.strictEqual(resolve(undefined), false);
});

test('strategic pick: live effect observes an out-of-range stale-intel target', () => {
    const t = setup({effects: live(), scouts: [FAR]});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, [FAR]);
});

test('strategic pick: no effect leaves the out-of-range target unobserved', () => {
    const t = setup({effects: [], scouts: [FAR]});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, []);
});

test('strategic pick: an expired effect no longer lifts the range', () => {
    const t = setup({effects: expired(), scouts: [FAR]});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, []);
});

test('strategic pick: in-range target is still observed without the effect', () => {
    const t = setup({effects: [], scouts: [NEAR]});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, [NEAR]);
});

test('background sweep: live effect reaches distant ancient intel', () => {
    const t = setup({effects: live(), intel: {[FAR]: {name: FAR, lastObservation: 1}}});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, [FAR]);
});

test('background sweep: no effect never reaches distant ancient intel', () => {
    const t = setup({effects: [], intel: {[FAR]: {name: FAR, lastObservation: 1}}});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, []);
});

test('background sweep: an expired effect no longer reaches distant ancient intel', () => {
    const t = setup({effects: expired(), intel: {[FAR]: {name: FAR, lastObservation: 1}}});
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, []);
});

test('manual request: live effect observes an out-of-range room', () => {
    const t = setup({effects: live()});
    global.Memory.observeRoom = FAR;
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, [FAR]);
});

test('manual request: an expired effect does not reach an out-of-range room', () => {
    const t = setup({effects: expired()});
    global.Memory.observeRoom = FAR;
    t.control.run(t.room);
    assert.deepStrictEqual(t.calls, []);
});

if (failed) {
    console.log(failed + '/' + total + ' module.observerController tests FAILED');
    process.exitCode = 1;
} else {
    console.log(total + '/' + total + ' module.observerController tests passed');
}
