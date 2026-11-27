/*
 * LabTech duty move: power feed, factory, ghodium, cleanup, overflow and ally
 * energy move to a live colony hauler. Boost fills stay on labTech, and
 * labTech keeps every moved duty when no hauler is alive.
 * No Screeps VM. Run: node test/labtech-duty-move-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE_LAB_TECH = path.join(ROOT, 'default/roles/role.labTech.js');
const origRequire = Module.prototype.require;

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
    bodyHelpers: {terminalEnergyFloor: function () { return 15000; }},
    // Later cpu-pass labTech requires module.boostClaim (#84). No claims in these cases.
    'module.boostClaim': {
        claimRejectsResource: function () { return false; },
        // planHaul never returns null in production; findLiveBoostTask reads .empty/.mineral.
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
        mineralFree: function (lab, res) {
            if (lab && lab.store && typeof lab.store.getFreeCapacity === 'function') {
                const n = lab.store.getFreeCapacity(res);
                if (typeof n === 'number' && n > 0) return n;
                const all = lab.store.getFreeCapacity();
                if (typeof all === 'number' && all > 0) return all;
            }
            return 0;
        },
        energyNeed: function () { return 0; },
        isLocked: function () { return false; },
        clearClaim: function () {},
        sweep: function () { return 'clear'; },
    },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_BATTERY = 'battery';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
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

function labTechFor(room) {
    const t = Object.create(RoleLabTech.prototype);
    t.room = room;
    t.creep = {
        memory: {role: 'labTech'},
        store: {
            getCapacity: function () { return 800; },
            getFreeCapacity: function () { return 800; },
            getUsedCapacity: function () { return 0; },
        },
    };
    return t;
}

const haulerStub = {store: {getCapacity: function () { return 800; }}};

function skipCount() {
    return (Memory._ed && Memory._ed.dutyLabSkip) || 0;
}

// Power feed: a live hauler takes it, labTech does not.
(function testPowerFeed() {
    const hauled = powerRoom('W1N1', true);
    const before = skipCount();
    const pick = labTechFor(hauled).findTask();
    assert(!(pick && pick.deliveryTarget === 'W1N1-ps'),
        'a live colony hauler takes the power feed, labTech got ' + JSON.stringify(pick));
    assert(skipCount() > before, 'the skipped power feed is counted in Memory._ed.dutyLabSkip');
    const duty = RoleLabTech.planHaulerDuty(hauled, haulerStub);
    assert(duty && duty.deliveryTarget === 'W1N1-ps' && duty.resource === 'energy',
        'planHaulerDuty returns the power feed, got ' + JSON.stringify(duty));

    const bare = powerRoom('W2N2', false);
    const fallback = labTechFor(bare).findTask();
    assert(fallback && fallback.deliveryTarget === 'W2N2-ps',
        'with no hauler labTech still feeds the power spawn, got ' + JSON.stringify(fallback));
})();

// Nuker ghodium: a live hauler takes it, labTech does not.
(function testNukerGhodium() {
    const hauled = nukerRoom('W3N3', true);
    const pick = labTechFor(hauled).findTask();
    assert(!(pick && pick.deliveryTarget === 'W3N3-n'),
        'a live colony hauler takes the ghodium feed, labTech got ' + JSON.stringify(pick));
    const duty = RoleLabTech.planHaulerDuty(hauled, haulerStub);
    assert(duty && duty.deliveryTarget === 'W3N3-n' && duty.resource === 'G',
        'planHaulerDuty returns the ghodium feed, got ' + JSON.stringify(duty));

    const bare = nukerRoom('W4N4', false);
    const fallback = labTechFor(bare).findTask();
    assert(fallback && fallback.deliveryTarget === 'W4N4-n' && fallback.resource === 'G',
        'with no hauler labTech still feeds ghodium, got ' + JSON.stringify(fallback));
})();

// Nuker energy: a live hauler takes it, labTech keeps it as the no-hauler fallback.
(function testNukerEnergy() {
    const nukerEnergyRoom = function (name, withHauler) {
        const storage = structure(name + '-s', 'storage', {energy: 50000}, 100000);
        const terminal = structure(name + '-t', 'terminal', {}, 200000);
        const nuker = structure(name + '-n', 'nuker', {}, {G: 0, energy: 5000});
        const room = makeRoom(name, {storage: storage, terminal: terminal, nuker: nuker});
        if (withHauler) room.myCreeps.push(haulerCreep(name));
        return room;
    };

    const hauled = nukerEnergyRoom('W6N6', true);
    const pick = labTechFor(hauled).findTask();
    assert(!(pick && pick.deliveryTarget === 'W6N6-n' && pick.resource === 'energy'),
        'a live colony hauler takes the nuker energy feed, labTech got ' + JSON.stringify(pick));

    const bare = nukerEnergyRoom('W7N7', false);
    const fallback = labTechFor(bare).findTask();
    assert(fallback && fallback.deliveryTarget === 'W7N7-n' && fallback.resource === 'energy',
        'with no hauler labTech still feeds nuker energy, got ' + JSON.stringify(fallback));
})();

// Boost fill: stays on labTech even with a hauler present.
(function testBoostFillStays() {
    const room = boostRoom('W5N5', true);
    const pick = labTechFor(room).findTask();
    assert(pick && pick.deliveryTarget === 'W5N5-lab' && pick.resource === 'XGH2O',
        'boost fill still comes from labTech with a hauler, got ' + JSON.stringify(pick));
})();

if (failed) {
    console.error(failed + ' failed');
    console.error('labtech-duty-move-harness: FAIL');
    process.exit(1);
}
console.log('labtech-duty-move-harness: PASS');
process.exit(0);
