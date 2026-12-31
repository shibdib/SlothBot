'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const repoRoot = path.join(__dirname, '..');

function makeEnv() {
    const powerValues = [
        'generateOps', 'regenSource', 'operateSpawn', 'operatePower', 'operateExtension',
        'operateTower', 'fortify', 'operateObserver', 'operateLab', 'operateTerminal',
        'regenMineral', 'operateFactory', 'operateStorage'
    ];
    const powerInfo = {};
    for (const v of powerValues) powerInfo[v] = {ops: 10, range: 10, level: [0, 1, 2, 3, 4, 5, 6]};
    const lodashStub = {
        size: function (obj) { return obj ? Object.keys(obj).length : 0; },
        sum: function (obj, iteratee) {
            if (!obj) return 0;
            const vals = Array.isArray(obj) ? obj : Object.values(obj);
            let total = 0;
            for (const v of vals) {
                if (typeof iteratee === 'function') total += iteratee(v) || 0;
                else if (typeof iteratee === 'string') total += (v && v[iteratee]) || 0;
                else total += v || 0;
            }
            return total;
        },
        filter: function (obj, pred) {
            const vals = Array.isArray(obj) ? obj : Object.values(obj || {});
            if (typeof pred === 'function') return vals.filter(pred);
            return vals.filter(function (v) { return pred ? Object.keys(pred).every(function (k) { return v && v[k] === pred[k]; }) : true; });
        },
        min: function (obj, iteratee) {
            const vals = Array.isArray(obj) ? obj : Object.values(obj || {});
            if (!vals.length) return undefined;
            let best = vals[0];
            for (const v of vals) {
                const bv = typeof iteratee === 'function' ? iteratee(best) : iteratee ? best[iteratee] : best;
                const vv = typeof iteratee === 'function' ? iteratee(v) : iteratee ? v[iteratee] : v;
                if (vv < bv) best = v;
            }
            return best;
        },
        find: function (obj, pred) {
            const vals = Array.isArray(obj) ? obj : Object.values(obj || {});
            return vals.find(pred);
        },
        any: function (obj, pred) {
            const vals = Array.isArray(obj) ? obj : Object.values(obj || {});
            return vals.some(pred || Boolean);
        },
        contains: function (arr, val) { return arr ? arr.indexOf(val) !== -1 : false; }
    };
    const Game = {
        time: 1000,
        cpu: {getUsed: function () { return 0; }, limit: 20, tickLimit: 500},
        rooms: {},
        creeps: {},
        powerCreeps: {},
        gpl: {level: 100},
        map: {getRoomLinearDistance: function () { return 5; }, describeExits: function () { return {}; }}
    };
    const Memory = {};
    const INTEL = {};
    const sandbox = {
        console: console,
        Game: Game,
        Memory: Memory,
        INTEL: INTEL,
        MY_ROOMS: ['E10S10'],
        OBSERVER_RANGE: 10,
        CREEP_LIFE_TIME: 1500,
        PWR_GENERATE_OPS: 'generateOps',
        PWR_REGEN_SOURCE: 'regenSource',
        PWR_OPERATE_SPAWN: 'operateSpawn',
        PWR_OPERATE_POWER: 'operatePower',
        PWR_OPERATE_EXTENSION: 'operateExtension',
        PWR_OPERATE_TOWER: 'operateTower',
        PWR_FORTIFY: 'fortify',
        PWR_OPERATE_OBSERVER: 'operateObserver',
        PWR_OPERATE_LAB: 'operateLab',
        PWR_OPERATE_TERMINAL: 'operateTerminal',
        PWR_REGEN_MINERAL: 'regenMineral',
        PWR_OPERATE_FACTORY: 'operateFactory',
        PWR_OPERATE_STORAGE: 'operateStorage',
        POWER_INFO: powerInfo,
        RESOURCE_OPS: 'ops',
        RESOURCE_ENERGY: 'energy',
        RESOURCE_POWER: 'power',
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_FULL: -8,
        ATTACK: 'attack',
        RANGED_ATTACK: 'rangedAttack',
        WORK: 'work',
        STRUCTURE_TOWER: 'tower',
        STRUCTURE_SPAWN: 'spawn',
        STRUCTURE_POWER_SPAWN: 'powerSpawn',
        _: lodashStub,
        log: {a: function () {}, i: function () {}, log: function () {}},
        roomStatus: function () { return 'open'; },
        getIntelIndexes: function () {
            return {
                requestingSupport: new Set(), threats: new Set(), invaderCores: new Set(),
                power: new Set(), commodity: new Set(), activeRemotes: new Set(),
                byOwner: {}, claimCandidates: []
            };
        }
    };
    sandbox.global = sandbox;
    sandbox.globalThis = sandbox;
    const powerPlanStub = {
        shouldDepositOps: function () { return false; },
        opsDepositAmount: function () { return 0; },
        shouldGenerateOps: function () { return false; },
        threatDefense: function () { return false; },
        operateTowerFires: function () { return false; },
        operateSpawnFires: function () { return true; },
        operatePowerFires: function () { return false; },
        operatorHoldsRampart: function () { return false; },
        opsWithdrawAmount: function () { return 0; },
        operateStorageFires: function () { return false; },
        operateTerminalFires: function () { return false; },
        operateFactoryFires: function () { return false; },
        operateLabFires: function () { return false; }
    };
    let powerSpecExports = null;
    function universalRequire(name) {
        if (name === 'powerSpec') return powerSpecExports;
        if (name === 'powerPlan') return powerPlanStub;
        if (name === 'cpuSpread') return {observerIssueDue: function () { return true; }};
        if (name === 'tools.profiler') return {registerClass: function () {}};
        if (name === 'supportList') return {};
        if (name === 'module.colonyProfile') return {isLaunchRoom: function () { return false; }};
        if (name === 'module.homeDefense') return {waveIsLowRisk: function () { return false; }};
        if (name === 'module.season') return {};
        if (name === 'termKeep') return {warehouseAmount: function () { return 0; }};
        return {};
    }
    sandbox.require = universalRequire;
    const ctx = vm.createContext(sandbox);
    function loadModule(relPath) {
        const file = path.join(repoRoot, relPath);
        const code = fs.readFileSync(file, 'utf8');
        const mod = {exports: {}};
        const wrapped = '(function(module, exports, require){\n' + code + '\n})';
        const fn = vm.runInContext(wrapped, ctx, {filename: file});
        fn(mod, mod.exports, universalRequire);
        return mod.exports;
    }
    powerSpecExports = loadModule('default/modules/powerSpec.js');
    const operator = loadModule('default/roles/powerRole.operator.js');
    const ObserverControl = loadModule('default/modules/module.observerController.js');
    return {sandbox: sandbox, Game: Game, Memory: Memory, INTEL: INTEL, powerSpec: powerSpecExports, operator: operator, ObserverControl: ObserverControl};
}

