'use strict';
/*
 * Regression harness: an operator with PWR_OPERATE_OBSERVER casts it on an
 * owned observer that lacks the live effect, and does nothing without the power.
 *
 * Loads the real powerRole.operator, powerSpec and powerPlan modules from
 * default/. Screeps-style bare requires resolve by file basename. Only the
 * profiler and cpuSpread are stubbed; all standard constants used by the
 * modules are preloaded on global.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const DEFAULT_DIR = path.join(__dirname, '..', 'default');

// Standard Screeps constants.
const PWR = {
    PWR_GENERATE_OPS: 1,
    PWR_OPERATE_SPAWN: 2,
    PWR_OPERATE_TOWER: 3,
    PWR_OPERATE_STORAGE: 4,
    PWR_OPERATE_LAB: 5,
    PWR_OPERATE_EXTENSION: 6,
    PWR_OPERATE_OBSERVER: 7,
    PWR_OPERATE_TERMINAL: 8,
    PWR_DISRUPT_SPAWN: 9,
    PWR_DISRUPT_TOWER: 10,
    PWR_DISRUPT_SOURCE: 11,
    PWR_SHIELD: 12,
    PWR_REGEN_SOURCE: 13,
    PWR_REGEN_MINERAL: 14,
    PWR_DISRUPT_TERMINAL: 15,
    PWR_OPERATE_POWER: 16,
    PWR_FORTIFY: 17,
    PWR_OPERATE_CONTROLLER: 18,
    PWR_OPERATE_FACTORY: 19,
};

Object.assign(global, PWR, {
    OK: 0,
    ERR_NOT_OWNER: -1,
    ERR_NO_PATH: -2,
    ERR_NAME_EXISTS: -3,
    ERR_BUSY: -4,
    ERR_NOT_FOUND: -5,
    ERR_NOT_ENOUGH_RESOURCES: -6,
    ERR_INVALID_TARGET: -7,
    ERR_FULL: -8,
    ERR_NOT_IN_RANGE: -9,
    ERR_INVALID_ARGS: -10,
    ERR_TIRED: -11,
    ERR_NO_BODYPART: -12,
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    WORK: 'work',
    RESOURCE_ENERGY: 'energy',
    RESOURCE_POWER: 'power',
    RESOURCE_OPS: 'ops',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    LAB_REACTION_MINERAL: 5,
    CREEP_LIFE_TIME: 1500,
    OBSERVER_RANGE: 10,
});

global.POWER_INFO = {
    [PWR.PWR_GENERATE_OPS]: {className: 'operator', level: [0, 2, 7, 14, 22], cooldown: 50, range: 0, ops: 0},
    [PWR.PWR_OPERATE_OBSERVER]: {
        className: 'operator',
        level: [20, 21, 22, 23, 24],
        cooldown: 400,
        range: 3,
        duration: [200, 400, 600, 800, 1000],
        ops: 10,
    },
};

global.INTEL = {};
global.Memory = {};
global.Game = {time: 1000, rooms: {}, creeps: {}, powerCreeps: {}, cpu: {getUsed: () => 0}};

// Stubs for modules outside the code under test.
const STUBS = {
    'tools.profiler': {registerClass() {}, wrap: (fn) => fn},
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

const operator = require(path.join(DEFAULT_DIR, 'roles', 'powerRole.operator.js'));

function makeObserver(effects) {
    return {
        id: 'observer1',
        effects: effects || [],
        safeIsMy: () => true,
    };
}

function makeRoom(observer) {
    return {
        name: 'E5S5',
        observer,
        hostileCreeps: [],
    };
}

function makeOperator(room, opts) {
    const options = opts || {};
    const calls = {usePower: [], say: []};
    const powers = has(options, 'powers') ? options.powers : {
        [PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 0},
    };
    return {
        name: 'op1',
        room,
        powers,
        ops: has(options, 'ops') ? options.ops : 100,
        calls,
        usePower(power, target) {
            calls.usePower.push([power, target]);
            return OK;
        },
        say(msg) {
            calls.say.push(msg);
        },
    };
}

let total = 0;
let failed = 0;
function test(name, fn) {
    total++;
    global.INTEL = {};
    global.Game.time += 1000;
    try {
        fn();
        console.log('ok   - ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL - ' + name);
        console.log(e && e.stack ? e.stack : e);
    }
}

test('operator casts OPERATE_OBSERVER on an owned observer without the effect', () => {
    const observer = makeObserver();
    const creep = makeOperator(makeRoom(observer));
    assert.strictEqual(operator.castObserverEffect(creep), true);
    assert.strictEqual(creep.calls.usePower.length, 1);
    assert.strictEqual(creep.calls.usePower[0][0], PWR.PWR_OPERATE_OBSERVER);
    assert.strictEqual(creep.calls.usePower[0][1], observer);
});

test('operator does nothing without owning the power', () => {
    const creep = makeOperator(makeRoom(makeObserver()), {powers: {}});
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator does nothing while the power is on cooldown', () => {
    const creep = makeOperator(makeRoom(makeObserver()), {
        powers: {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 30}},
    });
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator does nothing when ops are short', () => {
    const creep = makeOperator(makeRoom(makeObserver()), {ops: 1});
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator does not recast while the observer effect is live', () => {
    const observer = makeObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 150}]);
    const creep = makeOperator(makeRoom(observer));
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator does not recast when the live effect is reported under power', () => {
    const observer = makeObserver([{power: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 150}]);
    const creep = makeOperator(makeRoom(observer));
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator recasts once the observer effect has expired', () => {
    const observer = makeObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 0}]);
    const creep = makeOperator(makeRoom(observer));
    assert.strictEqual(operator.castObserverEffect(creep), true);
    assert.strictEqual(creep.calls.usePower.length, 1);
});

test('operator treats negative ticksRemaining as expired and recasts', () => {
    const observer = makeObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: -1}]);
    const creep = makeOperator(makeRoom(observer));
    assert.strictEqual(operator.castObserverEffect(creep), true);
    assert.strictEqual(creep.calls.usePower.length, 1);
});

test('operator waits without moving when the observer is out of range', () => {
    const creep = makeOperator(makeRoom(makeObserver()));
    creep.usePower = () => ERR_NOT_IN_RANGE;
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.say.length, 0);
});

test('operator does nothing in a room without an observer', () => {
    const creep = makeOperator(makeRoom(null));
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator does not cast on an observer it does not own', () => {
    const observer = makeObserver();
    observer.safeIsMy = () => false;
    const creep = makeOperator(makeRoom(observer));
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator keeps its ops for defense while the room is under heavy threat', () => {
    global.INTEL['E5S5'] = {threatLevel: 5};
    const creep = makeOperator(makeRoom(makeObserver()));
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(creep.calls.usePower.length, 0);
});

test('operator role casts OPERATE_OBSERVER during its tick', () => {
    const observer = makeObserver();
    const creep = Object.assign(makeOperator(makeRoom(observer)), {
        memory: {specialty: 'eco'},
        ticksToLive: 5000,
        stepOffPowerSpawn: () => false,
        borderCheck: () => false,
    });
    operator.role(creep);
    assert.deepStrictEqual(creep.calls.usePower, [[PWR.PWR_OPERATE_OBSERVER, observer]]);
});

test('every operator plan carries OPERATE_OBSERVER capped at level 1', () => {
    const plans = operator.plans;
    for (const name of ['ECO_PLAN', 'LAB_PLAN', 'FACTORY_PLAN', 'GENERALIST_PLAN']) {
        const entries = plans[name].filter((step) => step.power === PWR.PWR_OPERATE_OBSERVER);
        assert.strictEqual(entries.length, 1, name + ' must list OPERATE_OBSERVER exactly once');
        assert.strictEqual(entries[0].max, 1, name + ' must cap OPERATE_OBSERVER at level 1');
    }
});

if (failed) {
    console.log(failed + '/' + total + ' powerRole.operator tests FAILED');
    process.exitCode = 1;
} else {
    console.log(total + '/' + total + ' powerRole.operator tests passed');
}
