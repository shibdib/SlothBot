/*
 * boostClaim.planHaul is shared per room while labs look the same this tick.
 * A second LabTech in the same room must not walk claims again. A mid-tick
 * mineralType change still replans. pickBestSupplier still runs after a hit.
 * Run: node test/labtech-boost-room-memo-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

let planHaulCalls = 0;
let planHaulResult = {empty: null, mineral: null, energy: null};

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
        planHaul: function () {
            planHaulCalls++;
            return planHaulResult;
        },
        mineralFree: function () { return 3000; },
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
global.STRUCTURE_LAB = 'lab';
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

const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeStore(contents) {
    const store = Object.assign({}, contents);
    store.getUsedCapacity = function (res) { return res ? (contents[res] || 0) : 0; };
    store.getFreeCapacity = function () { return 100000; };
    store.getCapacity = function () { return 1000000; };
    return store;
}

function makeRoom(name) {
    const storage = {
        id: name + '-s',
        structureType: 'storage',
        store: makeStore({energy: 20000, XHHO2: 3000}),
    };
    const lab = {
        id: name + '-lab',
        structureType: 'lab',
        mineralType: null,
        store: makeStore({energy: 0}),
        memory: {neededBoost: 'XHHO2', amount: 30, requestors: ['c1']},
    };
    return {
        name: name,
        storage: storage,
        terminal: null,
        factory: null,
        labs: [lab],
        containers: [],
        memory: {_structureMemory: {}},
    };
}

function planner(room) {
    const p = Object.create(RoleLabTech.prototype);
    p.room = room;
    p.creep = {memory: {}};
    p._boostHaulScope = true;
    p._liveBoostHaulSet = false;
    p._liveBoostHaul = undefined;
    return p;
}

planHaulResult = {
    empty: null,
    mineral: {kind: 'mineral', id: 'W1-lab', resource: 'XHHO2', amount: 30},
    energy: null,
};

const W1 = makeRoom('W1');
const W2 = makeRoom('W2');
W2.labs[0].id = 'W2-lab';
planHaulResult.mineral.id = 'W1-lab';

const a = planner(W1);
const b = planner(W1);
planHaulCalls = 0;
const haulA = a.liveBoostHaul();
const haulB = b.liveBoostHaul();
assert(haulA && haulA.resource === 'XHHO2', 'first tech plans the mineral fill');
assert(haulB && haulB.withdrawTarget === haulA.withdrawTarget
    && haulB.deliveryTarget === haulA.deliveryTarget
    && haulB.resource === haulA.resource
    && haulB.amount === haulA.amount,
    'second tech in the same room gets the same haul');
assert(haulA.withdrawTarget === W1.storage.id, 'supplier is storage');
assert(haulA.deliveryTarget === 'W1-lab', 'delivery is the claimed lab');
assert(planHaulCalls === 1, 'planHaul ran once for two techs (got ' + planHaulCalls + ')');

W1.labs[0].mineralType = 'XGH2O';
W1.labs[0].store = makeStore({XGH2O: 400, energy: 0});
planHaulResult = {
    empty: {kind: 'empty', id: 'W1-lab', resource: 'XGH2O', amount: 400},
    mineral: null,
    energy: null,
};
const emptied = planner(W1).liveBoostHaul();
assert(emptied && emptied.resource === 'XGH2O' && emptied.withdrawTarget === 'W1-lab',
    'a mid-tick mineralType change still replans, got ' + JSON.stringify(emptied));
assert(planHaulCalls === 2, 'lab mutation invalidates the memo (got ' + planHaulCalls + ')');

planHaulResult = {
    empty: null,
    mineral: {kind: 'mineral', id: 'W2-lab', resource: 'XHHO2', amount: 30},
    energy: null,
};
const c = planner(W2);
const haulC = c.liveBoostHaul();
assert(haulC && haulC.deliveryTarget === 'W2-lab', 'a different room still plans');
assert(planHaulCalls === 3, 'a different room plans once (got ' + planHaulCalls + ')');

Game.time = 1001;
planHaulResult = {
    empty: null,
    mineral: {kind: 'mineral', id: 'W1-lab', resource: 'XHHO2', amount: 30},
    energy: null,
};
W1.labs[0].mineralType = null;
W1.labs[0].store = makeStore({energy: 0});
const d = planner(W1);
const haulD = d.liveBoostHaul();
assert(haulD && haulD.resource === 'XHHO2', 'next tick still plans');
assert(planHaulCalls === 4, 'next tick invalidates the memo (got ' + planHaulCalls + ')');

if (failed) {
    process.exit(1);
}
console.log('labtech-boost-room-memo-harness: PASS');
process.exit(0);
