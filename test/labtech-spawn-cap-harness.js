/*
 * LabTech spawn cap: a LabTech is queued only where boosts are made or claimed,
 * or where a moved duty has no live colony hauler. Non-boost rooms with a live
 * hauler get none. The no-hauler fallback still plans the moved duties.
 * No Screeps VM. Run: node test/labtech-spawn-cap-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE_LAB_TECH = path.join(ROOT, 'default/roles/role.labTech.js');
const SPAWN_MISC = path.join(ROOT, 'default/modules/spawning/spawnMisc.js');
const origRequire = Module.prototype.require;

let claimLocked = false;
let queued = [];

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    'module.factoryController': {
        FACTORY_BATTERY_MAX: 100,
        BATTERY_FEED_STOCK: 0,
        shouldContinueBatteryUnpack: function () { return false; },
        shouldPackBatteries: function () { return false; },
        batteryBatchCost: function () { return 100; },
        batteryPackCost: function () { return 600; },
        factoryBatteryInboundNeed: function () { return 0; },
        compressionWarehouseSpare: function () { return 0; },
    },
    termKeep: {
        getRoomKeepAmount: function () { return 0; },
        getOperationalProtectAmount: function () { return 0; },
        getPressureProtectAmount: function () { return 0; },
        getRoomOperationalNeed: function () { return 0; },
        getRoomUpgradeBoostNeed: function () { return 0; },
        boostSet: function () { return new Set(); },
        compressedSet: function () { return new Set(); },
        warehouseAmount: function (room, res) {
            return ((room.storage && room.storage.store[res]) || 0)
                + ((room.terminal && room.terminal.store[res]) || 0);
        },
        warehouseBag: function () { return {}; },
        isCombatT3Boost: function () { return false; },
        combatExportFloor: function () { return 0; },
        combatWorkingStock: function () { return 0; },
        combatDefenseReserve: function () { return 0; },
        isCombatBufferRoom: function () { return false; },
    },
    termCache: {getCachedMyOrders: function () { return {}; }},
    'module.colonyProfile': {
        isCoreRoom: function () { return false; },
        isLaunchRoom: function () { return false; },
    },
    spawnFlow: {
        roomCanFillNuker: function () { return true; },
        roomCanAffordNukerEnergy: function () { return true; },
        nukerEnergySpare: function () { return 100000; },
        roomCanProcessPower: function () { return true; },
        noteNukerEnergyDeposit: function () {},
        towerFillFloor: function () { return 0; },
        lowestTowerUnder: function () { return null; },
        TOWER_FILL_URGENT: 0,
        roomTowerThreat: function () { return false; },
        getFlowContext: function () { return {trendOk: false}; },
        spawnEnergyState: function () { return 0; },
    },
    termTransfers: {
        allyNeedAmount: function () { return 0; },
        allyNeedFingerprint: function () { return ''; },
        shouldStageAllyEnergy: function () { return false; },
    },
    spawnHub: {
        hasLiveHubManager: function () { return false; },
        hubManagerAdjacentTo: function () { return false; },
    },
    bodyHelpers: {
        terminalEnergyFloor: function () { return 15000; },
        roomHasStableWorkingSet: function () { return false; },
        roomInSpawnRecovery: function () { return false; },
        roomSpawnStarved: function () { return false; },
    },
    'module.boostClaim': {
        claimRejectsResource: function () { return false; },
        planHaul: function (labs, roomName) {
            const none = {empty: null, mineral: null, energy: null};
            const room = (typeof Game !== 'undefined' && Game.rooms) ? Game.rooms[roomName] : null;
            const mems = room && room.memory && room.memory._structureMemory;
            if (!labs || !mems) return none;
            for (let i = 0; i < labs.length; i++) {
                const lab = labs[i];
                if (!lab) continue;
                const mem = mems[lab.id];
                if (!mem || !mem.neededBoost) continue;
                const live = (mem.requestors && mem.requestors.length)
                    || (mem.preReservedFor && mem.preReservedFor.length);
                if (!live) continue;
                const have = (lab.store && lab.store.getUsedCapacity)
                    ? (lab.store.getUsedCapacity(mem.neededBoost) || 0) : 0;
                const amount = Math.max(0, (mem.amount || 0) - have);
                if (amount > 0) {
                    return {empty: null, mineral: {id: lab.id, resource: mem.neededBoost, amount: amount}, energy: null};
                }
            }
            return none;
        },
        mineralFree: function () { return 0; },
        energyNeed: function () { return 0; },
        isLocked: function () { return claimLocked; },
        clearClaim: function () {},
        sweep: function () { return 'clear'; },
    },
    spawnState: {
        throttleReady: function () { return true; },
        miscTick: {},
        MISC_INTERVAL: 1,
    },
    spawnCounts: {
        getCreepCount: function () { return 0; },
        getBodyAbilityPower: function () { return {}; },
    },
    spawnQueue: {
        queueCreepIfNeeded: function (info) { queued.push(info); return true; },
        clearRoomRoleQueue: function () {},
        clearOpQueueRole: function () {},
    },
    militaryBudget: {},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    if (id === 'role.labTech') return origRequire.call(this, ROLE_LAB_TECH);
    return origRequire.apply(this, arguments);
};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_BATTERY = 'battery';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_CONTAINER = 'container';
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.LAB_REACTION_MINERAL = 5;
global.TERMINAL_CAPACITY = 300000;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.REACTION_AMOUNT = 5000;
global.ORDER_SELL = 'sell';
global.COMMODITIES = {};
global.BOOST_COMPONENTS = {};
global.terminalEnergyTarget = function () { return 20000; };
global.MY_ROOMS = [];
global.MAX_LEVEL = 8;
global.PRIORITIES = {
    priority: 1, high: 1, hauler: 2, borderPatrol: 2,
    mineralHarvester: 3, remoteHarvester: 4, medium: 5, secondary: 6,
};
global.Memory = {};

const objects = {};
const heaps = {};
global.roomHeap = function (name) {
    if (!heaps[name]) heaps[name] = {};
    return heaps[name];
};
global.Game = {
    time: 1000,
    cpu: {getUsed: function () { return 0; }},
    creeps: {},
    rooms: {},
    getObjectById: function (id) { return objects[id] || null; },
};
global._ = {
    min: function (list, fn) {
        let best;
        let bestV = Infinity;
        for (const x of list) {
            const v = typeof fn === 'function' ? fn(x) : x;
            if (best === undefined || v < bestV) {
                best = x;
                bestV = v;
            }
        }
        return best;
    },
};

const SpawnMisc = require(SPAWN_MISC);
const RoleLabTech = require(ROLE_LAB_TECH);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function freeOf(free, res) {
    if (free && typeof free === 'object') return res ? (free[res] || 0) : 0;
    return free || 0;
}

function makeStore(contents, free) {
    const data = Object.assign({}, contents);
    Object.defineProperty(data, 'getFreeCapacity', {
        value: function (res) { return freeOf(free, res); },
        enumerable: false,
    });
    Object.defineProperty(data, 'getUsedCapacity', {
        value: function (res) {
            if (res) return contents[res] || 0;
            return Object.keys(contents).reduce(function (n, k) {
                return n + (typeof contents[k] === 'number' ? contents[k] : 0);
            }, 0);
        },
        enumerable: false,
    });
    Object.defineProperty(data, 'getCapacity', {
        value: function () { return 50000; },
        enumerable: false,
    });
    return data;
}

function structure(id, type, contents, free) {
    const s = {id: id, structureType: type, store: makeStore(contents, free)};
    objects[id] = s;
    return s;
}

function makeRoom(name, cfg) {
    const room = {
        name: name,
        memory: {},
        labs: cfg.labs || [],
        containers: [],
        tombstones: [],
        droppedResources: [],
        myCreeps: [],
        controller: {my: true, level: 8},
        level: 8,
        storage: cfg.storage || null,
        terminal: cfg.terminal || null,
        factory: null,
        nuker: cfg.nuker || null,
        powerSpawn: cfg.powerSpawn || null,
    };
    Game.rooms[name] = room;
    return room;
}

function haulerCreep(colony) {
    return {name: 'hau' + colony, spawning: false, memory: {role: 'hauler', colony: colony}};
}

function storageOnlyRoom(name) {
    const storage = structure(name + '-s', 'storage', {energy: 50000}, 100000);
    return makeRoom(name, {storage: storage});
}

function powerRoom(name, withHauler) {
    const storage = structure(name + '-s', 'storage', {energy: 50000}, 100000);
    const terminal = structure(name + '-t', 'terminal', {energy: 0}, 200000);
    const ps = structure(name + '-ps', 'powerSpawn', {}, {energy: 5000, power: 100});
    const room = makeRoom(name, {storage: storage, terminal: terminal, powerSpawn: ps});
    if (withHauler) room.myCreeps.push(haulerCreep(name));
    return room;
}

function nukerRoom(name, withHauler) {
    const storage = structure(name + '-s', 'storage', {G: 5000, energy: 0}, 100000);
    const terminal = structure(name + '-t', 'terminal', {}, 200000);
    const nuker = structure(name + '-n', 'nuker', {}, {G: 1000, energy: 0});
    const room = makeRoom(name, {storage: storage, terminal: terminal, nuker: nuker});
    if (withHauler) room.myCreeps.push(haulerCreep(name));
    return room;
}

function nukerEnergyRoom(name, withHauler) {
    const storage = structure(name + '-s', 'storage', {energy: 50000}, 100000);
    const terminal = structure(name + '-t', 'terminal', {}, 200000);
    const nuker = structure(name + '-n', 'nuker', {}, {G: 0, energy: 5000});
    const room = makeRoom(name, {storage: storage, terminal: terminal, nuker: nuker});
    if (withHauler) room.myCreeps.push(haulerCreep(name));
    return room;
}

function boostRoom(name, withHauler) {
    const storage = structure(name + '-s', 'storage', {XGH2O: 5000}, 100000);
    const terminal = structure(name + '-t', 'terminal', {}, 200000);
    const lab = {
        id: name + '-lab',
        structureType: 'lab',
        mineralType: undefined,
        store: makeStore({}, 3000),
    };
    objects[lab.id] = lab;
    const room = makeRoom(name, {storage: storage, terminal: terminal, labs: [lab]});
    room.memory._structureMemory = {};
    room.memory._structureMemory[lab.id] = {neededBoost: 'XGH2O', amount: 1000, requestors: ['creepX']};
    if (withHauler) room.myCreeps.push(haulerCreep(name));
    return room;
}

function labTechQueued(room) {
    queued = [];
    SpawnMisc.miscCreepQueue(room);
    return queued.some(function (q) { return q && q.role === 'labTech'; });
}

const labTechWanted = SpawnMisc.labTechWanted;

// Boost production and boost claims always justify a LabTech.
(function testBoostWorkQueues() {
    const producing = storageOnlyRoom('B1N1');
    producing.memory.producingBoost = 'XGH2O';
    assert(labTechWanted(producing) === true,
        'a room producing a boost queues a labTech with no hauler and no duties');

    const delivery = boostRoom('B2N2', false);
    assert(labTechWanted(delivery) === true,
        'a boost lab that still needs its haul queues a labTech');
    assert(labTechQueued(delivery) === true,
        'miscCreepQueue queues a labTech for a boost delivery');

    const claimed = boostRoom('B3N3', true);
    claimed.labs[0].store = makeStore({XGH2O: 1000}, 2000);
    claimLocked = true;
    assert(labTechWanted(claimed) === true,
        'a live boost claim with stock already in the lab queues a labTech');
    claimLocked = false;
    assert(labTechWanted(claimed) === false,
        'a filled lab with no live claim and a hauler alive does not queue a labTech');
})();

// Factory, power, nuker, and warehouse work alone does not justify a LabTech
// when a colony hauler is alive. The hauler takes those duties (#173).
(function testHaulerTakesNonBoostDuties() {
    assert(labTechWanted(powerRoom('H1N1', true)) === false,
        'power feed with a live hauler does not queue a labTech');
    assert(labTechWanted(nukerRoom('H2N2', true)) === false,
        'nuker ghodium with a live hauler does not queue a labTech');
    assert(labTechWanted(nukerEnergyRoom('H3N3', true)) === false,
        'nuker energy with a live hauler does not queue a labTech');
    assert(labTechWanted(storageOnlyRoom('H4N4')) === false,
        'a storage-only room with no duties and no hauler does not queue a labTech');
    assert(labTechQueued(powerRoom('H5N5', true)) === false,
        'miscCreepQueue does not queue a labTech for power work with a hauler alive');
})();

// No hauler present: the moved duties still have a LabTech to run them.
(function testNoHaulerFallbackPerformsDuties() {
    const power = powerRoom('F1N1', false);
    assert(labTechWanted(power) === true,
        'with no hauler, power feed queues a labTech');
    const powerDuty = RoleLabTech.planHaulerDuty(power, {store: {getCapacity: () => 800}});
    assert(powerDuty && powerDuty.deliveryTarget === 'F1N1-ps' && powerDuty.resource === 'energy',
        'the no-hauler fallback plans the power spawn feed, got ' + JSON.stringify(powerDuty));
    assert(labTechQueued(power) === true,
        'miscCreepQueue queues a labTech for power feed with no hauler');

    const nuker = nukerRoom('F2N2', false);
    assert(labTechWanted(nuker) === true,
        'with no hauler, nuker ghodium queues a labTech');
    const nukerDuty = RoleLabTech.planHaulerDuty(nuker, {store: {getCapacity: () => 800}});
    assert(nukerDuty && nukerDuty.deliveryTarget === 'F2N2-n' && nukerDuty.resource === 'G',
        'the no-hauler fallback plans nuker ghodium, got ' + JSON.stringify(nukerDuty));

    const nukerEnergy = nukerEnergyRoom('F3N3', false);
    assert(labTechWanted(nukerEnergy) === true,
        'with no hauler, off-hub nuker energy queues a labTech');
    const nukerEnergyDuty = RoleLabTech.planHaulerDuty(nukerEnergy, {store: {getCapacity: () => 800}});
    assert(nukerEnergyDuty && nukerEnergyDuty.deliveryTarget === 'F3N3-n' && nukerEnergyDuty.resource === 'energy',
        'the no-hauler fallback plans nuker energy, got ' + JSON.stringify(nukerEnergyDuty));

    assert(labTechWanted(storageOnlyRoom('F4N4')) === false,
        'with no hauler and no duties, no labTech is queued');
})();

// Mineral pads and thorium mining keep their existing labTech need.
(function testMineralAndThoriumKeep() {
    const room = storageOnlyRoom('M1N1');
    assert(labTechWanted(room, {id: 'deposit'}, false) === true,
        'a harvestable mineral deposit with storage still queues a labTech');
    assert(labTechWanted(storageOnlyRoom('M2N2'), null, true) === true,
        'thorium mining with storage still queues a labTech');
})();

// The real queue site: miscCreepQueue only queues a labTech where it is wanted.
(function testQueueSite() {
    assert(labTechQueued(boostRoom('Q1N1', false)) === true,
        'miscCreepQueue queues a labTech in a boost-claim room');
    assert(labTechQueued(powerRoom('Q2N2', true)) === false,
        'miscCreepQueue skips a labTech in a power-only room with a hauler');
    assert(labTechQueued(powerRoom('Q3N3', false)) === true,
        'miscCreepQueue queues a labTech in a power-only room with no hauler');
    assert(labTechQueued(storageOnlyRoom('Q4N4')) === false,
        'miscCreepQueue skips a labTech in an idle storage-only room');
})();

if (failed) {
    console.error(failed + ' failed');
    console.error('labtech-spawn-cap-harness: FAIL');
    process.exit(1);
}
console.log('labtech-spawn-cap-harness: PASS');
process.exit(0);