function makeCastCreep(effects, powers) {
    const observer = {
        effects: effects,
        safeIsMy: function () { return true; },
        pos: {x: 25, y: 25}
    };
    const room = {name: 'E10S10', observer: observer, hostileCreeps: [], controller: {my: true}};
    const calls = [];
    const creep = {
        name: 'Op1', id: 'op1', my: true, level: 5, ops: 100,
        powers: powers || {operateObserver: {level: 1, cooldown: 0}},
        room: room,
        store: {ops: 0, getCapacity: function () { return 100; }, getFreeCapacity: function () { return 100; }},
        usePower: function (power, target) { calls.push({power: power, target: target}); return 0; },
        say: function () {},
        hits: 1000, hitsMax: 1000
    };
    return {creep: creep, observer: observer, room: room, calls: calls};
}

const tests = [];
function test(name, fn) { tests.push([name, fn]); }

test('powerSpec observerUnlimitedRange respects ticksRemaining', function () {
    const env = makeEnv();
    assert.strictEqual(env.powerSpec.observerUnlimitedRange({effects: [{effect: 'operateObserver', ticksRemaining: 50}]}), true);
    assert.strictEqual(env.powerSpec.observerUnlimitedRange({effects: [{effect: 'operateObserver', ticksRemaining: 0}]}), false);
    assert.strictEqual(env.powerSpec.observerUnlimitedRange({effects: []}), false);
    assert.strictEqual(env.powerSpec.observerUnlimitedRange(null), false);
    assert.strictEqual(env.powerSpec.observerUnlimitedRange({effects: [{effect: 'operateObserver'}]}), true);
});

