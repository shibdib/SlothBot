'use strict';

/*
 * Regression harness for PWR_OPERATE_OBSERVER.
 *
 * Operator side: a power creep casts OPERATE_OBSERVER on its room's observer
 * only when it owns the power, the power is ready, and the observer lacks a
 * live effect. All four operator plans carry the power capped at level 1.
 *
 * Observer side: the OBSERVER_RANGE limit is lifted only while the observer
 * carries a live PWR_OPERATE_OBSERVER effect. Without it (or once it has
 * expired) an out-of-range target is rejected.
 *
 * Source files are loaded in vm sandboxes with fresh state per scenario, so
 * the module-level caches in the observer controller never leak between cases.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

const PWR = {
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

function baseGlobals(time) {
    const globals = Object.assign({}, PWR, {
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_FULL: -8,
        RESOURCE_OPS: 'ops',
        OBSERVER_RANGE: 10,
        CREEP_LIFE_TIME: 1500,
        POWER_INFO: {
            [PWR.PWR_OPERATE_OBSERVER]: {ops: 10, range: 3},
        },
        Game: {
            time,
            rooms: {},
            creeps: {},
            powerCreeps: {},
            cpu: {getUsed: () => 0, tickLimit: 500, limit: 20},
            map: {describeExits: () => ({})},
        },
        Memory: {},
        INTEL: {},
        roomStatus: () => 'normal',
    });
    return globals;
}

function loadSource(relPath, requireMap, globals) {
    const sandbox = Object.assign({}, globals);
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    const mod = {exports: {}};
    const source = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    const factory = vm.runInContext('(function (module, exports, require) {' + source + '\n})', sandbox, {filename: relPath});
    factory(mod, mod.exports, (name) => {
        if (!Object.prototype.hasOwnProperty.call(requireMap, name)) {
            throw new Error('unexpected require in harness: ' + name);
        }
        return requireMap[name];
    });
    return {exports: mod.exports, sandbox};
}

function loadPowerSpec(globals) {
    return loadSource('default/modules/powerSpec.js', {}, globals).exports;
}

// ---------------------------------------------------------------- operator

function loadOperator(time) {
    const globals = baseGlobals(time);
    const powerPlan = {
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
    };
    const requireMap = {powerSpec: loadPowerSpec(globals), powerPlan};
    return loadSource('default/roles/powerRole.operator.js', requireMap, globals).exports;
}

function makeObserver(effects) {
    return {
        effects: effects || [],
        safeIsMy: () => true,
        pos: {x: 25, y: 25},
    };
}

function makeOperator(powers, observer, ops) {
    const calls = [];
    const creep = {
        name: 'op1',
        ops: ops === undefined ? 100 : ops,
        powers,
        room: {name: 'E5S5', observer, hostileCreeps: []},
        say: () => {},
        usePower: (power, target) => {
            calls.push({power, target});
            return 0;
        },
    };
    return {creep, calls};
}

function ownsObserverPower(cooldown) {
    return {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: cooldown || 0}};
}

const tests = [];

function test(name, fn) {
    tests.push({name, fn});
}

test('operator casts OPERATE_OBSERVER on an observer without the effect', () => {
    const operator = loadOperator(1000);
    const observer = makeObserver([]);
    const {creep, calls} = makeOperator(ownsObserverPower(), observer);
    assert.strictEqual(operator.castObserverEffect(creep), true);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].power, PWR.PWR_OPERATE_OBSERVER);
    assert.strictEqual(calls[0].target, observer);
});

test('operator does not cast without owning the power', () => {
    const operator = loadOperator(1000);
    const {creep, calls} = makeOperator({}, makeObserver([]));
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(calls.length, 0);
});

test('operator does not cast while the power is on cooldown or ops are short', () => {
    const operator = loadOperator(1000);
    const cooling = makeOperator(ownsObserverPower(5), makeObserver([]));
    assert.strictEqual(operator.castObserverEffect(cooling.creep), false);
    assert.strictEqual(cooling.calls.length, 0);
    const broke = makeOperator(ownsObserverPower(), makeObserver([]), 1);
    assert.strictEqual(operator.castObserverEffect(broke.creep), false);
    assert.strictEqual(broke.calls.length, 0);
});

test('operator does not recast while the observer effect is live', () => {
    const operator = loadOperator(1000);
    const observer = makeObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 120}]);
    const {creep, calls} = makeOperator(ownsObserverPower(), observer);
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(calls.length, 0);
});

test('operator recasts once the observer effect has expired', () => {
    const operator = loadOperator(1000);
    const observer = makeObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 0}]);
    const {creep, calls} = makeOperator(ownsObserverPower(), observer);
    assert.strictEqual(operator.castObserverEffect(creep), true);
    assert.strictEqual(calls.length, 1);
});

test('operator does nothing in a room without an observer', () => {
    const operator = loadOperator(1000);
    const {creep, calls} = makeOperator(ownsObserverPower(), null);
    assert.strictEqual(operator.castObserverEffect(creep), false);
    assert.strictEqual(calls.length, 0);
});

test('every operator plan carries OPERATE_OBSERVER capped at level 1', () => {
    const source = fs.readFileSync(path.join(ROOT, 'default/roles/powerRole.operator.js'), 'utf8');
    const matches = source.match(/\{power: PWR_OPERATE_OBSERVER, max: OPERATE_OBSERVER_MAX_LEVEL\}/g) || [];
    assert.strictEqual(matches.length, 4);
    const spec = loadPowerSpec(baseGlobals(1000));
    assert.strictEqual(spec.OPERATE_OBSERVER_MAX_LEVEL, 1);
});

// --------------------------------------------------------------- observer

const HOME = 'E5S5';
const FAR_CLAIM = 'E30S5'; // 25 rooms away, well past OBSERVER_RANGE (10)

function loadController(time) {
    const globals = baseGlobals(time);
    const requireMap = {
        'tools.profiler': {registerClass: () => {}},
        supportList: {},
        powerSpec: loadPowerSpec(globals),
        cpuSpread: {observerIssueDue: () => true},
    };
    const loaded = loadSource('default/modules/module.observerController.js', requireMap, globals);
    loaded.sandbox.MY_ROOMS = [HOME];
    return loaded;
}

function runObserver(effects) {
    const time = 100000;
    const {exports: ObserverControl, sandbox} = loadController(time);
    const observed = [];
    const observer = {
        effects: effects || [],
        observeRoom: (name) => {
            observed.push(name);
            return 0;
        },
        operationPlanner: () => {},
    };
    const room = {name: HOME, observer, memory: {}};
    sandbox.Game.rooms[HOME] = room;
    sandbox.Memory.claimTarget = {room: FAR_CLAIM};
    new ObserverControl().run(room);
    return observed;
}

test('observer issues an out-of-range target while OPERATE_OBSERVER is live', () => {
    const observed = runObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 200}]);
    assert.deepStrictEqual(observed, [FAR_CLAIM]);
});

test('observer rejects the same out-of-range target without the effect', () => {
    const observed = runObserver([]);
    assert.ok(observed.indexOf(FAR_CLAIM) === -1, 'out-of-range claim target must not be observed');
});

test('observer rejects the out-of-range target once the effect has expired', () => {
    const observed = runObserver([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 0}]);
    assert.ok(observed.indexOf(FAR_CLAIM) === -1, 'expired effect must not lift the range limit');
});

test('background sweep reaches distant intel only under unlimited range', () => {
    const time = 100000;
    const {exports: ObserverControl, sandbox} = loadController(time);
    sandbox.Game.rooms[HOME] = {name: HOME, observer: {effects: []}, memory: {}};
    sandbox.INTEL['E40S5'] = {name: 'E40S5', lastObservation: 1};
    const control = new ObserverControl();
    const state = control.getState();
    assert.strictEqual(control.findOldestIntelTarget(HOME, time, state, true), 'E40S5');
    delete state.oldestPick;
    delete state.lastEmptySweep[HOME];
    assert.strictEqual(control.findOldestIntelTarget(HOME, time, state, false), null);
});

// ----------------------------------------------------------------- runner

let failed = 0;
for (const t of tests) {
    try {
        t.fn();
        console.log('ok   - ' + t.name);
    } catch (e) {
        failed++;
        console.log('FAIL - ' + t.name);
        console.log('       ' + (e && e.message));
    }
}
console.log(tests.length - failed + '/' + tests.length + ' operateObserver tests passed');
if (failed) process.exitCode = 1;
