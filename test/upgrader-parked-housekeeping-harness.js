/*
 * Regression: a parked upgrader on a normal tick must not run housekeeping
 * (shouldRetire / tryToBoost) before its controller work. Housekeeping still
 * runs on RETIRE_INTERVAL ticks, for low TTL, and for a never-boosted body.
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROLE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.upgrader.js');
const ROLE_SRC = fs.readFileSync(ROLE_FILE, 'utf8');
const NAME = 'upg-parked';

class RoomPos {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName || 'W1N1';
    }
    getRangeTo(target) {
        const p = target.pos || target;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
    isNearTo(target) {
        return this.getRangeTo(target) <= 1;
    }
    isEqualTo(target) {
        const p = target.pos || target;
        return this.x === p.x && this.y === p.y;
    }
    checkForCreep() { return null; }
    checkForWall() { return false; }
    checkForObstacleStructure() { return false; }
}

// Mirrors nameHash() in role.upgrader.js so the test can avoid the re-check tick.
function nameHash(n) {
    let h = 0;
    for (let i = 0; i < n.length; i++) h = (h + n.charCodeAt(i) * (i + 1)) | 0;
    return h >>> 0;
}

function timeWhere(name, onIntervalTick) {
    let t = 1001;
    while ((t % 10 === 0) !== onIntervalTick || (t + nameHash(name)) % 100 === 0) t++;
    return t;
}

const NORMAL_TIME = timeWhere(NAME, false);
const INTERVAL_TIME = timeWhere(NAME, true);

function makeCreep(opts) {
    return {
        id: opts.id,
        name: opts.name,
        spawning: false,
        ticksToLive: opts.ttl === undefined ? 1000 : opts.ttl,
        pos: new RoomPos(opts.x, opts.y),
        store: {energy: opts.energy || 0, getFreeCapacity: () => 50},
        memory: Object.assign({role: 'upgrader', other: {}}, opts.memory),
        work: opts.work,
        calls: {tryToBoost: 0, upgradeController: 0, recycleCreep: 0},
        getActiveBodyparts(type) {
            return type === 'work' ? this.work : (type === 'move' ? 1 : 0);
        },
        hasActiveBodyparts(type) {
            return this.getActiveBodyparts(type) > 0;
        },
        tryToBoost() {
            this.calls.tryToBoost++;
            return false;
        },
        upgradeController() {
            this.calls.upgradeController++;
            return 0;
        },
        recycleCreep() {
            this.calls.recycleCreep++;
        },
        suicide() {},
        idleFor() {},
        shibMove() {},
        build() { return 0; },
        withdraw() { return 0; },
        harvest() { return 0; },
        transfer() { return 0; },
    };
}

function runRole(time, creep, others) {
    const container = {
        id: 'cont',
        pos: new RoomPos(25, 23),
        store: {energy: 500},
    };
    const room = {
        name: 'W1N1',
        controller: {id: 'ctrl', pos: new RoomPos(25, 25), level: 6},
        memory: {},
        myCreeps: [creep].concat(others),
        energyInfo: {},
        energyCapacityAvailable: 800,
        energyAvailable: 800,
        rawEnergy: 0,
        sources: [],
        _container: container,
    };
    creep.room = room;

    const modules = {
        'tools.profiler': {registerClass() {}, registerObject() {}},
        bodyEconomic: {
            planUpgraderNeed: () => ({count: 1, maxWork: 8}),
            funnelSpendHeld: () => false,
            bootstrapEconomy: () => false,
            bootstrapExtensionSitesQueued: () => false,
        },
        bodyHelpers: {
            liveControllerLink: () => null,
            roomExpectsUpgradePad: () => false,
        },
        planUtils: {
            pickLinkUpgradeStand: () => null,
            pickContainerUpgradeStand: () => null,
            linkUpgradeStandPenalty: () => 0,
        },
        pathUtils: {clearTrailerTowState() {}},
    };

    const sandbox = {
        module: {exports: {}},
        require(name) {
            if (!(name in modules)) throw new Error('unexpected require: ' + name);
            return modules[name];
        },
        console: {log() {}, error() {}},
        Game: {time, rooms: {}, creeps: {}},
        Memory: {},
        RoomPosition: RoomPos,
        STRUCTURE_EXTENSION: 'extension',
        RESOURCE_ENERGY: 'energy',
        MOVE: 'move',
        WORK: 'work',
        CARRY: 'carry',
        OK: 0,
        ERR_NOT_ENOUGH_RESOURCES: -6,
        ERR_NOT_IN_RANGE: -9,
        resolveControllerContainer: (r) => r._container || null,
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(ROLE_SRC, sandbox, {filename: ROLE_FILE});
    const RoleUpgrader = sandbox.module.exports;

    new RoleUpgrader(creep);
    return creep.calls;
}

// 1. Normal tick, parked, already boosted: controller work only, no housekeeping.
{
    const creep = makeCreep({
        id: 'p1', name: NAME, x: 25, y: 22, work: 8, energy: 50,
        memory: {inPosition: true, boostAttempt: true},
    });
    const calls = runRole(NORMAL_TIME, creep, []);
    assert.strictEqual(calls.upgradeController, 1, 'parked upgrader upgrades on a normal tick');
    assert.strictEqual(calls.tryToBoost, 0, 'no boost check on a normal parked tick');
}

// 2. Interval tick: shouldRetire still runs, and a surplus cull still recycles.
{
    const big = makeCreep({
        id: 'big', name: 'upg-big', x: 30, y: 30, work: 8,
        memory: {boostAttempt: true},
    });
    const leftover = makeCreep({
        id: 'p2', name: NAME, x: 25, y: 22, work: 2, energy: 50,
        memory: {inPosition: true, boostAttempt: true},
    });
    const calls = runRole(INTERVAL_TIME, leftover, [big]);
    assert.strictEqual(calls.recycleCreep, 1, 'surplus cull recycles on an interval tick');
    assert.strictEqual(calls.tryToBoost, 0, 'boost check does not cull a boosted body');
    assert.strictEqual(calls.upgradeController, 0, 'a culled creep does not upgrade');
}

// 3. Never-boosted body still reaches tryToBoost once on a normal tick.
{
    const creep = makeCreep({
        id: 'p3', name: NAME, x: 25, y: 22, work: 8, energy: 50,
        memory: {inPosition: true},
    });
    const calls = runRole(NORMAL_TIME, creep, []);
    assert.strictEqual(calls.tryToBoost, 1, 'never-boosted body reaches tryToBoost once');
    assert.strictEqual(calls.upgradeController, 1, 'never-boosted body still upgrades');
}

console.log('upgrader parked housekeeping harness: all passed');