test('operator casts OPERATE_OBSERVER on its room observer when eligible', function () {
    const env = makeEnv();
    const made = makeCastCreep([]);
    assert.strictEqual(env.operator.castObserverEffect(made.creep), true);
    assert.strictEqual(made.calls.length, 1);
    assert.strictEqual(made.calls[0].power, 'operateObserver');
    assert.strictEqual(made.calls[0].target, made.observer);
});

test('operator recasts OPERATE_OBSERVER after the effect expires', function () {
    const env = makeEnv();
    const made = makeCastCreep([{effect: 'operateObserver', ticksRemaining: 0}]);
    assert.strictEqual(env.operator.castObserverEffect(made.creep), true);
    assert.strictEqual(made.calls.length, 1);
});

test('operator does not cast OPERATE_OBSERVER when active or without the power', function () {
    const env = makeEnv();
    const active = makeCastCreep([{effect: 'operateObserver', ticksRemaining: 50}]);
    assert.strictEqual(env.operator.castObserverEffect(active.creep), false);
    assert.strictEqual(active.calls.length, 0);
    const noPower = makeCastCreep([], {});
    assert.strictEqual(env.operator.castObserverEffect(noPower.creep), false);
    assert.strictEqual(noPower.calls.length, 0);
});

test('lab operator plan includes OPERATE_OBSERVER at max level 1', function () {
    const env = makeEnv();
    let upgraded = null;
    const creep = {
        name: 'LabOp', id: 'lab1', my: true, level: 10, ops: 100,
        memory: {specialty: 'lab'},
        powers: {
            generateOps: {level: 5},
            operateLab: {level: 5},
            operateTower: {level: 1},
            operateExtension: {level: 4},
            operateTerminal: {level: 5},
            operateSpawn: {level: 4}
        },
        room: {name: 'E10S10', memory: {}, controller: {my: true}},
        upgrade: function (power) { upgraded = power; return 0; }
    };
    env.Game.powerCreeps = {LabOp: creep};
    env.operator.upgradePowers(creep);
    assert.strictEqual(upgraded, 'operateObserver');
});

test('factory operator plan includes OPERATE_OBSERVER at max level 1', function () {
    const env = makeEnv();
    let upgraded = null;
    const creep = {
        name: 'FactoryOp', id: 'factory1', my: true, level: 10, ops: 100,
        memory: {specialty: 'factory', factoryLevel: 5},
        powers: {
            generateOps: {level: 5},
            operateFactory: {level: 5},
            operateTower: {level: 1},
            operateTerminal: {level: 5},
            operateExtension: {level: 4},
            operateStorage: {level: 5}
        },
        room: {name: 'E10S10', memory: {}, controller: {my: true}},
        upgrade: function (power) { upgraded = power; return 0; }
    };
    env.Game.powerCreeps = {FactoryOp: creep};
    env.operator.upgradePowers(creep);
    assert.strictEqual(upgraded, 'operateObserver');
});

test('observer controller throttle bypass allows out-of-range claim while effect is live', function () {
    const env = makeEnv();
    const home = 'E10S10';
    const target = 'E25S10';
    const calls = [];
    const observer = {effects: [{effect: 'operateObserver', ticksRemaining: 100}], observeRoom: function (r) { calls.push(r); }};
    const homeRoom = {name: home, observer: observer, memory: {}, controller: {my: true, level: 8}};
    env.Game.rooms[home] = homeRoom;
    env.Game.time = 1000;
    env.Memory.claimTarget = {room: target};
    env.INTEL[target] = {name: target, lastObservation: 0};
    env.Memory.observerState = {observedRooms: {}, manualIssued: {}, lastRun: {}, lastEmptySweep: {}, observeAttempts: {}, recentlyObserved: {}};
    env.Memory.observerState.lastRun[home] = 1000;
    const ctrl = new env.ObserverControl();
    ctrl.run(homeRoom);
    assert.deepStrictEqual(calls, [target]);
});

