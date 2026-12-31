'use strict';

// Behavioral regression test for tryOperateController. controller.upgradeBlocked
// is ticks remaining (not an absolute game tick), so a realistic value such as
// 500 at Game.time 1000000 must block the cast, and an unset value must allow it.

const assert = require('assert');
const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..');
const PLAN_PATH = path.join(root, 'default', 'modules', 'powerPlan.js');
const GOV_PATH = path.join(root, 'default', 'modules', 'module.energyGovernor.js');
const ROLE_PATH = path.join(root, 'default', 'roles', 'powerRole.operator.js');

const PWR = {
    PWR_GENERATE_OPS: 1,
    PWR_OPERATE_SPAWN: 2,
    PWR_OPERATE_TOWER: 3,
    PWR_OPERATE_STORAGE: 4,
    PWR_OPERATE_LAB: 5,
    PWR_OPERATE_EXTENSION: 6,
    PWR_OPERATE_TERMINAL: 8,
    PWR_REGEN_SOURCE: 13,
    PWR_REGEN_MINERAL: 14,
    PWR_OPERATE_POWER: 16,
    PWR_FORTIFY: 17,
    PWR_OPERATE_CONTROLLER: 18,
    PWR_OPERATE_FACTORY: 19,
};

function makeEnv(upgradeBlocked) {
    const controller = {my: true, level: 8, effects: []};
    if (upgradeBlocked !== undefined) controller.upgradeBlocked = upgradeBlocked;
    const upgrader = {
        spawning: false,
        memory: {role: 'upgrader'},
        getActiveBodyparts: () => 5,
    };
    const room = {
        name: 'W1N1',
        controller: controller,
        storage: {store: {energy: 500000}},
        spawns: [{}],
        myCreeps: [upgrader],
        hostileCreeps: [],
    };
    const calls = {usePower: [], say: 0, withdraw: 0, transfer: 0};
    const powerCreep = {
        room: room,
        powers: {[PWR.PWR_OPERATE_CONTROLLER]: {level: 1, cooldown: 0}},
        store: {
            ops: 200,
            getCapacity: () => 300,
            getFreeCapacity: () => 100,
        },
        usePower: (power, target) => {
            calls.usePower.push({power, target});
            return 0; // OK
        },
        say: () => { calls.say++; },
        withdraw: () => { calls.withdraw++; return 0; },
        transfer: () => { calls.transfer++; return 0; },
        shibMove: () => {},
    };
    return {room, controller, powerCreep, calls};
}

function runCase(upgradeBlocked) {
    const originalLoad = Module._load;
    const saved = {};
    const globalsToSet = Object.assign({}, PWR, {
        OK: 0,
        ERR_NOT_IN_RANGE: -9,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_FULL: -8,
        RESOURCE_OPS: 'ops',
        RESOURCE_ENERGY: 'energy',
        RESOURCE_POWER: 'power',
        WORK: 'work',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        POWER_INFO: {[PWR.PWR_OPERATE_CONTROLLER]: {ops: 200, range: 3, level: [20]}},
        MY_ROOMS: ['W1N1'],
        Memory: {},
    });
    const env = makeEnv(upgradeBlocked);
    globalsToSet.Game = {time: 1000000, rooms: {W1N1: env.room}};
    const hadIntel = Object.prototype.hasOwnProperty.call(global, 'INTEL');
    try {
        Object.keys(globalsToSet).forEach((k) => {
            saved[k] = {had: Object.prototype.hasOwnProperty.call(global, k), value: global[k]};
            global[k] = globalsToSet[k];
        });
        delete global.INTEL;
        Module._load = function (request) {
            if (request === 'powerSpec') {
                return {
                    SPECIALTY_ECO: 'eco',
                    SPECIALTY_LAB: 'lab',
                    SPECIALTY_FACTORY: 'factory',
                    SPECIALTY_GENERALIST: 'generalist',
                    SPAWN_READY_LEVEL: 1,
                };
            }
            if (request === 'powerPlan') return originalLoad.call(this, PLAN_PATH, ...Array.prototype.slice.call(arguments, 1));
            if (request === 'module.energyGovernor') return originalLoad.call(this, GOV_PATH, ...Array.prototype.slice.call(arguments, 1));
            if (request === 'module.colonyProfile') {
                return {
                    rawEnergyTarget: () => 100000,
                    isFunnelRoom: () => false,
                };
            }
            return originalLoad.apply(this, arguments);
        };
        delete require.cache[ROLE_PATH];
        delete require.cache[GOV_PATH];
        delete require.cache[PLAN_PATH];
        const role = require(ROLE_PATH);
        const result = role.tryOperateController(env.powerCreep);
        return {result, calls: env.calls, controller: env.controller};
    } finally {
        Module._load = originalLoad;
        Object.keys(saved).forEach((k) => {
            if (saved[k].had) global[k] = saved[k].value;
            else delete global[k];
        });
        if (hadIntel) { /* INTEL was deleted for the run and is not restored; tests do not define it */ }
        delete require.cache[ROLE_PATH];
        delete require.cache[GOV_PATH];
        delete require.cache[PLAN_PATH];
    }
}

function testUnblockedControllerCasts() {
    const out = runCase(undefined);
    assert.strictEqual(out.result, true, 'eligible room casts');
    assert.strictEqual(out.calls.usePower.length, 1, 'usePower called once');
    assert.strictEqual(out.calls.usePower[0].power, PWR.PWR_OPERATE_CONTROLLER);
    assert.strictEqual(out.calls.usePower[0].target, out.controller);
}

function testUpgradeBlockedTicksRemainingBlocksCast() {
    // Game.time is 1000000 and upgradeBlocked is 500 ticks remaining. The old
    // comparison (upgradeBlocked > Game.time) read this as not blocked.
    const out = runCase(500);
    assert.strictEqual(out.result, false, 'blocked controller does not cast');
    assert.strictEqual(out.calls.usePower.length, 0, 'no ops spent on a blocked controller');
    assert.strictEqual(out.calls.withdraw, 0, 'no ops withdrawn for a blocked controller');
}

const tests = [testUnblockedControllerCasts, testUpgradeBlockedTicksRemainingBlocksCast];

if (typeof test === 'function' && typeof expect === 'function') {
    tests.forEach((t) => test(t.name, t));
} else {
    let failed = 0;
    for (const t of tests) {
        try {
            t();
            console.log('ok - ' + t.name);
        } catch (e) {
            failed++;
            console.error('not ok - ' + t.name + ': ' + (e && e.stack || e));
        }
    }
    if (failed) process.exitCode = 1;
    else console.log('powerOperateControllerRole: ok');
}
