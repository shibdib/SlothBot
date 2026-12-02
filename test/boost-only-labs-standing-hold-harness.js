/*
 * Boost-only labs: standing slot stock is inventory, not a leftover.
 * labTech's lab-empty step (wrong mineral / output that should not sit) used to
 * drain a standing slot lab (no claim, no producingBoost) straight back to
 * storage, and the standing fill then refilled it: an endless haul loop.
 * Generated over lab counts 4..10 and fill states. No Screeps VM.
 * Run: node test/boost-only-labs-standing-hold-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default', 'default/modules', 'default/modules/terminal', 'default/modules/highCommand',
    'default/modules/spawning', 'default/modules/bodies', 'default/modules/pathFinder',
    'default/modules/roomPlanner', 'default/misc', 'default/roles', 'default/prototypes',
];
const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, parent, isMain, options) {
    if (!request.startsWith('.') && !path.isAbsolute(request)) {
        for (let i = 0; i < DIRS.length; i++) {
            const file = path.join(ROOT, DIRS[i], request + '.js');
            if (fs.existsSync(file)) return file;
        }
    }
    return resolveFilename.call(this, request, parent, isMain, options);
};

const STUBS = {
    'tools.profiler': {registerClass() {}},
    'module.factoryController': {
        shouldContinueBatteryUnpack: () => false, shouldPackBatteries: () => false,
        batteryBatchCost: () => 0, batteryPackCost: () => 0, factoryBatteryInboundNeed: () => 0,
        compressionWarehouseSpare: () => 0, FACTORY_BATTERY_MAX: 0, BATTERY_FEED_STOCK: 0,
    },
    termKeep: {
        getRoomKeepAmount: () => 0, getOperationalProtectAmount: () => 0, getPressureProtectAmount: () => 0,
        getRoomOperationalNeed: () => 0, getRoomUpgradeBoostNeed: () => 0, boostSet: () => new Set(),
        compressedSet: () => new Set(), warehouseAmount: () => 0, warehouseBag: () => ({}),
        isCombatT3Boost: () => false, combatExportFloor: () => 0, combatWorkingStock: () => 0,
        combatDefenseReserve: () => 0, isCombatBufferRoom: () => false,
    },
    termCache: {getCachedMyOrders: () => ({})},
    'module.colonyProfile': {isCoreRoom: () => false, isLaunchRoom: () => false, getColonyRole: () => 'core'},
    spawnFlow: {
        roomCanFillNuker: () => false, roomCanAffordNukerEnergy: () => false, nukerEnergySpare: () => 0,
        roomCanProcessPower: () => false, noteNukerEnergyDeposit() {}, towerFillFloor: () => 0,
        lowestTowerUnder: () => null, TOWER_FILL_URGENT: 0, roomTowerThreat: () => false,
    },
    termTransfers: {allyNeedAmount: () => 0, allyNeedFingerprint: () => '', shouldStageAllyEnergy: () => false},
    spawnHub: {hasLiveHubManager: () => false, hubManagerAdjacentTo: () => false},
    bodyHelpers: {terminalEnergyFloor: () => 15000},
    'module.boostClaim': {
        claimRejectsResource: () => false, planHaul: () => ({}), mineralFree: () => 0, energyNeed: () => 0,
        isLocked: () => false, clearClaim() {}, sweep: () => 'clear',
    },
    planDoc: {getLabHub: () => null},
    siegeReserve: {combatLeadList: () => ['XKHO2']},
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
    return origRequire.apply(this, arguments);
};

const objects = {};
Object.assign(global, {
    RESOURCE_ENERGY: 'energy', RESOURCE_BATTERY: 'battery', RESOURCE_POWER: 'power', RESOURCE_GHODIUM: 'G',
    RESOURCE_OPS: 'ops', STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal', STRUCTURE_LAB: 'lab',
    ORDER_SELL: 'sell', REACTION_AMOUNT: 10000, LAB_REACTION_MINERAL: 5, LAB_BOOST_MINERAL: 30,
    LAB_BOOST_ENERGY: 20, TERMINAL_ENERGY_BUFFER: 15000, TERMINAL_CAPACITY: 300000,
    STORAGE_CAPACITY: 1000000, COMMODITIES: {}, BOOST_COMPONENTS: {}, MY_ROOMS: ['E1N1'], OK: 0,
    LAB_MINERAL_CAPACITY: 3000,
});
global.BOOST_USE = {
    tough: ['XGHO2'], heal: ['XLHO2'], move: ['XZHO2'], ranged_attack: ['XKHO2'], attack: ['XUH2O'],
    dismantle: ['XZH2O'], upgrade: ['XGH2O'], build: ['XLH2O'],
};
global.Resource = function Resource() {};
global.terminalEnergyTarget = () => 35000;
global._ = {
    min(arr, fn) {
        let b;
        let bv;
        for (const x of arr) {
            const v = fn(x);
            if (bv === undefined || v < bv) { b = x; bv = v; }
        }
        return b;
    },
};
global.Memory = {labRoles: {}};
global.Game = {time: 5000, cpu: {getUsed: () => 0}, rooms: {}, getObjectById: (id) => objects[id] || null};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function mkStore(c, cap) {
    const s = {};
    Object.keys(c).forEach((k) => { s[k] = c[k]; });
    const tot = () => Object.keys(c).reduce((a, k) => a + c[k], 0);
    Object.defineProperties(s, {
        getUsedCapacity: {value: (r) => (r ? (c[r] || 0) : tot())},
        getFreeCapacity: {value: () => cap - tot()},
        getCapacity: {value: () => cap},
    });
    return s;
}

const SLOT = ['XGHO2', 'XLHO2', 'XZHO2', 'XKHO2', 'XUH2O', 'XZH2O', 'XGH2O', 'XLH2O'];

function makeRoom(role, labCount, fill) {
    Game.time += 100;
    Memory.labRoles = {E1N1: role};
    const storage = {
        id: 'storage1', structureType: 'storage', pos: {roomName: 'E1N1'},
        store: mkStore({energy: 100000, XGHO2: 9000, XLHO2: 9000, XZHO2: 9000, XKHO2: 9000, XUH2O: 9000, XZH2O: 9000, XGH2O: 9000, XLH2O: 9000}, 1e6),
    };
    const terminal = {id: 'terminal1', structureType: 'terminal', pos: {roomName: 'E1N1'}, store: mkStore({energy: 30000}, 3e5)};
    objects.storage1 = storage;
    objects.terminal1 = terminal;
    const room = {
        name: 'E1N1', level: 8, memory: {_structureMemory: {}}, storage, terminal, labs: [], containers: [],
        tombstones: [], droppedResources: [], myCreeps: [], controller: {my: true, level: 8},
    };
    for (let i = 0; i < labCount; i++) {
        const spec = fill(i);
        const contents = {energy: 2000};
        if (spec) contents[spec.res] = spec.amount;
        const lab = {
            id: 'lab' + i, structureType: 'lab', pos: {roomName: 'E1N1'}, mineralType: spec ? spec.res : undefined,
            store: mkStore(contents, 5000), memory: undefined, room,
        };
        objects[lab.id] = lab;
        room.labs.push(lab);
    }
    Game.rooms.E1N1 = room;
    return room;
}

const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));
const labRole = require(path.join(ROOT, 'default/modules/module.labRole.js'));

function findTask(room) {
    const tech = Object.create(RoleLabTech.prototype);
    tech.room = room;
    tech.creep = {name: 't', memory: {}, store: {getCapacity: () => 300, getFreeCapacity: () => 300, getUsedCapacity: () => 0}};
    return tech.findTask();
}

function drainsLab(task, room) {
    if (!task) return false;
    return room.labs.some((l) => l.id === task.withdrawTarget);
}

for (const n of [4, 5, 6, 8, 10]) {
    // 1. Every standing slot lab loaded to target, no claim: nothing leaves a lab.
    const full = makeRoom('boost', n, (i) => (SLOT[i] ? {res: SLOT[i], amount: 1500} : null));
    assert(labRole.labRoleOf(full) === 'boost', 'room is boost ' + n);
    let task = findTask(full);
    assert(!drainsLab(task, full), 'n=' + n + ' standing stock drained: ' + JSON.stringify(task));

    // 2. Same room at the 3000 top-up level: still held.
    const topped = makeRoom('boost', n, (i) => (SLOT[i] ? {res: SLOT[i], amount: 3000} : null));
    task = findTask(topped);
    assert(!drainsLab(task, topped), 'n=' + n + ' topped standing stock drained: ' + JSON.stringify(task));

    // 3. A slot lab holding a foreign mineral (old reagent) is emptied.
    const foreign = makeRoom('boost', n, (i) => (i === 0 ? {res: 'UH', amount: 800} : (SLOT[i] ? {res: SLOT[i], amount: 1500} : null)));
    task = findTask(foreign);
    assert(task && task.withdrawTarget === 'lab0' && task.resource === 'UH', 'n=' + n + ' foreign mineral not emptied: ' + JSON.stringify(task));

    // 4. A short slot lab is topped up from storage (fill still wins), never drained.
    const short = makeRoom('boost', n, (i) => (SLOT[i] ? {res: SLOT[i], amount: i === 1 ? 200 : 1500} : null));
    task = findTask(short);
    assert(task && task.deliveryTarget === 'lab1' && task.resource === 'XLHO2', 'n=' + n + ' short slot not filled: ' + JSON.stringify(task));

    // 5. A claim that wants a different compound in a slot lab still takes it.
    const claimed = makeRoom('boost', n, (i) => (SLOT[i] ? {res: SLOT[i], amount: 1500} : null));
    claimed.memory._structureMemory.lab0 = {neededBoost: 'XUH2O', amount: 300};
    task = findTask(claimed);
    assert(task && task.withdrawTarget === 'lab0' && task.resource === 'XGHO2', 'n=' + n + ' claim did not empty wrong slot mineral: ' + JSON.stringify(task));

    // 6. Cook room (dark path): behavior unchanged, loose mineral with no producer still drains.
    const cook = makeRoom('cook', n, (i) => (i === 0 ? {res: 'XGHO2', amount: 1500} : null));
    assert(labRole.labRoleOf(cook) === 'cook', 'room is cook ' + n);
    task = findTask(cook);
    assert(task && task.withdrawTarget === 'lab0' && task.resource === 'XGHO2', 'n=' + n + ' cook room parity: ' + JSON.stringify(task));
}

// 7. The lead list flips ranged -> attack: the stale slot-4 compound is emptied, not held.
STUBS.siegeReserve.combatLeadList = () => ['XUH2O', 'XKHO2'];
const flip = makeRoom('boost', 4, (i) => (SLOT[i] ? {res: SLOT[i], amount: 1500} : null));
const flipTask = findTask(flip);
assert(flipTask && flipTask.withdrawTarget === 'lab3' && flipTask.resource === 'XKHO2', 'lead flip stale slot not emptied: ' + JSON.stringify(flipTask));
STUBS.siegeReserve.combatLeadList = () => ['XKHO2'];

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('boost-only-labs standing hold harness ok');