test('observer controller manual target out of range is handled while effect is live', function () {
    const env = makeEnv();
    const home = 'E10S10';
    const target = 'E25S10';
    const calls = [];
    const observer = {effects: [{effect: 'operateObserver', ticksRemaining: 100}], observeRoom: function (r) { calls.push(r); }};
    const homeRoom = {name: home, observer: observer, memory: {}, controller: {my: true, level: 8}};
    env.Game.rooms[home] = homeRoom;
    env.Game.time = 1000;
    env.Memory.observeRoom = target;
    env.INTEL[target] = {name: target, lastObservation: 1000};
    const ctrl = new env.ObserverControl();
    ctrl.run(homeRoom);
    assert.deepStrictEqual(calls, [target]);
});

test('observer controller getReachableStrategic resolves live effect when unlimitedRange omitted', function () {
    const env = makeEnv();
    const home = 'E10S10';
    const target = 'E25S10';
    const observer = {effects: [{effect: 'operateObserver', ticksRemaining: 100}], observeRoom: function () {}};
    const homeRoom = {name: home, observer: observer, memory: {}, controller: {my: true, level: 8}};
    env.Game.rooms[home] = homeRoom;
    env.Game.time = 1000;
    env.Memory.claimTarget = {room: target};
    env.INTEL[target] = {name: target, lastObservation: 1000};
    const ctrl = new env.ObserverControl();
    const state = ctrl.getState();
    const reachable = ctrl.getReachableStrategic(home, 1000, state);
    assert.ok(reachable.indexOf(target) !== -1, 'expected out-of-range target in reachable list, got ' + reachable.join(','));
});

test('observer controller findOldestIntelTarget resolves live effect when unlimitedRange omitted', function () {
    const env = makeEnv();
    const home = 'E10S10';
    const target = 'E25S10';
    const observer = {effects: [{effect: 'operateObserver', ticksRemaining: 100}], observeRoom: function () {}};
    const homeRoom = {name: home, observer: observer, memory: {}, controller: {my: true, level: 8}};
    env.Game.rooms[home] = homeRoom;
    env.Game.time = 10000;
    env.INTEL[target] = {name: target, lastObservation: 0};
    const ctrl = new env.ObserverControl();
    const state = ctrl.getState();
    const pick = ctrl.findOldestIntelTarget(home, 10000, state);
    assert.strictEqual(pick, target);
});

test('named source files reference PWR_OPERATE_OBSERVER in code', function () {
    const operatorCode = fs.readFileSync(path.join(repoRoot, 'default/roles/powerRole.operator.js'), 'utf8');
    const observerCode = fs.readFileSync(path.join(repoRoot, 'default/modules/module.observerController.js'), 'utf8');
    assert.ok(operatorCode.indexOf('PWR_OPERATE_OBSERVER') !== -1, 'operator must reference PWR_OPERATE_OBSERVER');
    assert.ok(observerCode.indexOf('PWR_OPERATE_OBSERVER') !== -1, 'observer controller must reference PWR_OPERATE_OBSERVER');
    assert.ok(/effect\.effect === PWR_OPERATE_OBSERVER|effect\.power === PWR_OPERATE_OBSERVER|observerUnlimitedRange\(/.test(observerCode));
});

if (typeof describe === 'function' && typeof it === 'function') {
    describe('PWR_OPERATE_OBSERVER regression', function () {
        for (const entry of tests) {
            it(entry[0], entry[1]);
        }
    });
} else {
    let failures = 0;
    for (const entry of tests) {
        try {
            entry[1]();
            console.log('ok - ' + entry[0]);
        } catch (e) {
            failures++;
            console.error('FAIL - ' + entry[0]);
            console.error(e && e.stack || e);
        }
    }
    if (failures) {
        process.exitCode = 1;
    } else {
        console.log('operateObserver regression: all ' + tests.length + ' tests passed');
    }
}
