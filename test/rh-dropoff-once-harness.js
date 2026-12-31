'use strict';
/*
 * Node checks for remote-hauler dropoff and energy pile lookup.
 * No Screeps VM.
 * Run: node test/rh-dropoff-once-harness.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROLE_FILE = path.join(__dirname, '..', 'default', 'roles', 'role.remoteHauler.js');
const ROLE_SRC = fs.readFileSync(ROLE_FILE, 'utf8');

let failed = 0;
function check(cond, msg) {
    if (cond) console.log('PASS ' + msg);
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const state = {
    warehouse: null,
    warehouseCalls: 0,
    transferResult: 0,
    transfers: 0,
    lastTransferDest: null,
    lastTransferResource: null,
    falsyObjectLookups: 0,
    findCalls: 0,
    withdrawCalls: 0,
};

let objects = {};
const rooms = {};
const Game = {
    time: 5000,
    rooms: rooms,
    creeps: {},
    cpu: {getUsed: () => 0},
    map: {getRoomLinearDistance: () => 1},
    getObjectById: (id) => {
        if (!id) state.falsyObjectLookups++;
        return (id && objects[id]) || null;
    },
};

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}

function makeStore(energy, free) {
    const store = {energy: energy};
    Object.defineProperties(store, {
        getUsedCapacity: {value: () => energy},
        getFreeCapacity: {value: () => free},
        getCapacity: {value: () => energy + free},
    });
    return store;
}

function makeRoom(name, extra) {
    return Object.assign({
        name: name,
        memory: {},
        controller: {my: true, level: 6},
        find: () => [],
    }, extra || {});
}

function makeCreep(room, memory, x, y, store) {
    const pos = new RoomPosition(x, y, room.name);
    pos.isExit = () => false;
    return {
        name: 'h1',
        room: room,
        pos: pos,
        memory: memory,
        store: store,
        transfer(dest, resourceType) {
            state.transfers++;
            state.lastTransferDest = dest && dest.id;
            state.lastTransferResource = resourceType;
            return state.transferResult;
        },
        withdrawResource() {
            state.withdrawCalls++;
            return true;
        },
        shibMove() { return true; },
        clearShibMove() {},
        idleFor() { return 'idle'; },
        haulerDelivery() {},
    };
}

// Module stubs. Anything not listed returns a no-op function.
const lootValue = {
    allowExitLink: () => true,
    skipOpportunistic: () => false,
    bestResource: () => null,
    betterLoot: (best) => best,
    lootScore: () => 0,
    dropDecayTicks: () => 0,
    ASSIGNED_RANGE: 3,
};
const spawnFlow = {
    towerFillFloor: () => 0,
    closestTowerUnder: () => null,
    colonyControllerPadDump: () => null,
    resolveColonyWarehouse: () => {
        state.warehouseCalls++;
        return state.warehouse;
    },
    shouldPreferControllerPad: () => false,
};
const moduleStubs = {
    'tools.profiler': {registerClass() {}},
    lootValue: lootValue,
    spawnFlow: spawnFlow,
    remoteMining: {bestEnergyPile: () => null},
    spawnCounts: {getRemoteHarvesterForSource: () => null, getColonyRemoteCreepScan: () => null},
};
const anyModule = new Proxy({}, {
    get: (target, key) => (key in target ? target[key] : () => undefined),
});

function loadRole() {
    const sandbox = {
        Game: Game,
        Memory: {},
        INTEL: {},
        ICONS: {haul2: ''},
        console: console,
        RESOURCE_ENERGY: 'energy',
        RESOURCE_GHODIUM: 'G',
        CARRY: 'carry',
        CARRY_CAPACITY: 50,
        STRUCTURE_CONTAINER: 'container',
        STRUCTURE_STORAGE: 'storage',
        STRUCTURE_TERMINAL: 'terminal',
        STRUCTURE_TOWER: 'tower',
        FIND_DROPPED_RESOURCES: 106,
        OK: 0,
        ERR_FULL: -8,
        ERR_NOT_IN_RANGE: -9,
        TERRAIN_MASK_WALL: 1,
        LOOK_STRUCTURES: 'structures',
        OBSTACLE_OBJECT_TYPES: [],
        CONTAINER_CAPACITY: 2000,
        SAFE_MODE_COST: 1000,
        RoomPosition: RoomPosition,
        require: (name) => (Object.prototype.hasOwnProperty.call(moduleStubs, name)
            ? moduleStubs[name]
            : anyModule),
    };
    sandbox.global = sandbox;
    const ctx = vm.createContext(sandbox);
    const module = {exports: {}};
    const wrapper = vm.runInContext(
        '(function (module, exports, require) {\n' + ROLE_SRC + '\n})',
        ctx,
        {filename: ROLE_FILE}
    );
    wrapper(module, module.exports, sandbox.require);
    return module.exports;
}

const Role = loadRole();

// Runs deliverResource in a colony room and reports dropOff/dump activity.
function runDeliver(opts) {
    Game.time += 1;
    state.warehouseCalls = 0;
    state.transfers = 0;
    state.lastTransferDest = null;
    state.lastTransferResource = null;
    state.falsyObjectLookups = 0;
    state.transferResult = opts.transferResult || 0;
    objects = {};
    const colony = makeRoom('E1N1');
    rooms.E1N1 = colony;
    const warehouse = {
        id: 'S1',
        structureType: 'storage',
        my: true,
        store: makeStore(0, opts.warehouseFree),
    };
    colony.storage = warehouse;
    state.warehouse = warehouse;
    if (opts.warehouseRegistered !== false) objects.S1 = warehouse;
    if (opts.extra) Object.assign(objects, opts.extra);
    const memory = {colony: 'E1N1', other: {}};
    if (opts.cached) memory.storageDestination = opts.cached;
    const creep = makeCreep(colony, memory, 25, 25, makeStore(50, 0));
    const ctx = {creep: creep, room: colony, store: creep.store, memory: memory};
    Role.prototype.deliverResource.call(ctx);
    return {warehouseCalls: state.warehouseCalls, transfers: state.transfers, memory: memory};
}

// Fresh pick, dump succeeds.
let r = runDeliver({warehouseFree: 1000});
check(r.warehouseCalls === 1, 'fresh pick resolves the warehouse once, got ' + r.warehouseCalls);
check(r.transfers === 1, 'fresh pick dumps once when the warehouse has room, got ' + r.transfers);
check(state.falsyObjectLookups === 0, 'deliverResource does not call getObjectById with unset energyDestination, got ' + state.falsyObjectLookups);

// Fresh pick, destination full: one lookup, no transfer, cached target cleared.
r = runDeliver({warehouseFree: 0});
check(r.warehouseCalls === 1, 'full destination resolves at most once per tick, got ' + r.warehouseCalls);
check(r.transfers === 0, 'full destination does not transfer');
check(r.memory.storageDestination === undefined, 'full destination clears the cached target');

// Fresh pick, failed lookup of the chosen destination.
r = runDeliver({warehouseFree: 1000, warehouseRegistered: false});
check(r.warehouseCalls === 1, 'failed lookup resolves at most once per tick, got ' + r.warehouseCalls);
check(r.transfers === 0, 'failed lookup does not transfer');

// Invalid cached destination: cleared, then a single re-pick.
r = runDeliver({
    warehouseFree: 1000,
    cached: 'C1',
    extra: {C1: {id: 'C1', structureType: 'container', my: false, store: makeStore(0, 1000)}},
});
check(r.warehouseCalls === 1, 'invalid cached target is re-picked once, got ' + r.warehouseCalls);
check(r.transfers === 1, 'invalid cached target then dumps to the new pick');

// Valid cached destination that is full: no re-pick this tick.
r = runDeliver({warehouseFree: 0, cached: 'S1'});
check(r.warehouseCalls <= 1, 'cached full destination calls dropOff at most once, got ' + r.warehouseCalls);
check(r.transfers === 0, 'cached full destination does not transfer');

// Double-call in the same tick: at most one warehouse resolution and one dump.
// Without the per-tick guard the second call re-resolves (and re-dumps) after
// dumpTo clears a full/failed destination, or after a successful dump.
function runDeliverTwice(opts) {
    Game.time += 1;
    state.warehouseCalls = 0;
    state.transfers = 0;
    state.lastTransferDest = null;
    state.lastTransferResource = null;
    state.falsyObjectLookups = 0;
    state.transferResult = opts.transferResult || 0;
    objects = {};
    const colony = makeRoom('E1N1');
    rooms.E1N1 = colony;
    const warehouse = {
        id: 'S1',
        structureType: 'storage',
        my: true,
        store: makeStore(0, opts.warehouseFree),
    };
    colony.storage = warehouse;
    state.warehouse = warehouse;
    if (opts.warehouseRegistered !== false) objects.S1 = warehouse;
    if (opts.extra) Object.assign(objects, opts.extra);
    const memory = {colony: 'E1N1', other: {}};
    if (opts.cached) memory.storageDestination = opts.cached;
    const creep = makeCreep(colony, memory, 25, 25, makeStore(50, 0));
    const ctx = {creep: creep, room: colony, store: creep.store, memory: memory};
    Role.prototype.deliverResource.call(ctx);
    Role.prototype.deliverResource.call(ctx);
    return {warehouseCalls: state.warehouseCalls, transfers: state.transfers, memory: memory};
}

r = runDeliverTwice({warehouseFree: 0});
check(r.warehouseCalls === 1, 'double-call same tick with full destination resolves warehouse once, got ' + r.warehouseCalls);
check(r.transfers === 0, 'double-call same tick with full destination does not transfer');

r = runDeliverTwice({warehouseFree: 1000});
check(r.warehouseCalls === 1, 'double-call same tick after successful dump resolves warehouse once, got ' + r.warehouseCalls);
check(r.transfers === 1, 'double-call same tick after successful dump dumps once, got ' + r.transfers);

r = runDeliverTwice({warehouseFree: 1000, warehouseRegistered: false});
check(r.warehouseCalls === 1, 'double-call same tick with failed lookup resolves warehouse once, got ' + r.warehouseCalls);
check(r.transfers === 0, 'double-call same tick with failed lookup does not transfer');

r = runDeliverTwice({warehouseFree: 0, cached: 'S1'});
check(r.warehouseCalls === 1, 'double-call same tick with cached full destination resolves warehouse once, got ' + r.warehouseCalls);
check(r.transfers === 0, 'double-call same tick with cached full destination does not transfer');

r = runDeliverTwice({warehouseFree: 1000, transferResult: -8});
check(r.warehouseCalls === 1, 'double-call same tick after ERR_FULL resolves warehouse once, got ' + r.warehouseCalls);
check(r.transfers === 1, 'double-call same tick after ERR_FULL transfers once, got ' + r.transfers);
check(r.memory.storageDestination === undefined, 'ERR_FULL clears cached storageDestination');

// Mineral cargo rejects a cached exit link via the unified validDumpTarget and dumps to storage.
function runMineralWithExitLink() {
    Game.time += 1;
    state.warehouseCalls = 0;
    state.transfers = 0;
    state.lastTransferDest = null;
    state.lastTransferResource = null;
    state.transferResult = 0;
    objects = {};
    const colony = makeRoom('E1N1');
    rooms.E1N1 = colony;
    const warehouse = {
        id: 'S1',
        structureType: 'storage',
        my: true,
        store: makeStore(0, 1000),
    };
    const link = {
        id: 'L1',
        structureType: 'link',
        my: true,
        store: makeStore(0, 800),
    };
    colony.storage = warehouse;
    objects.S1 = warehouse;
    objects.L1 = link;
    const mineralStore = {H: 50};
    Object.defineProperties(mineralStore, {
        getUsedCapacity: {value: () => 50},
        getFreeCapacity: {value: () => 0},
        getCapacity: {value: () => 50},
    });
    const memory = {colony: 'E1N1', exitLink: 'L1', storageDestination: 'L1', other: {}};
    const creep = makeCreep(colony, memory, 25, 25, mineralStore);
    const ctx = {creep: creep, room: colony, store: creep.store, memory: memory};
    const origAllow = lootValue.allowExitLink;
    lootValue.allowExitLink = (store) => store.getUsedCapacity() === (store.energy || 0);
    try {
        Role.prototype.deliverResource.call(ctx);
    } finally {
        lootValue.allowExitLink = origAllow;
    }
    return {transfers: state.transfers, dest: state.lastTransferDest, resource: state.lastTransferResource};
}
const mineralResult = runMineralWithExitLink();
check(mineralResult.transfers === 1 && mineralResult.dest === 'S1' && mineralResult.resource === 'H',
    'mineral cargo rejects cached exitLink and dumps to storage');

// Non-SK pickup reads room.droppedEnergy only, never a raw find.
function runNonSkPickup() {
    Game.time += 1;
    state.findCalls = 0;
    state.withdrawCalls = 0;
    objects = {};
    const colony = makeRoom('E1N1');
    rooms.E1N1 = colony;
    const remote = makeRoom('E2N1', {
        droppedEnergy: [],
        find: () => {
            state.findCalls++;
            return [];
        },
    });
    rooms.E2N1 = remote;
    const memory = {colony: 'E1N1', other: {remoteRoom: 'E2N1', pickupX: 10, pickupY: 10}};
    const creep = makeCreep(remote, memory, 20, 20, makeStore(0, 50));
    const ctx = Object.assign(Object.create(Role.prototype), {creep: creep, room: remote, store: creep.store, memory: memory});
    return Role.prototype.findResource.call(ctx);
}
runNonSkPickup();
check(state.findCalls === 0, 'non-SK pickup does not call room.find, got ' + state.findCalls);

// Non-SK near-pad pickup withdraws from room.droppedEnergy, never room.find.
function runNonSkNearPickup() {
    Game.time += 1;
    state.findCalls = 0;
    state.withdrawCalls = 0;
    objects = {};
    const colony = makeRoom('E1N1');
    rooms.E1N1 = colony;
    const pile = {id: 'P1', pos: {x: 10, y: 10, roomName: 'E2N1'}, amount: 300, resourceType: 'energy'};
    const remote = makeRoom('E2N1', {
        droppedEnergy: [pile],
        find: () => {
            state.findCalls++;
            return [pile];
        },
    });
    rooms.E2N1 = remote;
    const memory = {colony: 'E1N1', other: {remoteRoom: 'E2N1', pickupX: 10, pickupY: 10}};
    const creep = makeCreep(remote, memory, 11, 11, makeStore(0, 50));
    const ctx = Object.assign(Object.create(Role.prototype), {creep: creep, room: remote, store: creep.store, memory: memory});
    return Role.prototype.findResource.call(ctx);
}
const nonSkNearResult = runNonSkNearPickup();
check(state.findCalls === 0, 'non-SK near-pad pickup does not call room.find, got ' + state.findCalls);
check(state.withdrawCalls === 1 && nonSkNearResult === true, 'non-SK near-pad pickup withdraws from droppedEnergy');

// SK pad overflow still comes from the raw find.
function runSkPickup() {
    Game.time += 1;
    state.findCalls = 0;
    state.withdrawCalls = 0;
    objects = {};
    const colony = makeRoom('E1N1');
    rooms.E1N1 = colony;
    const pile = {id: 'P1', pos: {x: 10, y: 10, roomName: 'E2N1'}, amount: 300, resourceType: 'energy'};
    const remote = makeRoom('E2N1', {
        memory: {sk: true},
        find: () => {
            state.findCalls++;
            return [pile];
        },
    });
    rooms.E2N1 = remote;
    const memory = {colony: 'E1N1', other: {remoteRoom: 'E2N1', pickupX: 10, pickupY: 10}};
    const creep = makeCreep(remote, memory, 20, 20, makeStore(0, 50));
    const ctx = Object.assign(Object.create(Role.prototype), {creep: creep, room: remote, store: creep.store, memory: memory});
    return Role.prototype.findResource.call(ctx);
}
const skResult = runSkPickup();
check(state.findCalls >= 1, 'SK pickup still scans raw dropped resources');
check(state.withdrawCalls === 1 && skResult === true, 'SK pad overflow pickup still withdraws');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('rh-dropoff-once-harness ok');
