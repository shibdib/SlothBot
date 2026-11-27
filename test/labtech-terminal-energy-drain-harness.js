/*
 * Terminal energy above terminalEnergyTarget() drains back to storage, also
 * when a hub manager is live. Terminal energy at or below the target does not
 * move toward storage.
 *
 * No Screeps VM. Run: node test/labtech-terminal-energy-drain-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE = path.join(ROOT, 'default', 'roles', 'role.labTech.js');

let liveHubManager = false;
let planHaulCalls = 0;
let planHaulResult = null;
let mineralFreeResult = 0;

const STUBS = {
    'tools.profiler': {registerClass: function () {}},
    'module.factoryController': {
        shouldContinueBatteryUnpack: () => false,
        shouldPackBatteries: () => false,
        batteryBatchCost: () => 0,
        batteryPackCost: () => 0,
        factoryBatteryInboundNeed: () => 0,
        compressionWarehouseSpare: () => 0,
        FACTORY_BATTERY_MAX: 0,
        BATTERY_FEED_STOCK: 0,
    },
    termKeep: {
        getRoomKeepAmount: () => 0,
        getOperationalProtectAmount: () => 0,
        getPressureProtectAmount: () => 0,
        getRoomOperationalNeed: () => 0,
        getRoomUpgradeBoostNeed: () => 0,
        boostSet: () => new Set(),
        compressedSet: () => new Set(),
        warehouseAmount: () => 0,
        warehouseBag: () => ({}),
        isCombatT3Boost: () => false,
        combatExportFloor: () => 0,
        combatWorkingStock: () => 0,
        combatDefenseReserve: () => 0,
        isCombatBufferRoom: () => false,
    },
    termCache: {getCachedMyOrders: () => ({})},
    'module.colonyProfile': {isCoreRoom: () => false, isLaunchRoom: () => false},
    spawnFlow: {
        roomCanFillNuker: () => false,
        roomCanAffordNukerEnergy: () => false,
        nukerEnergySpare: () => 0,
        roomCanProcessPower: () => false,
        noteNukerEnergyDeposit: () => {},
        towerFillFloor: () => 0,
        lowestTowerUnder: () => null,
        TOWER_FILL_URGENT: 0,
        roomTowerThreat: () => false,
    },
    termTransfers: {
        allyNeedAmount: () => 0,
        allyNeedFingerprint: () => '',
        shouldStageAllyEnergy: () => false,
    },
    spawnHub: {
        hasLiveHubManager: () => liveHubManager,
        hubManagerAdjacentTo: () => false,
    },
    bodyHelpers: {terminalEnergyFloor: () => 15000},
    // #84 (boost claims) adds this require to role.labTech. No claims in the
    // terminal-drain cases; boost cases set planHaulResult explicitly.
    'module.boostClaim': {
        claimRejectsResource: () => false,
        planHaul: () => {
            planHaulCalls++;
            return planHaulResult;
        },
        mineralFree: () => mineralFreeResult,
        energyNeed: () => 0,
        isLocked: () => false,
        clearClaim: () => {},
        sweep: () => 'clear',
    },
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
    return origRequire.apply(this, arguments);
};

const objects = {};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_POWER = 'power';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_OPS = 'ops';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.ORDER_SELL = 'sell';
global.REACTION_AMOUNT = 10000;
global.LAB_REACTION_MINERAL = 5;
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.TERMINAL_CAPACITY = 300000;
global.STORAGE_CAPACITY = 1000000;
global.COMMODITIES = {};
global.BOOST_COMPONENTS = {};
global.MY_ROOMS = [];
global.OK = 0;
global.Resource = function Resource() {};
global.terminalEnergyTarget = function () {
    return global.TERMINAL_ENERGY_TARGET || TERMINAL_ENERGY_BUFFER + 20000;
};
global._ = {
    min(arr, fn) {
        let best;
        let bestVal;
        for (const x of arr) {
            const v = fn(x);
            if (bestVal === undefined || v < bestVal) {
                best = x;
                bestVal = v;
            }
        }
        return best;
    },
};
global.Game = {
    time: 100,
    cpu: {getUsed: () => 0},
    getObjectById: (id) => objects[id] || null,
};

// Energy drain cap in role.labTech.js (ENERGY_TRANSFER_MAX).
const ENERGY_DRAIN_CAP = 15000;

function makeStore(contents, capacity) {
    const store = {};
    Object.keys(contents).forEach((k) => { store[k] = contents[k]; });
    const total = () => Object.keys(contents).reduce((sum, k) => sum + contents[k], 0);
    Object.defineProperties(store, {
        getUsedCapacity: {value: (res) => (res ? (contents[res] || 0) : total())},
        getFreeCapacity: {value: () => capacity - total()},
        getCapacity: {value: () => capacity},
    });
    return store;
}

function makeRoom(terminalContents, storageContents) {
    const storage = {
        id: 'storage1',
        structureType: STRUCTURE_STORAGE,
        pos: {roomName: 'E1N1'},
        store: makeStore(storageContents, STORAGE_CAPACITY),
    };
    const terminal = {
        id: 'terminal1',
        structureType: STRUCTURE_TERMINAL,
        pos: {roomName: 'E1N1'},
        store: makeStore(terminalContents, TERMINAL_CAPACITY),
    };
    objects[storage.id] = storage;
    objects[terminal.id] = terminal;
    return {
        name: 'E1N1',
        memory: {},
        storage,
        terminal,
        labs: [],
        containers: [],
        tombstones: [],
        droppedResources: [],
        myCreeps: [],
    };
}

const RoleLabTech = require(ROLE);

const originalFindLiveBoostTask = RoleLabTech.prototype.findLiveBoostTask;
let findLiveBoostTaskCalls = 0;
RoleLabTech.prototype.findLiveBoostTask = function () {
    findLiveBoostTaskCalls++;
    return originalFindLiveBoostTask.apply(this, arguments);
};

function makeLabRoom() {
    const room = makeRoom({energy: 30000, O: 10000}, {energy: 10000, XKHO2: 1000});
    const lab = {
        id: 'boostLab1',
        structureType: STRUCTURE_LAB,
        pos: {roomName: 'E1N1'},
        store: makeStore({XKHO2: 50, energy: 400}, 2000),
        memory: {neededBoost: 'XKHO2', amount: 100},
        room: null,
    };
    lab.room = room;
    objects[lab.id] = lab;
    room.labs.push(lab);
    room.memory._structureMemory = {
        [lab.id]: {neededBoost: 'XKHO2', amount: 100},
    };
    return room;
}

function makeTechCreep(room, memory) {
    return {
        name: 'labTech1',
        room: room,
        memory: memory || {},
        pos: {x: 10, y: 10, isNearTo: () => true, getRangeTo: () => 1},
        store: {
            getCapacity: () => 300,
            getFreeCapacity: () => 300,
            getUsedCapacity: () => 0,
        },
        say: () => {},
        idleFor: () => {},
        shibMove: () => {},
        withdraw: () => OK,
        transfer: () => OK,
        drop: () => {},
    };
}

function setBoostPlan(forceFill) {
    planHaulCalls = 0;
    findLiveBoostTaskCalls = 0;
    planHaulResult = {mineral: {id: 'boostLab1', resource: 'XKHO2', amount: 100}};
    mineralFreeResult = 100;
    const room = makeLabRoom();
    if (forceFill) room.memory._structureMemory.boostLab1.forceFill = 1;
    return room;
}

function findTaskFor(room) {
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;
    tech.creep = {
        name: 'labTech1',
        memory: {},
        store: {
            getCapacity: () => 300,
            getFreeCapacity: () => 300,
            getUsedCapacity: () => 0,
        },
    };
    return tech.findTask();
}

function isTerminalToStorageEnergy(task) {
    return !!task
        && task.withdrawTarget === 'terminal1'
        && task.deliveryTarget === 'storage1'
        && task.resource === RESOURCE_ENERGY;
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Terminal full (290k energy + 10k other = 300k), storage 10k energy with 990k free.
const packed = makeRoom({energy: 290000, O: 10000}, {energy: 10000});
let task = findTaskFor(packed);
assert(isTerminalToStorageEnergy(task),
    'packed terminal energy did not drain to storage (' + JSON.stringify(task) + ')');
assert(task && task.amount > 0 && task.amount <= ENERGY_DRAIN_CAP,
    'drain amount out of range (' + (task && task.amount) + ')');

// Same state with a live hub manager. The labTech drain must still run.
liveHubManager = true;
const packedHub = makeRoom({energy: 290000, O: 10000}, {energy: 10000});
task = findTaskFor(packedHub);
assert(isTerminalToStorageEnergy(task),
    'live hub manager blocked terminal energy drain (' + JSON.stringify(task) + ')');
liveHubManager = false;

// Terminal at 30k energy stays under the target. No energy goes back to storage.
const low = makeRoom({energy: 30000, O: 10000}, {energy: 500000});
task = findTaskFor(low);
assert(!isTerminalToStorageEnergy(task),
    'terminal under target drained to storage (' + JSON.stringify(task) + ')');

function testLiveBoostHaulReused() {
    const room = setBoostPlan(false);
    const creep = makeTechCreep(room, {
        tasks: [{withdrawTarget: 'missing', deliveryTarget: 'missing', resource: 'XKHO2'}],
    });
    new RoleLabTech(creep);
    assert(findLiveBoostTaskCalls === 1,
        'live boost haul planned more than once in one tick (' + findLiveBoostTaskCalls + ')');
    assert(planHaulCalls === 1,
        'boostClaim.planHaul called more than once in one tick (' + planHaulCalls + ')');
    assert(creep.memory.tasks && creep.memory.tasks[0].deliveryTarget === 'boostLab1'
        && creep.memory.tasks[0].resource === 'XKHO2',
        'reused live boost haul was not assigned (' + JSON.stringify(creep.memory.tasks) + ')');
}

function testForcedBoostPreemptsHubDrain() {
    const room = setBoostPlan(true);
    const creep = makeTechCreep(room, {
        tasks: [{withdrawTarget: 'boostLab1', deliveryTarget: 'storage1', resource: 'XLHO2'}],
    });
    new RoleLabTech(creep);
    assert(findLiveBoostTaskCalls === 1,
        'forced boost planned more than once in one tick (' + findLiveBoostTaskCalls + ')');
    assert(planHaulCalls === 1,
        'boostClaim.planHaul called more than once for forceFill (' + planHaulCalls + ')');
    assert(creep.memory.tasks && creep.memory.tasks[0].deliveryTarget === 'boostLab1'
        && creep.memory.tasks[0].resource === 'XKHO2',
        'forceFill boost did not preempt leftover hub drain (' + JSON.stringify(creep.memory.tasks) + ')');
}

// CPU: a LabTech already walking the claim's own fill, or a non-lab haul
// with no forceFill claim, does not re-plan the boost haul every tick.
function testClaimFillInProgressSkipsPlan() {
    const room = setBoostPlan(false);
    const fill = {withdrawTarget: 'storage1', deliveryTarget: 'boostLab1', resource: 'XKHO2', amount: 100};
    const creep = makeTechCreep(room, {tasks: [Object.assign({}, fill)]});
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;
    tech.creep = creep;
    assert(tech.preemptLiveBoostHaul() === false, 'in-progress claim fill was preempted');
    assert(planHaulCalls === 0, 'in-progress claim fill re-planned the boost haul (' + planHaulCalls + ')');
    assert(creep.memory.tasks[0].deliveryTarget === 'boostLab1', 'in-progress claim fill was replaced');
}

function testNonLabTaskSkipsPlanWithoutForce() {
    const room = setBoostPlan(false);
    const creep = makeTechCreep(room, {
        tasks: [{withdrawTarget: 'terminal1', deliveryTarget: 'storage1', resource: RESOURCE_ENERGY, amount: 100}],
    });
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;
    tech.creep = creep;
    assert(tech.preemptLiveBoostHaul() === false, 'non-lab haul was preempted without forceFill');
    assert(planHaulCalls === 0, 'non-lab haul re-planned the boost haul without forceFill (' + planHaulCalls + ')');
}

testLiveBoostHaulReused();
testForcedBoostPreemptsHubDrain();
testClaimFillInProgressSkipsPlan();
testNonLabTaskSkipsPlanWithoutForce();

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('labtech terminal energy drain harness ok');
