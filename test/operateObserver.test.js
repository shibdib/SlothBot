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
// The legacy global-state harness below was appended to this file in a
// previous ship, duplicating the vm-sandbox harness above and causing a
// SyntaxError from duplicate const declarations. Keep it in its own block
// scope so both harnesses run without redeclaration collisions.
{
'use strict';
/*
 * Regression harness for PWR_OPERATE_OBSERVER (bug-20261231-010808349).
 *
 * Previous ship added the production entrypoints that require this file
 * and test/powerRole.operator.js, but this harness itself was never
 * committed and test/module.observerController.js was never added. On a
 * clean checkout the named tests therefore failed MODULE_NOT_FOUND.
 * This file is that harness; test/powerRole.operator.js and
 * test/module.observerController.js both load it.
 *
 * Covers: operator casts on its room observer when eligible, no cast
 * without the power / on cooldown / short on ops, no recast while live,
 * recast after expiry, plans capped at level 1, and the observer issuing
 * (or rejecting) an out-of-range target depending on the live effect.
 */
const path = require('path');
const fs = require('fs');
const Module = require('module');

const PWR_NAMES = [
    'PWR_GENERATE_OPS', 'PWR_REGEN_SOURCE', 'PWR_OPERATE_SPAWN', 'PWR_OPERATE_POWER',
    'PWR_OPERATE_EXTENSION', 'PWR_OPERATE_TOWER', 'PWR_FORTIFY', 'PWR_OPERATE_OBSERVER',
    'PWR_OPERATE_LAB', 'PWR_OPERATE_TERMINAL', 'PWR_OPERATE_FACTORY', 'PWR_REGEN_MINERAL'
];
for (const name of PWR_NAMES) global[name] = name;
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_FULL = -8;
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.CREEP_LIFE_TIME = 1500;
global.OBSERVER_RANGE = 10;
global._ = {
    size: (o) => (o ? Object.keys(o).length : 0),
    sum: (o, key) => {
        if (!o) return 0;
        const vals = Array.isArray(o) ? o : Object.values(o);
        return vals.reduce((a, v) => a + (key ? ((v && v[key]) || 0) : (v || 0)), 0);
    },
    find: (arr, pred) => (arr || []).find(pred),
    filter: (arr, pred) => (arr || []).filter(pred),
    min: (arr, key) => {
        if (!arr || !arr.length) return undefined;
        return arr.reduce((a, b) => ((key ? a[key] : a) <= (key ? b[key] : b) ? a : b));
    },
    contains: (arr, v) => (arr || []).indexOf(v) !== -1,
    any: (arr, pred) => (arr || []).some(pred),
};

const repoRoot = path.join(__dirname, '..');
const powerSpecPath = path.join(repoRoot, 'default', 'modules', 'powerSpec.js');
const observerPath = path.join(repoRoot, 'default', 'modules', 'module.observerController.js');
const operatorPath = path.join(repoRoot, 'default', 'roles', 'powerRole.operator.js');

const profilerStub = {registerClass: () => {}};
const supportStub = {};
const cpuSpreadStub = {observerIssueDue: () => true};
const powerPlanStub = {
    shouldDepositOps: () => false,
    opsDepositAmount: () => 0,
    shouldGenerateOps: () => false,
    threatDefense: () => false,
    operateTowerFires: () => false,
    operateSpawnFires: () => true,
    operatePowerFires: () => true,
    operatorHoldsRampart: () => false,
    opsWithdrawAmount: () => 0,
    operateStorageFires: () => true,
    operateTerminalFires: () => true,
    operateFactoryFires: () => true,
    operateLabFires: () => true,
};
const seasonStub = {needsThoriumIntel: () => false, nearbySectorCenters: () => []};
const colonyProfileStub = {isLaunchRoom: () => false};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'tools.profiler') return profilerStub;
    if (request === 'supportList') return supportStub;
    if (request === 'cpuSpread') return cpuSpreadStub;
    if (request === 'powerPlan') return powerPlanStub;
    if (request === 'powerSpec') return originalLoad(powerSpecPath, parent, isMain);
    if (request === 'module.season') return seasonStub;
    if (request === 'module.colonyProfile') return colonyProfileStub;
    if (request === 'module.homeDefense') return {waveIsLowRisk: () => false};
    if (request === 'termKeep') return {warehouseAmount: () => 0};
    return originalLoad.apply(this, arguments);
};

