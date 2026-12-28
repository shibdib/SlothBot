/*
 * Global queue index: across 26 rooms with N global drone entries,
 * considerGlobalEntry runs once per entry per tick (not 26*N), even
 * when getQueue is called twice per room in one tick.
 *
 * The internal considerGlobalEntry call in collectGlobalOperations
 * cannot be intercepted through exports, so it is counted via
 * room.routeDistance, which its drone support check calls with the
 * entry destination. resolvePendingAssignments is warmed up first
 * and the counter reset, separating its routeDistance uses.
 * Loads the real spawnOperations.js. No Screeps VM.
 * Run: node test/spawn-global-index-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

let routeCalls = 0;
let routeByRoomTarget = {};

function matches(obj, matcher) {
    if (!obj) return false;
    if (typeof matcher === 'function') return !!matcher(obj);
    if (matcher && typeof matcher === 'object') {
        for (const k in matcher) if (obj[k] !== matcher[k]) return false;
        return true;
    }
    return obj === matcher;
}

const stubs = {
    'module.bodyGenerator': class {
        constructor(level, role) {
            this.role = role;
        }
        generateBody() {
            return {body: [global.MOVE], info: {}};
        }
    },
    'module.boostClaim': {countsAsForming: () => false},
    'module.colonyProfile': {getColonyRole: () => 'core'},
    pathRoute: {
        estimateClaimRouteTicks: (d) => (d || 0) * 50,
        routeDistance: () => Infinity,
    },
    hcReadiness: {
        isLiveAuxReady: () => true,
        isRoomReadyForTier: () => true,
        getOpTier: () => 1,
        OP_TIER: {HARASS: 1, DENIAL: 2},
        roomMilitaryFlowSpare: () => 10,
        roomStockpileRatio: () => 1,
    },
    spawnFlow: {usableEnergyState: () => 3},
    bodySiegeBoosts: {isOptionalSiegeBoost: () => false},
    bodyHelpers: {
        roomInSpawnRecovery: () => false,
        roomSpawnStarved: () => false,
        roomStorageCanFillSpawns: () => false,
        isRecoverySpawnRole: () => false,
        roomHasStableWorkingSet: () => true,
        supportOriginOk: () => true,
        eachLiveCreep: () => {},
    },
    hcUtils: {
        scoreOriginMinLevel: () => 5,
        empireDistance: () => 5,
        empirePriority: (range) => range,
    },
    termKeep: {warehouseAmount: () => 999999},
    offensiveGate: {
        isShortOpRequest: () => false,
        committedAttackOrigin: () => false,
        recordShortOpWait: () => false,
        isOffensiveRequest: () => false,
        roomBlocked: () => false,
        offensiveSpawnBusy: () => 0,
        SPREAD_PENALTY: 5,
    },
    opSourceHysteresis: {
        betterSourceHoldReady: () => false,
        isMeaningfullyBetterSource: () => false,
    },
    spawnCounts: {
        getCreepCount: () => 0,
        creepExpiringSoon: () => false,
        invalidateCreepCountCache: () => {},
        notePendingSpawn: () => {},
    },
    'prototype.creep': {roleNamePrefix: (role) => role},
};

Module.prototype.require = function (id) {
    if (id === 'spawnOperations') {
        return origRequire.call(this, path.join(ROOT, 'default/modules/spawning/spawnOperations.js'));
    }
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global._ = {
    defaults(obj, defs) {
        for (const k in defs) if (obj[k] === undefined) obj[k] = defs[k];
        return obj;
    },
    size(o) {
        if (!o) return 0;
        return Array.isArray(o) ? o.length : Object.keys(o).length;
    },
    capitalize(s) {
        s = String(s);
        return s.charAt(0).toUpperCase() + s.slice(1);
    },
    filter(collection, fn) {
        if (!collection) return [];
        const arr = Array.isArray(collection) ? collection : Object.values(collection);
        return arr.filter((v) => matches(v, fn));
    },
    map(collection, fn) {
        if (!collection) return [];
        const arr = Array.isArray(collection) ? collection : Object.values(collection);
        return arr.map(fn);
    },
    find(collection, fn) {
        if (!collection) return undefined;
        const arr = Array.isArray(collection) ? collection : Object.values(collection);
        return arr.find((v) => matches(v, fn));
    },
    sortBy(collection, fn) {
        if (!collection) return [];
        const arr = (Array.isArray(collection) ? collection : Object.values(collection)).slice();
        arr.sort((a, b) => {
            const av = typeof fn === 'function' ? fn(a) : a[fn];
            const bv = typeof fn === 'function' ? fn(b) : b[fn];
            return av < bv ? -1 : av > bv ? 1 : 0;
        });
        return arr;
    },
    sum(collection, fn) {
        if (!collection) return 0;
        const arr = Array.isArray(collection) ? collection : Object.values(collection);
        return arr.reduce((s, v) => s + (typeof fn === 'function' ? fn(v) : v || 0), 0);
    },
    includes(collection, value) {
        if (!collection) return false;
        return Array.isArray(collection) ? collection.indexOf(value) >= 0 : value in collection;
    },
    contains(collection, value) {
        return global._.includes(collection, value);
    },
    any(collection, fn) {
        if (!collection) return false;
        const arr = Array.isArray(collection) ? collection : Object.values(collection);
        return arr.some((v) => matches(v, fn));
    },
    some(collection, fn) {
        return global._.any(collection, fn);
    },
    each(collection, fn) {
        if (!collection) return;
        const arr = Array.isArray(collection) ? collection : Object.values(collection);
        arr.forEach(fn);
    },
    forEach(collection, fn) {
        global._.each(collection, fn);
    },
    keys(obj) {
        return Object.keys(obj || {});
    },
    values(obj) {
        return Object.values(obj || {});
    },
    cloneDeep(obj) {
        return obj ? JSON.parse(JSON.stringify(obj)) : obj;
    },
};
global.PRIORITIES = {priority: 1, hauler: 2, adjacentRemoteHarvester: 2.75, borderPatrol: 2, secondary: 4};
global.COMBAT_ROLES = ['attacker', 'longbow', 'longbowSquad'];
global.MOVE = 'move';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.TOUGH = 'tough';
global.WORK = 'work';
global.CARRY = 'carry';
global.CLAIM = 'claim';
global.RANGED_ATTACK = 'ranged_attack';
global.BODYPART_COST = {move: 50, heal: 250, attack: 80, tough: 10, work: 100, carry: 50, claim: 600, ranged_attack: 150};
global.UNIT_COST = (body) => (body || []).reduce((s, p) => s + (global.BODYPART_COST[p] || 50), 0);
global.Game = {time: 100, cpu: {getUsed: () => 0}, creeps: {}, rooms: {}, map: {getRoomLinearDistance: (a, b) => (a === b ? 0 : 5)}};
global.Memory = {targetRooms: {}, auxiliaryTargets: {}};
global.CREEP_QUEUES = {global: {}};
global.INTEL = {};
global.MY_ROOMS = [];
global.CONTROLLER_STRUCTURES = {spawn: {1: 1, 2: 1, 3: 1, 4: 1, 5: 1, 6: 1, 7: 2, 8: 3}};
global.STRUCTURE_SPAWN = 'spawn';
global.LAB_BOOST_MINERAL = 30;
global.BOOST_USE = {};
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.MAX_LEVEL = 8;
global.findClosestOwnedRoom = () => 5;
global.log = {a: () => {}, e: () => {}};
global.roomLink = (name) => name;
global.myRoomInSectorCheck = () => false;
global.HOLD_SECTOR = false;

const spawnOperations = require(path.join(ROOT, 'default/modules/spawning/spawnOperations.js'));
const spawnQueue = require(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(typeof spawnQueue.getQueue === 'function', 'spawnQueue.getQueue must be exported');
assert(typeof spawnOperations.collectGlobalOperations === 'function',
    'spawnOperations.collectGlobalOperations must be exported');
assert(typeof spawnOperations.resolvePendingAssignments === 'function',
    'spawnOperations.resolvePendingAssignments must be exported');

const ROOM_COUNT = 26;
const ENTRY_COUNT = 7;
const TARGETS = [];
for (let i = 0; i < ENTRY_COUNT; i++) TARGETS.push('E90S9' + i);
const targetSet = {};
for (const t of TARGETS) targetSet[t] = true;

const rooms = [];
for (let i = 0; i < ROOM_COUNT; i++) {
    const name = 'E' + (10 + i) + 'S10';
    const room = {
        name: name,
        level: 8,
        controller: {level: 8, my: true},
        memory: {},
        spawns: [],
        structures: [],
        constructionSites: [],
        sources: [],
        mineral: null,
        hostileCreeps: [],
        myCreeps: [],
        energyAvailable: 10000,
        energyCapacityAvailable: 10000,
        energyInfo: {trend: 0, flowStressed: false},
        find: () => [],
        visual: {rect() {}, text() {}},
        routeDistance: (target) => {
            if (targetSet[target]) {
                routeCalls++;
                const key = name + '|' + target;
                routeByRoomTarget[key] = (routeByRoomTarget[key] || 0) + 1;
            }
            return 5;
        },
    };
    rooms.push(room);
    Game.rooms[name] = room;
    MY_ROOMS.push(name);
}

const entries = [];
for (let i = 0; i < ENTRY_COUNT; i++) {
    const target = TARGETS[i];
    const assigned = rooms[i].name;
    entries.push({key: 'drone' + i, target: target, assigned: assigned});
    Memory.auxiliaryTargets[target] = {
        type: 'power',
        assignedRoom: assigned,
        assignedAt: 100,
        tick: 100,
        level: 8,
    };
    CREEP_QUEUES.global['drone' + i] = {
        role: 'drone',
        destination: target,
        operation: 'power',
        priority: 3,
        numberNeeded: 1,
        misc: {},
        other: {},
        tick: 100,
        time: 100,
        queuedAt: 100,
        queuedTick: 100,
        lastAsserted: 100,
        assertedAt: 100,
    };
}

function assertOncePerEntry(label) {
    assert(routeCalls === ENTRY_COUNT,
        label + ': routeDistance runs once per entry per tick, got ' + routeCalls + ' want ' + ENTRY_COUNT);
    for (const e of entries) {
        const key = e.assigned + '|' + e.target;
        assert(routeByRoomTarget[key] === 1,
            label + ': entry for ' + e.target + ' considered once by assigned room ' + e.assigned +
            ', got ' + (routeByRoomTarget[key] || 0));
        let total = 0;
        for (const k in routeByRoomTarget) {
            if (k.slice(k.indexOf('|') + 1) === e.target) total += routeByRoomTarget[k];
        }
        assert(total === 1,
            label + ': entry for ' + e.target + ' considered once in total, got ' + total);
    }
}

// (a) Through the public getQueue path, twice per room in one tick.
{
    Game.time = 100;
    spawnOperations.resolvePendingAssignments();
    routeCalls = 0;
    routeByRoomTarget = {};
    Memory.showSpawnQueue = false;
    for (let pass = 0; pass < 2; pass++) {
        for (const room of rooms) spawnQueue.getQueue(room);
    }
    assertOncePerEntry('getQueue x2 over 26 rooms');
}

// (b) Directly through collectGlobalOperations, twice per room in one tick.
{
    Game.time = 101;
    spawnOperations.resolvePendingAssignments();
    routeCalls = 0;
    routeByRoomTarget = {};
    for (let pass = 0; pass < 2; pass++) {
        for (const room of rooms) spawnOperations.collectGlobalOperations(room);
    }
    assertOncePerEntry('collectGlobalOperations x2 over 26 rooms');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn global index harness ok');
