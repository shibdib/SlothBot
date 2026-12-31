'use strict';
/*
 * Regression harness for PWR_OPERATE_OBSERVER.
 *
 * - powerRole.operator casts the power on its room's observer only while the
 *   observer lacks the live effect.
 * - module.observerController lifts OBSERVER_RANGE only while the observer
 *   carries a live effect; without it (or once expired) range applies.
 *
 * Mapped by test/powerRole.operator.js and test/module.observerController.js,
 * and run directly by the entrypoint at the bottom of each source file.
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

const DEFAULT_DIR = path.join(__dirname, '..', 'default');
const SRC = {
    powerSpec: path.join(DEFAULT_DIR, 'modules', 'powerSpec.js'),
    observer: path.join(DEFAULT_DIR, 'modules', 'module.observerController.js'),
    operator: path.join(DEFAULT_DIR, 'roles', 'powerRole.operator.js'),
};

const POWERS = {
    PWR_GENERATE_OPS: 1,
    PWR_OPERATE_SPAWN: 2,
    PWR_OPERATE_TOWER: 3,
    PWR_OPERATE_STORAGE: 4,
    PWR_OPERATE_LAB: 5,
    PWR_OPERATE_EXTENSION: 6,
    PWR_OPERATE_OBSERVER: 7,
    PWR_OPERATE_TERMINAL: 8,
    PWR_REGEN_SOURCE: 13,
    PWR_REGEN_MINERAL: 14,
    PWR_OPERATE_POWER: 16,
    PWR_FORTIFY: 17,
    PWR_OPERATE_FACTORY: 19,
};
Object.assign(global, POWERS, {
    OK: 0,
    ERR_NOT_IN_RANGE: -9,
    ERR_NOT_ENOUGH_RESOURCES: -6,
    ERR_FULL: -8,
    CREEP_LIFE_TIME: 1500,
    OBSERVER_RANGE: 10,
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    WORK: 'work',
    RESOURCE_OPS: 'ops',
    RESOURCE_ENERGY: 'energy',
    POWER_INFO: {[POWERS.PWR_OPERATE_OBSERVER]: {ops: 10, range: 3, level: [20]}},
});

// Production resolves flat module names; the harness maps them to stubs and
// the real powerSpec so the production modules load unchanged.
const origLoad = Module._load;
const STUBS = {
    'tools.profiler': {registerClass() {}},
    supportList: {},
    cpuSpread: {observerIssueDue: () => true},
    powerPlan: {
        shouldDepositOps: () => false,
        opsDepositAmount: () => 0,
        shouldGenerateOps: () => false,
        threatDefense: (level) => level >= 3,
        operateTowerFires: () => false,
        operateSpawnFires: () => false,
        operatePowerFires: () => false,
        operatorHoldsRampart: () => false,
        opsWithdrawAmount: () => 0,
        operateStorageFires: () => false,
        operateTerminalFires: () => false,
        operateFactoryFires: () => false,
        operateLabFires: () => false,
    },
};
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    return origLoad.apply(this, arguments);
};
STUBS.powerSpec = origLoad.call(Module, SRC.powerSpec, module, false);

const ObserverControl = require(SRC.observer);
const operator = require(SRC.operator);

const HOME = 'E10S10';
const FAR = 'E30S10';   // chebyshev 20 from HOME, beyond OBSERVER_RANGE
const NEAR = 'E15S10';  // chebyshev 5 from HOME

let clock = 100000;

function resetWorld() {
    clock += 1000;
    global.Game = {
        time: clock,
        cpu: {getUsed: () => 0, tickLimit: 500, limit: 20},
        rooms: {},
        creeps: {},
        powerCreeps: {},
        map: {describeExits: () => ({}), getRoomLinearDistance: () => 1},
    };
    global.Memory = {};
    global.INTEL = {};
    global.MY_ROOMS = [HOME];
    global.MAX_LEVEL = 3; // skips the highway sweep so only the scenario targets exist
    global.roomStatus = () => 'normal';
    delete global.world;
}

function makeObserver(effects) {
    return {
        effects: effects || [],
        observed: [],
        safeIsMy: () => true,
        observeRoom(name) {
            this.observed.push(name);
            return OK;
        },
    };
}

function liveEffect() {
    return {effect: PWR_OPERATE_OBSERVER, power: PWR_OPERATE_OBSERVER, level: 1, ticksRemaining: 100};
}

function makeRoom(observer) {
    const room = {name: HOME, observer, controller: {my: true}};
    Game.rooms[HOME] = room;
    return room;
}

function observedBy(effects, setup) {
    resetWorld();
    const observer = makeObserver(effects);
    const room = makeRoom(observer);
    setup();
    new ObserverControl().run(room);
    return observer.observed;
}

function claimFar(target) {
    return () => {
        INTEL[target] = {name: target, lastObservation: Game.time - 10};
        Memory.claimTarget = {room: target};
    };
}

function makeOperator(observer, overrides) {
    resetWorld();
    const room = {name: HOME, observer, controller: {my: true}};
    Game.rooms[HOME] = room;
    return Object.assign({
        room,
        ops: 100,
        powers: {[PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 0}},
        used: [],
        said: [],
        say(text) {
            this.said.push(text);
        },
        usePower(power, target) {
            this.used.push([power, target]);
            return OK;
        },
    }, overrides || {});
}

const tests = [];
function test(name, fn) {
    tests.push({name, fn});
}

test('operator casts OPERATE_OBSERVER on an observer without the effect', () => {
    const observer = makeObserver();
    const pc = makeOperator(observer);
    assert.strictEqual(operator.castObserverEffect(pc), true);
    assert.strictEqual(pc.used.length, 1);
    assert.strictEqual(pc.used[0][0], PWR_OPERATE_OBSERVER);
    assert.strictEqual(pc.used[0][1], observer);
});

test('operator does not cast without owning the power', () => {
    const pc = makeOperator(makeObserver(), {powers: {}});
    assert.strictEqual(operator.castObserverEffect(pc), false);
    assert.strictEqual(pc.used.length, 0);
});

test('operator does not cast while the power is on cooldown or ops are short', () => {
    const cooling = makeOperator(makeObserver(), {powers: {[PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 5}}});
    assert.strictEqual(operator.castObserverEffect(cooling), false);
    const broke = makeOperator(makeObserver(), {ops: 1});
    assert.strictEqual(operator.castObserverEffect(broke), false);
    assert.strictEqual(cooling.used.length + broke.used.length, 0);
});

test('operator does not recast while the observer effect is live', () => {
    const pc = makeOperator(makeObserver([liveEffect()]));
    assert.strictEqual(operator.castObserverEffect(pc), false);
    assert.strictEqual(pc.used.length, 0);
});

test('operator recasts once the observer effect has expired', () => {
    const expired = Object.assign(liveEffect(), {ticksRemaining: 0});
    const pc = makeOperator(makeObserver([expired]));
    assert.strictEqual(operator.castObserverEffect(pc), true);
    assert.strictEqual(pc.used.length, 1);
});

test('operator does nothing in a room without an observer', () => {
    const pc = makeOperator(undefined);
    assert.strictEqual(operator.castObserverEffect(pc), false);
    assert.strictEqual(pc.used.length, 0);
});

test('every operator plan carries OPERATE_OBSERVER capped at level 1', () => {
    const plans = operator.plans;
    assert.ok(plans, 'operator exports its plans');
    for (const key of ['ECO_PLAN', 'LAB_PLAN', 'FACTORY_PLAN', 'GENERALIST_PLAN']) {
        const entry = plans[key].filter(step => step.power === PWR_OPERATE_OBSERVER);
        assert.strictEqual(entry.length, 1, key + ' lists OPERATE_OBSERVER once');
        assert.strictEqual(entry[0].max, 1, key + ' caps OPERATE_OBSERVER at level 1');
    }
});

test('observer issues an out-of-range target while OPERATE_OBSERVER is live', () => {
    assert.deepStrictEqual(observedBy([liveEffect()], claimFar(FAR)), [FAR]);
});

test('observer rejects the same out-of-range target without the effect', () => {
    assert.deepStrictEqual(observedBy([], claimFar(FAR)), []);
});

test('observer rejects the out-of-range target once the effect has expired', () => {
    const expired = Object.assign(liveEffect(), {ticksRemaining: 0});
    assert.deepStrictEqual(observedBy([expired], claimFar(FAR)), []);
});

test('observer still observes in-range targets without the effect', () => {
    assert.deepStrictEqual(observedBy([], claimFar(NEAR)), [NEAR]);
});

test('background sweep reaches distant intel only under unlimited range', () => {
    const stale = () => {
        INTEL[FAR] = {name: FAR, lastObservation: 1};
    };
    assert.deepStrictEqual(observedBy([liveEffect()], stale), [FAR]);
    assert.deepStrictEqual(observedBy([], stale), []);
});

let failed = 0;
for (const t of tests) {
    try {
        t.fn();
        console.log('ok   - ' + t.name);
    } catch (e) {
        failed++;
        console.log('FAIL - ' + t.name);
        console.log('       ' + (e && e.stack || e));
    }
}
Module._load = origLoad;
console.log((tests.length - failed) + '/' + tests.length + ' operateObserverRange tests passed');
if (failed) process.exitCode = 1;