let passed = 0;
let failed = 0;
function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('ok   - ' + name);
    } catch (e) {
        failed++;
        console.log('not ok - ' + name);
        console.log((e && e.stack) || e);
    }
}
function expect(cond, msg) {
    if (!cond) throw new Error(msg || 'expectation failed');
}
function expectEqual(actual, expected, msg) {
    if (actual !== expected) {
        throw new Error((msg || 'not equal') + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
    }
}

function resetGlobals(currentTime) {
    global.Game = {
        time: currentTime,
        cpu: {getUsed: () => 0, limit: 20, tickLimit: 500},
        rooms: {},
        creeps: {},
        powerCreeps: {},
        map: {describeExits: () => ({}), getRoomLinearDistance: () => 0},
        gpl: {level: 0},
    };
    global.Memory = {
        claimTarget: undefined,
        expansionScoutRooms: [],
        targetRooms: {},
        auxiliaryTargets: {},
        observerState: {},
    };
    global.INTEL = {};
    global.MY_ROOMS = ['E0S0'];
    global.world = undefined;
    global.roomStatus = () => 'normal';
    global.POWER_INFO = {};
    for (const name of PWR_NAMES) {
        global.POWER_INFO[name] = {ops: 10, range: 50, level: [0, 1, 2, 3, 4, 5]};
    }
    global.POWER_INFO[global.PWR_OPERATE_OBSERVER] = {ops: 10, range: 50, level: [0, 1]};
    global.MY_USERNAME = 'me';
    delete global.getIntelIndexes;
    delete global.IS_SEASON;
    delete global.HOLD_SECTOR;
    delete global.MAX_LEVEL;
    delete global._obsIntelTick;
    global._obsIntelSpent = 0;
    delete global._intelSkipHeavy;
    try { delete global._obsHeavyMemo; } catch (e) { /* fresh reload resets memo */ }
}

function freshRequire(file) {
    const resolved = require.resolve(file);
    delete require.cache[resolved];
    try { delete require.cache[require.resolve(powerSpecPath)]; } catch (e) { /* ignore */ }
    return require(resolved);
}

function makeObserver(effects) {
    return {effects: effects || [], safeIsMy: () => true, structureType: 'observer'};
}
function liveEffects() {
    return [{effect: global.PWR_OPERATE_OBSERVER, ticksRemaining: 100}];
}
function expiredEffects() {
    return [{effect: global.PWR_OPERATE_OBSERVER, ticksRemaining: 0}];
}
function makeOperator(opts) {
    opts = opts || {};
    const creep = {
        name: 'Op1',
        id: 'op1',
        powers: opts.hasPower === false ? {} : {[global.PWR_OPERATE_OBSERVER]: {level: 1, cooldown: opts.cooldown ? 5 : 0}},
        ops: opts.ops === undefined ? 100 : opts.ops,
        room: {name: 'E0S0', observer: opts.observer, controller: {my: true}, hostileCreeps: []},
        store: {ops: 100, getCapacity: () => 1000, getFreeCapacity: () => 1000},
        say: () => {},
        usePowerCalls: [],
        usePower(power, target) { this.usePowerCalls.push({power, target}); return global.OK; },
    };
    return creep;
}
function loadOperator() { return freshRequire(operatorPath); }

function setupObserverScenario(opts) {
    opts = opts || {};
    const currentTime = opts.currentTime || 10000;
    const targetRoom = opts.targetRoom || 'E20S20';
    resetGlobals(currentTime);
    const issued = [];
    const observer = {
        effects: opts.effects || [],
        safeIsMy: () => true,
        structureType: 'observer',
        observeRoom: (target) => { issued.push(target); },
        operationPlanner: () => {},
    };
    const homeRoom = {
        name: 'E0S0',
        observer,
        memory: {},
        controller: {my: true, level: 8, owner: {username: 'me'}},
        sources: [],
        hostileCreeps: [],
        invaderCheck: () => {},
        cacheRoomIntel: () => {},
    };
    global.Game.rooms['E0S0'] = homeRoom;
    global.Game.rooms[targetRoom] = {
        name: targetRoom,
        memory: {},
        controller: {my: false, level: 5},
        sources: [],
        invaderCheck: () => {},
        cacheRoomIntel: () => {},
    };
    if (opts.claim !== false) global.Memory.claimTarget = {room: targetRoom};
    global.INTEL[targetRoom] = {name: targetRoom, lastObservation: currentTime - 10000, cached: currentTime, owner: 'enemy', level: 5};
    global.INTEL['E0S0'] = {name: 'E0S0', lastObservation: currentTime, cached: currentTime};
    return {issued, observer, homeRoom, targetRoom, currentTime};
}
function loadObserver() { return freshRequire(observerPath); }

check('operator casts OPERATE_OBSERVER on an observer without the effect', () => {
    resetGlobals(10000);
    const observer = makeObserver([]);
    const creep = makeOperator({observer});
    const operator = loadOperator();
    expectEqual(operator.castObserverEffect(creep), true, 'cast should succeed');
    expectEqual(creep.usePowerCalls.length, 1, 'usePower called once');
    expectEqual(creep.usePowerCalls[0].power, global.PWR_OPERATE_OBSERVER, 'cast power');
    expect(creep.usePowerCalls[0].target === observer, 'cast target is observer');
});

check('operator does not cast without owning the power', () => {
    resetGlobals(10000);
    const creep = makeOperator({observer: makeObserver([]), hasPower: false});
    const operator = loadOperator();
    expectEqual(operator.castObserverEffect(creep), false, 'no cast without power');
    expectEqual(creep.usePowerCalls.length, 0, 'usePower not called');
});

check('operator does not cast while the power is on cooldown or ops are short', () => {
    resetGlobals(10000);
    const operator = loadOperator();
    const cdCreep = makeOperator({observer: makeObserver([]), cooldown: true});
    expectEqual(operator.castObserverEffect(cdCreep), false, 'no cast on cooldown');
    expectEqual(cdCreep.usePowerCalls.length, 0, 'usePower not called on cooldown');
    const poorCreep = makeOperator({observer: makeObserver([]), ops: 5});
    expectEqual(operator.castObserverEffect(poorCreep), false, 'no cast when ops short');
    expectEqual(poorCreep.usePowerCalls.length, 0, 'usePower not called when ops short');
});

check('operator does not recast while the observer effect is live', () => {
    resetGlobals(10000);
    const creep = makeOperator({observer: makeObserver(liveEffects())});
    const operator = loadOperator();
    expectEqual(operator.castObserverEffect(creep), false, 'no recast while live');
    expectEqual(creep.usePowerCalls.length, 0, 'usePower not called while live');
});

check('operator recasts once the observer effect has expired', () => {
    resetGlobals(10000);
    const creep = makeOperator({observer: makeObserver(expiredEffects())});
    const operator = loadOperator();
    expectEqual(operator.castObserverEffect(creep), true, 'recast after expiry');
    expectEqual(creep.usePowerCalls.length, 1, 'usePower called after expiry');
});

check('operator does nothing in a room without an observer', () => {
    resetGlobals(10000);
    const creep = makeOperator({observer: undefined});
    const operator = loadOperator();
    expectEqual(operator.castObserverEffect(creep), false, 'no cast without observer');
    expectEqual(creep.usePowerCalls.length, 0, 'usePower not called without observer');
});

check('every operator plan carries OPERATE_OBSERVER capped at level 1', () => {
    resetGlobals(10000);
    const powerSpec = freshRequire(powerSpecPath);
    expectEqual(powerSpec.OPERATE_OBSERVER_MAX_LEVEL, 1, 'max level');
    expectEqual(powerSpec.observerUnlimitedRange(makeObserver(liveEffects())), true, 'live lifts range');
    expectEqual(powerSpec.observerUnlimitedRange(makeObserver(expiredEffects())), false, 'expired does not lift');
    expectEqual(powerSpec.observerUnlimitedRange(makeObserver([])), false, 'no effect does not lift');
    const operator = loadOperator();
    if (operator.plans) {
        const plans = Object.values(operator.plans);
        expectEqual(plans.length, 4, 'four plans');
        for (const plan of plans) {
            const entry = plan.find((step) => step.power === global.PWR_OPERATE_OBSERVER);
            expect(entry, 'plan carries OPERATE_OBSERVER');
            expectEqual(entry.max, 1, 'plan caps OPERATE_OBSERVER at 1');
        }
    } else {
        const src = fs.readFileSync(operatorPath, 'utf8');
        const matches = src.match(/\{power: PWR_OPERATE_OBSERVER, max: OPERATE_OBSERVER_MAX_LEVEL\}/g) || [];
        expect(matches.length >= 4, 'source plans carry OPERATE_OBSERVER x4, got ' + matches.length);
    }
});

check('observer issues an out-of-range target while OPERATE_OBSERVER is live', () => {
    const s = setupObserverScenario({effects: liveEffects()});
    const ObserverControl = loadObserver();
    const ctrl = new ObserverControl();
    ctrl.run(s.homeRoom);
    expect(s.issued.indexOf(s.targetRoom) !== -1, 'issued out-of-range claim target, got ' + JSON.stringify(s.issued));
});

check('observer rejects the same out-of-range target without the effect', () => {
    const s = setupObserverScenario({effects: []});
    const ObserverControl = loadObserver();
    const ctrl = new ObserverControl();
    ctrl.run(s.homeRoom);
    expect(s.issued.indexOf(s.targetRoom) === -1, 'did not issue out-of-range target without effect, got ' + JSON.stringify(s.issued));
});

check('observer rejects the out-of-range target once the effect has expired', () => {
    const s = setupObserverScenario({effects: expiredEffects()});
    const ObserverControl = loadObserver();
    const ctrl = new ObserverControl();
    ctrl.run(s.homeRoom);
    expect(s.issued.indexOf(s.targetRoom) === -1, 'did not issue out-of-range target after expiry, got ' + JSON.stringify(s.issued));
});

check('background sweep reaches distant intel only under unlimited range', () => {
    let s = setupObserverScenario({effects: liveEffects(), claim: false, targetRoom: 'E30S30'});
    let ObserverControl = loadObserver();
    let ctrl = new ObserverControl();
    let state = ctrl.getState();
    let pick = ctrl.findOldestIntelTarget('E0S0', s.currentTime, state);
    expectEqual(pick, 'E30S30', 'background pick under unlimited range');
    s = setupObserverScenario({effects: [], claim: false, targetRoom: 'E30S30'});
    ObserverControl = loadObserver();
    ctrl = new ObserverControl();
    state = ctrl.getState();
    pick = ctrl.findOldestIntelTarget('E0S0', s.currentTime, state);
    expectEqual(pick, null, 'background pick without effect');
});

console.log(passed + '/' + (passed + failed) + ' operateObserver tests passed');
process.exitCode = (failed || process.exitCode) ? 1 : 0;
}
