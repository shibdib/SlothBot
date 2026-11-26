/*
 * LabTech per-tick room memo: the room-level boost-haul plan is computed once
 * per room per tick and shared by every labTech in that room. The memoized
 * path must give the same memory and intents as the unmemoized reference.
 * No Screeps VM. Run: node test/labtech-tickmemo-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE_LAB_TECH = path.join(ROOT, 'default/roles/role.labTech.js');
const origRequire = Module.prototype.require;

const planCalls = Object.create(null);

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
    'module.boostClaim': {
        claimRejectsResource: function () { return false; },
        // Counts planHaul calls per room so the once-per-tick rule can be asserted.
        planHaul: function (labs, roomName) {
            planCalls[roomName] = (planCalls[roomName] || 0) + 1;
            const none = {empty: null, mineral: null, energy: null};
            const room = Game.rooms[roomName];
            const mems = room && room.memory && room.memory._structureMemory;
            if (!labs || !mems) return none;
            for (let i = 0; i < labs.length; i++) {
                const lab = labs[i];
                const mem = lab && mems[lab.id];
                if (!mem || !mem.evict || !lab.mineralType) continue;
                return {
                    empty: {id: lab.id, resource: lab.mineralType, amount: lab.store[lab.mineralType] || 0},
                    mineral: null,
                    energy: null,
                };
            }
            for (let i = 0; i < labs.length; i++) {
                const lab = labs[i];
                const mem = lab && mems[lab.id];
                if (!mem || !mem.neededBoost) continue;
                const live = (mem.requestors && mem.requestors.length)
                    || (mem.preReservedFor && mem.preReservedFor.length);
                if (!live) continue;
                const have = lab.store[mem.neededBoost] || 0;
                const amount = Math.max(0, (mem.amount || 0) - have);
                if (amount > 0) {
                    return {empty: null, mineral: {id: lab.id, resource: mem.neededBoost, amount: amount}, energy: null};
                }
            }
            for (let i = 0; i < labs.length; i++) {
                const lab = labs[i];
                const mem = lab && mems[lab.id];
                if (!mem || !(mem.energyFor > 0)) continue;
                const have = lab.store[RESOURCE_ENERGY] || 0;
                if (mem.energyFor > have) {
                    return {empty: null, mineral: null, energy: {id: lab.id, amount: mem.energyFor - have}};
                }
            }
            return none;
        },
        mineralFree: function (lab, res) {
            if (lab && lab.store && typeof lab.store.getFreeCapacity === 'function') {
                const n = lab.store.getFreeCapacity(res);
                if (typeof n === 'number' && n > 0) return n;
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

const objects = {};
const heaps = {};

global.Game = {
    time: 1000,
    cpu: {getUsed: function () { return 0; }},
    creeps: {},
    rooms: {},
    getObjectById: function (id) { return objects[id] || null; },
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
global.OK = 0;
global.ERR_INVALID_TARGET = -7;
global.Resource = function Resource() {};
global.roomHeap = function (name) {
    if (!heaps[name]) heaps[name] = {};
    return heaps[name];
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

function resetPlanCalls() {
    for (const k of Object.keys(planCalls)) delete planCalls[k];
}

function resetWorld(time) {
    for (const k of Object.keys(objects)) delete objects[k];
    for (const k of Object.keys(heaps)) delete heaps[k];
    Game.rooms = {};
    Game.time = time;
    global.Memory = {};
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
        memory: {_structureMemory: {}},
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
        nuker: null,
        powerSpawn: null,
    };
    Game.rooms[name] = room;
    return room;
}

function makeCarry(cap) {
    const store = {};
    Object.defineProperties(store, {
        getCapacity: {value: function () { return cap; }},
        getFreeCapacity: {value: function () { return cap; }},
        getUsedCapacity: {value: function () { return 0; }},
    });
    return store;
}

// Records every intent so the memoized and reference runs can be compared.
function makeCreep(room, name, memory) {
    const log = [];
    return {
        name: name,
        room: room,
        memory: memory,
        log: log,
        spawning: false,
        pos: {x: 10, y: 10, isNearTo: function () { return true; }},
        store: makeCarry(800),
        say: function () {},
        idleFor: function (n) { log.push({op: 'idle', n: n}); },
        withdraw: function (t, res, amt) { log.push({op: 'withdraw', t: t.id, res: res, amt: amt}); return OK; },
        transfer: function (t, res, amt) { log.push({op: 'transfer', t: t.id, res: res, amt: amt}); return OK; },
        pickup: function (t) { log.push({op: 'pickup', t: t.id}); return OK; },
        drop: function (res) { log.push({op: 'drop', res: res}); return OK; },
        shibMove: function (t) { log.push({op: 'move', t: t && t.id}); },
    };
}

const SCENARIOS = ['none', 'mineral', 'evict', 'forceFill', 'energy', 'multi'];
const TECH_COUNTS = [1, 2, 3];
const ROOM_COUNTS = [1, 2];
const SEEDS = [0, 1];

function boostFor(r) {
    return r === 0 ? 'XGH2O' : 'XLHO2';
}

function buildWorld(time, scn, techCount, roomCount, seed) {
    resetWorld(time);
    const world = {rooms: [], creeps: []};
    for (let r = 0; r < roomCount; r++) {
        const name = 'R' + (r + 1) + 'N1';
        const boost = boostFor(r);
        const contents = {energy: 50000 + seed * 100};
        contents[boost] = 5000;
        const storage = structure(name + '-s', 'storage', contents, 500000);
        const terminal = structure(name + '-t', 'terminal', {energy: 1000}, 200000);
        const labs = [];
        for (let i = 0; i < 3; i++) {
            const id = name + '-lab' + i;
            const lab = {id: id, structureType: 'lab', mineralType: undefined, store: makeStore({}, 3000)};
            objects[id] = lab;
            labs.push(lab);
        }
        const room = makeRoom(name, {storage: storage, terminal: terminal, labs: labs});
        const mems = room.memory._structureMemory;
        const amount = 1000 + seed * 50;
        if (scn === 'mineral' || scn === 'forceFill') {
            mems[labs[0].id] = {neededBoost: boost, amount: amount, requestors: ['c' + r]};
            if (scn === 'forceFill') mems[labs[0].id].forceFill = true;
        }
        if (scn === 'evict') {
            labs[0].mineralType = 'G';
            labs[0].store = makeStore({G: 200}, 2800);
            mems[labs[0].id] = {evict: true, neededBoost: boost, amount: amount, requestors: ['c' + r]};
        }
        if (scn === 'energy') {
            mems[labs[0].id] = {energyFor: 2000};
        }
        if (scn === 'multi') {
            mems[labs[0].id] = {neededBoost: boost, amount: amount, requestors: ['c' + r]};
            mems[labs[1].id] = {energyFor: 1500};
        }
        world.rooms.push(room);
        for (let t = 0; t < techCount; t++) {
            const memory = {role: 'labTech'};
            if (scn === 'forceFill') {
                // A non-lab haul that only a forced boost fill may preempt.
                memory.tasks = [{withdrawTarget: storage.id, deliveryTarget: terminal.id, resource: RESOURCE_ENERGY, amount: 100}];
            }
            world.creeps.push(makeCreep(room, name + '-tech' + t, memory));
        }
    }
    return world;
}

function runAll(world) {
    for (const c of world.creeps) new RoleLabTech(c);
}

function snap(world) {
    return JSON.stringify(world.creeps.map(function (c) {
        return {name: c.name, memory: c.memory, log: c.log};
    }));
}

// Behavioural checks on the memoized run: right mineral, right lab, own room only.
function checkScenario(scn, world, label) {
    world.creeps.forEach(function (c) {
        const roomName = c.room.name;
        const boost = roomName === 'R1N1' ? 'XGH2O' : 'XLHO2';
        const lab0 = roomName + '-lab0';
        const tasks = c.memory.tasks || [];
        tasks.forEach(function (t) {
            assert(t.withdrawTarget.indexOf(roomName) === 0 && t.deliveryTarget.indexOf(roomName) === 0,
                label + ': task for ' + c.name + ' stays in its own room');
        });
        if (scn === 'mineral' || scn === 'forceFill') {
            assert(tasks.length > 0 && tasks[0].resource === boost && tasks[0].deliveryTarget === lab0,
                label + ': ' + c.name + ' hauls ' + boost + ' into ' + lab0);
        }
        if (scn === 'evict') {
            assert(tasks.length > 0 && tasks[0].resource === 'G' && tasks[0].deliveryTarget === roomName + '-s',
                label + ': ' + c.name + ' empties the wrong mineral into storage');
        }
        if (scn === 'energy') {
            assert(tasks.length > 0 && tasks[0].resource === RESOURCE_ENERGY && tasks[0].deliveryTarget === lab0,
                label + ': ' + c.name + ' tops up lab energy');
        }
        if (scn === 'multi') {
            assert(tasks.length > 0 && tasks[0].resource === boost,
                label + ': ' + c.name + ' prefers the boost fill over energy');
        }
    });
}

// Grid: memoized run must equal the unmemoized reference for every case.
let comparisons = 0;
for (const scn of SCENARIOS) {
    for (const techs of TECH_COUNTS) {
        for (const rooms of ROOM_COUNTS) {
            for (const seed of SEEDS) {
                const label = [scn, 't' + techs, 'r' + rooms, 's' + seed].join(' ');
                const time = 7000 + comparisons;

                RoleLabTech.setTickMemoEnabled(false);
                const ref = buildWorld(time, scn, techs, rooms, seed);
                runAll(ref);
                const refSnap = snap(ref);

                RoleLabTech.setTickMemoEnabled(true);
                resetPlanCalls();
                const memo = buildWorld(time, scn, techs, rooms, seed);
                runAll(memo);
                const memoSnap = snap(memo);

                assert(refSnap === memoSnap, label + ': memoized run differs from the reference');
                for (const r of memo.rooms) {
                    assert((planCalls[r.name] || 0) <= 1,
                        label + ': planHaul ran ' + (planCalls[r.name] || 0) + ' times for ' + r.name + ' in one tick');
                }
                checkScenario(scn, memo, label);
                comparisons++;
            }
        }
    }
}

// planHaul runs once per room per tick, and again after Game.time advances.
(function testOncePerRoomPerTick() {
    RoleLabTech.setTickMemoEnabled(true);
    resetPlanCalls();
    const world = buildWorld(9000, 'mineral', 3, 2, 0);
    runAll(world);
    assert(planCalls.R1N1 === 1, 'planHaul runs once for R1N1 across three techs, got ' + planCalls.R1N1);
    assert(planCalls.R2N1 === 1, 'planHaul runs once for R2N1 across three techs, got ' + planCalls.R2N1);
    Game.time = 9001;
    runAll(world);
    assert(planCalls.R1N1 === 2, 'planHaul runs again for R1N1 after Game.time advances, got ' + planCalls.R1N1);
    assert(planCalls.R2N1 === 2, 'planHaul runs again for R2N1 after Game.time advances, got ' + planCalls.R2N1);
})();

// Two rooms never share a plan: each room's boost is its own.
(function testRoomsDoNotShare() {
    RoleLabTech.setTickMemoEnabled(true);
    const world = buildWorld(9500, 'mineral', 1, 2, 1);
    runAll(world);
    const r1 = world.creeps[0].memory.tasks || [];
    const r2 = world.creeps[1].memory.tasks || [];
    assert(r1.length > 0 && r1[0].resource === 'XGH2O' && r1[0].deliveryTarget === 'R1N1-lab0',
        'R1N1 keeps its own XGH2O fill, got ' + JSON.stringify(r1[0]));
    assert(r2.length > 0 && r2[0].resource === 'XLHO2' && r2[0].deliveryTarget === 'R2N1-lab0',
        'R2N1 keeps its own XLHO2 fill, got ' + JSON.stringify(r2[0]));
})();

if (failed) {
    console.error(failed + ' failed');
    console.error('labtech-tickmemo-harness: FAIL');
    process.exit(1);
}
console.log('labtech-tickmemo-harness: PASS (' + comparisons + ' grid cases)');
process.exit(0);
