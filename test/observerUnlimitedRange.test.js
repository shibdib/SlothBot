/*
 * Regression test: PWR_OPERATE_OBSERVER lifts the observer range limit while
 * the effect is live. Loads the real modules in vm sandboxes with stubbed
 * globals. Run with: node --test test/
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');

const PWR = {};
[
    'PWR_GENERATE_OPS', 'PWR_REGEN_SOURCE', 'PWR_OPERATE_SPAWN', 'PWR_OPERATE_POWER',
    'PWR_OPERATE_EXTENSION', 'PWR_OPERATE_TOWER', 'PWR_FORTIFY', 'PWR_OPERATE_LAB',
    'PWR_OPERATE_TERMINAL', 'PWR_OPERATE_FACTORY', 'PWR_OPERATE_STORAGE',
    'PWR_REGEN_MINERAL', 'PWR_OPERATE_OBSERVER',
].forEach((name, i) => {
    PWR[name] = i + 1;
});

function baseGlobals(overrides) {
    const powerInfo = {};
    powerInfo[PWR.PWR_OPERATE_OBSERVER] = {ops: 10, range: 10};
    return Object.assign({
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_FULL: -8,
        RESOURCE_OPS: 'ops',
        RESOURCE_ENERGY: 'energy',
        RESOURCE_POWER: 'power',
        CREEP_LIFE_TIME: 1500,
        OBSERVER_RANGE: 10,
        POWER_INFO: powerInfo,
        INTEL: {},
        MY_ROOMS: [],
        Memory: {},
        Game: {
            time: 1000,
            cpu: {getUsed: () => 0, tickLimit: 500, limit: 20},
            rooms: {},
            creeps: {},
            powerCreeps: {},
            map: {getRoomLinearDistance: () => 1, describeExits: () => ({})},
        },
        roomStatus: () => 'normal',
        log: {a() {}, i() {}},
    }, PWR, overrides);
}

// Loads one module in a fresh context. 'powerSpec' is loaded for real;
// every other require must be listed in stubs.
function load(relPath, globals, stubs) {
    const sandbox = Object.assign({console}, globals);
    sandbox.global = sandbox;
    sandbox.module = {exports: {}};
    sandbox.exports = sandbox.module.exports;
    sandbox.require = (name) => {
        if (name === 'powerSpec') return load('default/modules/powerSpec.js', globals, stubs);
        if (stubs && Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
        throw new Error(`unexpected require in ${relPath}: ${name}`);
    };
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(ROOT, relPath), 'utf8'), sandbox, {filename: relPath});
    return sandbox.module.exports;
}

test('observerUnlimitedRange reads only the live PWR_OPERATE_OBSERVER effect', () => {
    const powerSpec = load('default/modules/powerSpec.js', baseGlobals({}));
    assert.strictEqual(powerSpec.observerUnlimitedRange({effects: [{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 5}]}), true);
    assert.strictEqual(powerSpec.observerUnlimitedRange({effects: []}), false);
    assert.strictEqual(powerSpec.observerUnlimitedRange({effects: [{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 0}]}), false);
    assert.strictEqual(powerSpec.observerUnlimitedRange({}), false);
    assert.strictEqual(powerSpec.observerUnlimitedRange(undefined), false);
});

function runObserverOnce(effects) {
    const observed = [];
    const observer = {
        effects,
        observeRoom(name) {
            observed.push(name);
        },
    };
    const room = {name: 'E1N1', observer};
    const game = {
        time: 1000,
        cpu: {getUsed: () => 0, tickLimit: 500, limit: 20},
        rooms: {E1N1: room},
        creeps: {},
        powerCreeps: {},
        map: {getRoomLinearDistance: () => 1, describeExits: () => ({})},
    };
    const ObserverControl = load('default/modules/module.observerController.js', baseGlobals({
        Game: game,
        Memory: {claimTarget: {room: 'E20N20'}},
        MY_ROOMS: ['E1N1'],
        INTEL: {E20N20: {name: 'E20N20'}},
    }), {
        'tools.profiler': {registerClass() {}},
        supportList: {},
        cpuSpread: {observerIssueDue: () => true},
    });
    new ObserverControl().run(room);
    return observed;
}

test('observer selects an out-of-range strategic target only while the effect is live', () => {
    const withEffect = runObserverOnce([{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 50}]);
    assert.strictEqual(withEffect[0], 'E20N20');

    const withoutEffect = runObserverOnce([]);
    assert.ok(!withoutEffect.includes('E20N20'));
});

function observerCreep(opts) {
    const uses = [];
    const observer = {effects: opts.effects || [], safeIsMy: () => true};
    return {
        uses,
        room: {name: 'E1N1', observer},
        powers: opts.powers,
        ops: opts.ops == null ? 100 : opts.ops,
        say() {},
        usePower(power, target) {
            uses.push({power, target});
            return opts.result == null ? 0 : opts.result;
        },
    };
}

function loadOperator() {
    return load('default/roles/powerRole.operator.js', baseGlobals({}), {
        powerPlan: {threatDefense: () => false},
    });
}

test('operator casts PWR_OPERATE_OBSERVER on its room observer when eligible', () => {
    const role = loadOperator();
    const creep = observerCreep({powers: {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 0}}});
    assert.strictEqual(role.castObserverEffect(creep), true);
    assert.strictEqual(creep.uses.length, 1);
    assert.strictEqual(creep.uses[0].power, PWR.PWR_OPERATE_OBSERVER);
    assert.strictEqual(creep.uses[0].target, creep.room.observer);
});

test('operator does not cast without the power, cooldown, ops, or while the effect is live', () => {
    const role = loadOperator();
    const noPower = observerCreep({powers: {}});
    assert.strictEqual(role.castObserverEffect(noPower), false);
    assert.strictEqual(noPower.uses.length, 0);

    const cooling = observerCreep({powers: {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 5}}});
    assert.strictEqual(role.castObserverEffect(cooling), false);
    assert.strictEqual(cooling.uses.length, 0);

    const broke = observerCreep({powers: {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 0}}, ops: 5});
    assert.strictEqual(role.castObserverEffect(broke), false);
    assert.strictEqual(broke.uses.length, 0);

    const active = observerCreep({
        powers: {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 0}},
        effects: [{effect: PWR.PWR_OPERATE_OBSERVER, ticksRemaining: 50}],
    });
    assert.strictEqual(role.castObserverEffect(active), false);
    assert.strictEqual(active.uses.length, 0);
});

test('operator does not travel for the observer cast when out of range', () => {
    const role = loadOperator();
    const creep = observerCreep({
        powers: {[PWR.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: 0}},
        result: -9,
    });
    assert.strictEqual(role.castObserverEffect(creep), false);
    assert.strictEqual(creep.uses.length, 1);
});
