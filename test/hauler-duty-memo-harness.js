/*
 * planHaulerDuty is shared per room and carry capacity for one Game.time.
 * A second hauler with the same cap must not rescan dropped resources.
 * Run: node test/hauler-duty-memo-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE_LAB_TECH = path.join(ROOT, 'default/roles/role.labTech.js');
const origRequire = Module.prototype.require;

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    'module.factoryController': {},
    termKeep: {
        getRoomKeepAmount: function () { return 0; },
        getOperationalProtectAmount: function () { return 0; },
        getPressureProtectAmount: function () { return 0; },
        getRoomOperationalNeed: function () { return 0; },
        getRoomUpgradeBoostNeed: function () { return 0; },
        boostSet: function () { return new Set(); },
        compressedSet: function () { return new Set(); },
        warehouseAmount: function () { return 0; },
        warehouseBag: function () { return {}; },
        isCombatT3Boost: function () { return false; },
        combatExportFloor: function () { return 0; },
        combatWorkingStock: function () { return 0; },
        combatDefenseReserve: function () { return 0; },
        isCombatBufferRoom: function () { return false; },
    },
    termCache: {getCachedMyOrders: function () { return {}; }},
    'module.colonyProfile': {isCoreRoom: function () { return false; }, isLaunchRoom: function () { return false; }},
    spawnFlow: {
        roomCanFillNuker: function () { return false; },
        roomCanAffordNukerEnergy: function () { return false; },
        nukerEnergySpare: function () { return 0; },
        roomCanProcessPower: function () { return false; },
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
    spawnHub: {hasLiveHubManager: function () { return false; }, hubManagerAdjacentTo: function () { return false; }},
    bodyHelpers: {terminalEnergyFloor: function () { return 15000; }},
    'module.boostClaim': {
        claimRejectsResource: function () { return false; },
        planHaul: function () { return {empty: null, mineral: null, energy: null}; },
        mineralFree: function () { return 0; },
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
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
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
global.Game = {
    time: 1000,
    cpu: {getUsed: function () { return 0; }},
    creeps: {},
    rooms: {},
    getObjectById: function () { return null; },
};
global.roomHeap = function () { return {}; };

const RoleLabTech = require(ROLE_LAB_TECH);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let dropFinds = 0;
function makeRoom(name) {
    const dropped = [];
    dropped.find = function (fn) {
        dropFinds++;
        return Array.prototype.find.call(this, fn);
    };
    const storage = {
        id: name + '-s',
        structureType: 'storage',
        store: {getFreeCapacity: function () { return 200000; }},
    };
    return {
        name: name,
        droppedResources: dropped,
        tombstones: [],
        containers: [],
        storage: storage,
        terminal: null,
        factory: null,
        powerSpawn: null,
        nuker: null,
        labs: [],
        memory: {},
    };
}

function creep(cap) {
    return {store: {getCapacity: function () { return cap; }}};
}

const W1 = makeRoom('W1');
const W2 = makeRoom('W2');
Game.rooms.W1 = W1;
Game.rooms.W2 = W2;

dropFinds = 0;
const a = RoleLabTech.planHaulerDuty(W1, creep(800));
const b = RoleLabTech.planHaulerDuty(W1, creep(800));
assert(a === null && b === null, 'empty room has no duty');
assert(a === b, 'same-tick same-cap returns the same miss');
assert(dropFinds === 1, 'droppedResources.find ran once for W1/800 (got ' + dropFinds + ')');

const c = RoleLabTech.planHaulerDuty(W1, creep(400));
assert(c === null, 'a different cap still returns null');
assert(dropFinds === 2, 'a different cap plans once (got ' + dropFinds + ')');

const d = RoleLabTech.planHaulerDuty(W2, creep(800));
assert(d === null, 'a different room still returns null');
assert(dropFinds === 3, 'a different room plans once (got ' + dropFinds + ')');

Game.time = 1001;
const e = RoleLabTech.planHaulerDuty(W1, creep(800));
assert(e === null, 'next tick still returns null');
assert(dropFinds === 4, 'next tick invalidates the memo (got ' + dropFinds + ')');

if (failed) {
    process.exit(1);
}
console.log('hauler-duty-memo-harness: PASS');
process.exit(0);
