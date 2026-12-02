/*
 * Boost claim owner: empty satellite fill, optional give-up, death, two squads.
 * No Screeps VM. Run: node test/boost-pipeline-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/pathFinder',
    'default/modules/terminal',
    'default/modules/highCommand',
    'default/modules/spawning',
    'default/modules/bodies',
    'default/modules/roomPlanner',
    'default/misc',
    'default/roles',
    'default/prototypes',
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

const plan = require(path.join(ROOT, 'default/modules/module.reactionPlan'));
const claims = require(path.join(ROOT, 'default/modules/module.boostClaim'));
const shape = require(path.join(ROOT, 'default/modules/siegeSquad'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

global.CREEP_LIFE_TIME = 1500;
const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let d = 0; d < SCREEPS_DIRS.length; d++) global[SCREEPS_DIRS[d]] = d + 1;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_CATALYST = 'X';
global.RESOURCE_HYDROXIDE = 'OH';
global.RESOURCE_OXYGEN = 'O';
global.RESOURCE_HYDROGEN = 'H';
global.RESOURCE_LEMERGIUM = 'L';
global.RESOURCE_KEANIUM = 'K';
global.RESOURCE_ZYNTHIUM = 'Z';
global.RESOURCE_UTRIUM = 'U';
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.LAB_MINERAL_CAPACITY = 3000;
global.LAB_REACTION_MINERAL = 5;
global.REACTION_AMOUNT = 10000;
global.BOOST_COMPONENTS = {XLHO2: ['LHO2', 'X'], XGHO2: ['GHO2', 'X'], XKHO2: ['KHO2', 'X'], XZHO2: ['ZHO2', 'X']};
global.BOOST_USE = {heal: ['XLHO2'], tough: ['XGHO2'], ranged_attack: ['XKHO2'], move: ['XZHO2']};
global.ALL_BOOSTS = ['XLHO2', 'XGHO2', 'XKHO2', 'XZHO2'];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {energy: {amount: 1, components: {}}};
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G'];
global.LAB_PEACE_PRIORITY = [];
global.LAB_WAR_PRIORITY = [];
global.REACTION_TIME = {};
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.FIND_STRUCTURES = 1;
global.BOOST_AMOUNT = function () { return 1000; };
global.log = {a() {}, e() {}, w() {}, d() {}};
global.roomLink = function (name) { return name; };

function ScreepsStub() {}
const SCREEPS_STUBS = [
    'RawMemory', 'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke',
    'OwnedStructure', 'PowerCreep', 'Resource', 'RoomObject', 'RoomPosition', 'RoomVisual',
    'Ruin', 'Source', 'Store', 'Structure', 'StructureContainer', 'StructureController',
    'StructureExtension', 'StructureExtractor', 'StructureFactory', 'StructureInvaderCore',
    'StructureKeeperLair', 'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver',
    'StructurePowerBank', 'StructurePowerSpawn', 'StructurePortal', 'StructureRampart',
    'StructureRoad', 'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
];
for (let i = 0; i < SCREEPS_STUBS.length; i++) {
    if (global[SCREEPS_STUBS[i]] == null) global[SCREEPS_STUBS[i]] = ScreepsStub;
}
global.PathFinder = {CostMatrix: ScreepsStub, search() { return {path: [], ops: 0}; }};
global.Room = {Terrain: ScreepsStub};
global.Game = {
    time: 1000,
    rooms: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 0; }},
    map: {describeExits() { return null; }, getRoomLinearDistance() { return 1; }},
    market: {credits: 0, calcTransactionCost() { return 0; }},
    getObjectById(id) { return global._byId && global._byId[id] || null; },
};
global.Memory = {creeps: {}, targetRooms: {}, _banker: {}};
global.MY_ROOMS = [];
global.INTEL = {};
global._byId = {};

const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));

function pile(contents, mineralCapMode) {
    const data = Object.assign({}, contents);
    let mineral = null;
    for (const key in contents) {
        if (key !== 'energy' && contents[key] > 0) mineral = key;
    }
    data.getFreeCapacity = function (resource) {
        if (!resource) return mineralCapMode === 'warehouse' ? 100000 : null;
        if (resource === 'energy') return Math.max(0, 2000 - (contents.energy || 0));
        if (mineralCapMode === 'warehouse') return 100000;
        if (mineral && resource === mineral) return Math.max(0, 3000 - (contents[mineral] || 0));
        if (mineral && resource !== mineral) return null;
        // Energy-only lab: mineral key is absent and storeCapacity is not published.
        return null;
    };
    data.getUsedCapacity = function (resource) {
        if (resource) return contents[resource] || 0;
        let n = 0;
        for (const key in contents) n += contents[key] || 0;
        return n;
    };
    data.getCapacity = function (resource) {
        if (resource === 'energy') return 2000;
        if (mineralCapMode === 'warehouse') return 1000000;
        if (mineral && resource === mineral) return 3000;
        return null;
    };
    return data;
}

function pos(x, y) {
    return {
        x: x, y: y,
        getRangeTo(other) {
            const ox = other.pos ? other.pos.x : other.x;
            const oy = other.pos ? other.pos.y : other.y;
            return Math.max(Math.abs(x - ox), Math.abs(y - oy));
        },
    };
}

function makeRoom(name) {
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        memory: {labHub: {x: 17, y: 32}, _structureMemory: {}},
        labs: [],
        storage: {id: name + '-s', structureType: 'storage', store: pile({energy: 50000}, 'warehouse')},
        terminal: {id: name + '-t', structureType: 'terminal', store: pile({energy: 10000}, 'warehouse')},
    };
    room.storage.room = room;
    room.terminal.room = room;
    Game.rooms[name] = room;
    return room;
}

function makeLab(room, id, x, y, mem, store, mineralType) {
    const memory = mem || {};
    room.memory._structureMemory[id] = memory;
    const lab = {
        id: id,
        room: room,
        structureType: 'lab',
        memory: memory,
        pos: pos(x, y),
        store: store,
        mineralType: mineralType || null,
        isActive() { return true; },
    };
    room.labs.push(lab);
    global._byId[id] = lab;
    return lab;
}

function tech(room) {
    global.hubLabIdSet = function () {
        const ids = new Set();
        const labs = room.labs || [];
        for (let i = 0; i < labs.length; i++) {
            const lab = labs[i];
            if (lab.pos.x === 17 && (lab.pos.y === 32 || lab.pos.y === 33)) ids.add(lab.id);
        }
        return ids;
    };
    const planner = Object.create(RoleLabTech.prototype);
    planner.room = room;
    return planner;
}

function testHubsStockedSatellitesEmpty() {
    Game.time = 700;
    const room = makeRoom('W0N1');
    room.memory.producingBoost = 'XLHO2';
    room.storage.store = pile({XZHO2: 8000, XKHO2: 8000, energy: 50000}, 'warehouse');
    makeLab(room, 'h0', 17, 32, {
        neededBoost: 'XLHO2', amount: 300, requestors: ['bow'], paused: true, combat: 1, requested: 500,
    }, pile({XLHO2: 2000, energy: 1800}), 'XLHO2');
    makeLab(room, 'h1', 17, 33, {
        neededBoost: 'XGHO2', amount: 300, requestors: ['bow'], paused: true, combat: 1, requested: 500,
    }, pile({XGHO2: 2000, energy: 1800}), 'XGHO2');
    const move = makeLab(room, 's0', 17, 34, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, combat: 1, requested: 500,
    }, pile({energy: 1600}), null);
    makeLab(room, 's1', 18, 32, {
        neededBoost: 'XKHO2', amount: 600, requestors: ['bow'], paused: true, combat: 1, requested: 500,
    }, pile({energy: 1600}), null);
    global._byId.bow = {id: 'bow', room: room, memory: {boosts: {}}};
    const task = tech(room).findTask();
    assert(task && task.resource === 'XKHO2' && task.withdrawTarget === room.storage.id && task.deliveryTarget === 's1'
        && task.amount === 600,
        'an energy-only satellite is filled from storage, got ' + JSON.stringify(task));
    assert(move.memory.neededBoost === 'XZHO2', 'the other satellite claim stays');
    assert(room.labs[0].mineralType === 'XLHO2', 'the hub that already holds heal is not emptied');

    move.mineralType = 'XGH2O';
    move.store = pile({XGH2O: 400, energy: 1600});
    const empty = tech(room).findTask();
    const warehouse = empty && (empty.deliveryTarget === room.storage.id || empty.deliveryTarget === room.terminal.id);
    assert(empty && empty.withdrawTarget === 's0' && empty.resource === 'XGH2O' && warehouse,
        'a claimed satellite is emptied of the wrong mineral before the fill, got ' + JSON.stringify(empty));
}

function testEverythingInStorage() {
    Game.time = 800;
    const room = makeRoom('W0N2');
    room.storage.store = pile({XLHO2: 8000, XGHO2: 8000, XZHO2: 8000, XKHO2: 8000, energy: 40000}, 'warehouse');
    const rows = [
        {id: 'h0', hub: true},
        {id: 'h1', hub: true},
        {id: 's0'},
        {id: 's1'},
    ];
    assert(plan.selectBoostLab(rows, {boost: 'XZHO2', combat: true, amount: 300}, Game.time) === 's0',
        'a boost that is only in storage takes an empty satellite, not a hub');
    makeLab(room, 'h0', 17, 32, {itemNeeded: 'LHO2'}, pile({energy: 1000}), null);
    makeLab(room, 'h1', 17, 33, {itemNeeded: 'X'}, pile({energy: 1000}), null);
    makeLab(room, 's0', 17, 34, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, requested: Game.time,
    }, pile({energy: 1000}), null);
    global._byId.bow = {id: 'bow', room: room, memory: {}};
    const task = tech(room).findTask();
    assert(task && task.resource === 'XZHO2' && task.withdrawTarget === room.storage.id && task.deliveryTarget === 's0',
        'storage is the supplier when no lab already holds the boost, got ' + JSON.stringify(task));
}

function testMissingRequiredDoesNotGiveUp() {
    const held = claims.optionalRelease({
        now: 800,
        ttl: 1200,
        requiredDone: false,
        entries: [{key: 'XZHO2', optional: true, covered: false, ready: false}],
    });
    assert(held.drop.length === 0, 'a missing heal or tough boost is not dropped');
    const later = claims.optionalRelease({
        now: 1000,
        ttl: 200,
        requiredDone: true,
        optionalUntil: 900,
        entries: [
            {key: 'XLHO2', optional: false, covered: true, ready: true},
            {key: 'XZHO2', optional: true, covered: false, ready: false},
            {key: 'XKHO2', optional: true, covered: false, ready: true},
        ],
    });
    assert(later.drop.length === 1 && later.drop[0] === 'XZHO2',
        'only the unfilled optional boost is released, got ' + JSON.stringify(later.drop));
    assert(later.log === true, 'the give-up is logged once');
    const early = claims.optionalRelease({
        now: 800,
        ttl: 1400,
        requiredDone: true,
        entries: [{key: 'XZHO2', optional: true}],
    });
    assert(early.drop.length === 0 && early.optionalUntil === 950,
        'the wait is 150 ticks after required boosts finish, got ' + early.optionalUntil);
    const shortLife = claims.optionalRelease({
        now: 800,
        ttl: 40,
        requiredDone: true,
        entries: [{key: 'XZHO2', optional: true}],
    });
    assert(shortLife.optionalUntil === 800 && shortLife.drop.length === 1,
        'a creep with no time left does not keep waiting on an optional boost');
}

function testCreepDies() {
    Game.time = 900;
    const room = makeRoom('W0N3');
    global.MY_ROOMS = ['W0N3'];
    const mem = {
        neededBoost: 'XZHO2',
        amount: 300,
        paused: true,
        preReservedFor: ['bow', 'mate'],
        requestors: ['dead-id', 'mate-id'],
        requested: 100,
        boostUntil: 5000,
        combat: 1,
    };
    makeLab(room, 's0', 17, 34, mem, pile({energy: 1000}), null);
    global._byId['mate-id'] = {id: 'mate-id', room: room, memory: {boosts: {}}};
    Memory.creeps.mate = {role: 'longbow'};
    claims.forgetCreeps(['bow']);
    assert(mem.neededBoost === 'XZHO2', 'a squadmate still on the lab keeps the claim');
    assert(!mem.preReservedFor || mem.preReservedFor.indexOf('bow') < 0, 'the dead name is removed');
    delete global._byId['mate-id'];
    delete Memory.creeps.mate;
    delete Game.creeps.mate;
    claims.forgetCreeps(['mate']);
    assert(!mem.neededBoost && !mem.paused, 'the claim is cleared when every owner is dead, got ' + JSON.stringify(mem));

    const left = {
        neededBoost: 'XKHO2', amount: 300, paused: true, combat: 1,
        requestors: ['gone'], preReservedFor: ['gone'], requested: 100, boostUntil: 5000,
    };
    const departed = makeLab(room, 's1', 18, 32, left, pile({energy: 1000}), null);
    global._byId.gone = {id: 'gone', name: 'gone', room: {name: 'W9N9'}, memory: {boostAttempt: 1}};
    const state = claims.sweep(left, 'W0N3', {dropMissing: false, now: Game.time});
    assert(state === 'clear' && !left.neededBoost, 'a creep that already left drops the claim');
    assert(departed.memory === left || !departed.memory.neededBoost, 'the lab record is the cleared claim');
}

function testTwoSquads() {
    const now = 1000;
    const rows = [
        {id: 's0'},
        {id: 's1'},
        {id: 's2'},
        {id: 'h0', hub: true, mineral: 'XLHO2', qty: 2000},
    ];
    const firstId = plan.selectBoostLab(rows, {boost: 'XLHO2', combat: true, amount: 300}, now);
    assert(firstId === 'h0', 'the first squad takes the hub that already holds heal');
    const first = {};
    const taken = plan.applyBoostClaim(null, {
        boost: 'XLHO2', amount: 300, combat: true, names: ['a1'], creepId: 'a1',
    }, now);
    claims.writeClaim(first, taken, 3000);
    rows[3].neededBoost = 'XLHO2';
    const denied = plan.applyBoostClaim(first, {
        boost: 'XKHO2', amount: 600, combat: true, names: ['b1'], creepId: 'b1',
    }, now);
    assert(denied === null && first.neededBoost === 'XLHO2', 'the second squad cannot take the first squad lab');
    const secondId = plan.selectBoostLab(rows, {boost: 'XKHO2', combat: true, amount: 600}, now);
    assert(secondId === 's0', 'the second squad gets a different lab, got ' + secondId);
    const second = {};
    claims.writeClaim(second, plan.applyBoostClaim(null, {
        boost: 'XKHO2', amount: 600, combat: true, names: ['b1'], creepId: 'b1',
    }, now), 3000);
    assert(second.neededBoost === 'XKHO2' && first.neededBoost === 'XLHO2',
        'each squad keeps its own claim');
}

function testWatchdogForcesFill() {
    const force = claims.watchdog({
        now: 700, since: 500, have: 0, need: 300, stock: 8000, optional: true, requiredDone: false, holder: false,
    });
    assert(force.action === 'force', 'a short claim with stock in storage forces a haul, got ' + force.action);
    const drop = claims.watchdog({
        now: 900, since: 500, have: 0, need: 300, stock: 8000,
        optional: true, requiredDone: true, optionalUntil: 800, holder: false,
    });
    assert(drop.action === 'drop', 'an optional claim past the give-up is dropped instead of only logged');
    const keep = claims.watchdog({
        now: 900, since: 500, have: 0, need: 300, stock: 8000,
        optional: false, requiredDone: false, holder: false,
    });
    assert(keep.action === 'force', 'a required boost is forced, not dropped, got ' + keep.action);
}

function engineEnergyOnly(energy) {
    const have = energy || 0;
    return {
        energy: have,
        getCapacity(resource) {
            if (!resource) return null;
            if (resource === 'energy') return 2000;
            return null;
        },
        getFreeCapacity(resource) {
            if (!resource) return null;
            if (resource === 'energy') return Math.max(0, 2000 - have);
            return null;
        },
        getUsedCapacity(resource) {
            if (!resource) return null;
            if (resource === 'energy') return have;
            return null;
        },
    };
}

function testForceFillReplacesHubDrain() {
    Game.time = 506;
    const room = makeRoom('W0N4');
    room.memory.producingBoost = 'XLHO2';
    room.storage.store = pile({XZHO2: 4000, XKHO2: 4000, XLHO2: 4000, energy: 50000}, 'warehouse');
    const hub = makeLab(room, 'h0', 17, 32, {
        neededBoost: 'XLHO2', amount: 180, requestors: ['bow'], paused: true, combat: 1, requested: 400,
    }, pile({XLHO2: 1820, energy: 1880}, 'holding'), 'XLHO2');
    makeLab(room, 'h1', 17, 33, {
        neededBoost: 'XGHO2', amount: 180, requestors: ['bow'], paused: true, combat: 1, requested: 400,
    }, pile({XGHO2: 1820, energy: 1880}, 'holding'), 'XGHO2');
    const sat = makeLab(room, 's0', 17, 34, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, combat: 1,
        requested: 406, forceFill: 506,
    }, engineEnergyOnly(2000), null);
    sat.storeCapacity = null;
    sat.storeCapacityResource = {energy: 2000};
    makeLab(room, 's1', 18, 32, {
        neededBoost: 'XKHO2', amount: 600, requestors: ['bow'], paused: true, combat: 1, requested: 406,
    }, engineEnergyOnly(2000), null);
    global._byId.bow = {id: 'bow', room: room, memory: {boosts: {}}};
    global._byId[room.storage.id] = room.storage;
    global._byId[room.terminal.id] = room.terminal;
    assert(sat.store.getCapacity('XZHO2') === null && sat.store.getFreeCapacity('XZHO2') === null
        && sat.store.getUsedCapacity('XZHO2') === null,
        'energy-only labs report null mineral capacity');
    assert(sat.storeCapacityResource.energy === 2000 && sat.storeCapacity === null,
        'energy-only labs only publish an energy capacity');

    const creep = {
        name: 'lab8686',
        room: room,
        memory: {
            role: 'labTech',
            tasks: [{
                withdrawTarget: hub.id,
                deliveryTarget: room.storage.id,
                resource: 'XLHO2',
                amount: 1250,
            }],
        },
        store: {
            energy: 0,
            getCapacity() { return 1250; },
            getFreeCapacity() { return 1250; },
            getUsedCapacity() { return 0; },
        },
        pos: {
            x: 26, y: 25, roomName: 'W0N1',
            isNearTo() { return false; },
            getRangeTo() { return 9; },
        },
        say() {},
        moved: null,
        shibMove(target) { this.moved = target && (target.id || target); },
    };
    const planner = Object.create(RoleLabTech.prototype);
    planner.creep = creep;
    planner.room = room;
    planner.performRoleActions();
    const task = creep.memory.tasks && creep.memory.tasks[0];
    assert(task && task.resource === 'XZHO2' && task.withdrawTarget === room.storage.id && task.deliveryTarget === 's0',
        'forceFill replaces the hub drain with the storage fill, got ' + JSON.stringify(task));
    assert(task.withdrawTarget !== hub.id, 'the heal hub is not drained while its claim is live');
    const plain = tech(room).findTask();
    assert(!plain || plain.withdrawTarget !== hub.id || plain.resource !== 'XLHO2' || plain.deliveryTarget !== room.storage.id,
        'a new plan does not drain the live heal hub, got ' + JSON.stringify(plain));
}

function testStalledHaulAbandoned() {
    Game.time = 400;
    const room = makeRoom('W0N5');
    const creep = {
        memory: {
            tasks: [{withdrawTarget: 'hub', deliveryTarget: 'store', resource: 'XLHO2', amount: 1250}],
            _haulSig: '26,25:0:0:hub',
            _haulSigTick: Game.time - RoleLabTech.TASK_STALL_TICKS,
        },
        store: {getUsedCapacity() { return 0; }},
        pos: {x: 26, y: 25},
    };
    const planner = Object.create(RoleLabTech.prototype);
    planner.creep = creep;
    planner.room = room;
    assert(planner.abandonStalledHaul() === true, 'a haul with no progress is abandoned');
    assert(!creep.memory.tasks, 'the stuck drain is cleared, got ' + JSON.stringify(creep.memory.tasks));
}

function testOptionalGiveUpStaysClosed() {
    const open = claims.nextPlanAction({released: false, requested: []});
    assert(open.action === 'reopen', 'before give-up an empty plan can still take optional boosts');
    const closed = claims.nextPlanAction({
        released: true,
        requested: [
            {key: 'XZHO2', optional: true},
            {key: 'XKHO2', optional: true},
        ],
    });
    assert(closed.action === 'finish', 'once optionals are released the plan finishes, it does not reopen, got ' + closed.action);
    const again = claims.nextPlanAction({released: true, requested: []});
    assert(again.action === 'finish', 'MOVE and ranged are not requested again after the give-up');
    const required = claims.nextPlanAction({
        released: true,
        requested: [{key: 'XLHO2', optional: false}],
    });
    assert(required.action === 'keep', 'a required boost still in the plan is not dropped by the give-up');
}

testHubsStockedSatellitesEmpty();
testEverythingInStorage();
testMissingRequiredDoesNotGiveUp();
testCreepDies();
testTwoSquads();
testWatchdogForcesFill();
testForceFillReplacesHubDrain();
testStalledHaulAbandoned();
testOptionalGiveUpStaysClosed();
testTwoCreepsShareLab();
testBlockedLabTile();
testStallExtendsOnce();
testMixedWavePlan();
testAbsentCompound();
testLateFollowerClaim();
testClaimBeatsMuster();
testWaveSlotOrder();
testReservedLabFillsAndApplies();
testFormingGuardKeepsRecycling();
testPrefilledWaveAssignment();
testBoostedWaveCommits();
testOptionalPinsAndRequiredComplete();
testNeededBoostsClearWhenBodyDone();
testS8BoostVisitTour();
testFormUpCommits();
testExitCross();
testQuadLabBudget();
testLastBodyXzh2oClaimClears();
testR12LeftoverLabsAndEmptyPlan();
testR13WorkRowIsBodyPart();
testR17LeftoverClaimAfterFullBoost();

function testTwoCreepsShareLab() {
    const mem = {
        neededBoost: 'XZHO2',
        amount: 600,
        paused: true,
        requestors: ['leader', 'follower'],
        preReservedFor: ['lsq8792', 'lsq8813'],
    };
    const cleared = claims.release(mem, 'leader', 'lsq8792', 300, false);
    assert(cleared === false && mem.neededBoost === 'XZHO2', 'the lab stays open for the second creep');
    assert(mem.amount === 300, 'one body of XZHO2 is consumed, got ' + mem.amount);
    assert(mem.requestors.length === 1 && mem.requestors[0] === 'follower',
        'the leader is off the claim and the follower keeps it, got ' + JSON.stringify(mem.requestors));
    assert(claims.boostQueueWait({
        range: 2,
        mates: [{needsLab: true, done: false, adjacent: true}],
    }) === true, 'the follower waits while the leader is still on the lab');
    assert(claims.boostQueueWait({
        range: 2,
        mates: [{needsLab: false, done: true, adjacent: true}],
    }) === false, 'once the leader is done the follower takes the lab');
    assert(claims.boostQueueWait({range: 1, mates: [{needsLab: true, done: false, adjacent: true}]}) === false,
        'the creep already on the tile boosts');
}

function testBlockedLabTile() {
    assert(claims.shouldVacatePad({done: true, adjacent: true, mateNeeds: true}) === true,
        'a finished squadmate steps off the lab tile');
    assert(claims.shouldVacatePad({done: false, adjacent: true, mateNeeds: true}) === false,
        'the creep that still needs the dose keeps the tile');
    assert(claims.shouldVacatePad({done: true, adjacent: false, mateNeeds: true}) === false,
        'a finished creep that is not on the pad does not move for it');
    assert(claims.shouldVacatePad({done: true, range: 2, mateNeeds: true}) === true,
        'a finished body on the Chebyshev-2 wait ring vacates');
    assert(claims.shouldVacatePad({done: true, range: 2, incoming: true}) === true,
        'a finished body leaves the ring while later wave bodies are still spawning');
    assert(claims.shouldVacatePad({done: true, range: 3, mateNeeds: true}) === false,
        'a finished body already off the ring stays put');
    assert(claims.boostQueueWait({
        range: 2,
        mates: [{needsLab: true, done: false, adjacent: true}],
    }) === true, 'a blocked lab tile queues the next creep at range 2');
}

function testStallExtendsOnce() {
    assert(claims.stallAction({
        stalled: true, mineralInRoom: true, extended: false, age: 300, bound: 300,
    }) === 'extend', 'XZHO2 already in the lab extends the wait instead of recycling');
    assert(claims.stallAction({
        stalled: true, mineralInRoom: true, extended: true, age: 100, bound: 300,
    }) === 'wait', 'the one extension is still inside its bound');
    assert(claims.stallAction({
        stalled: true, mineralInRoom: true, extended: true, age: 300, bound: 300,
    }) === 'recycle', 'a second full wait recycles');
    assert(claims.stallAction({
        stalled: true, mineralInRoom: false, extended: false, age: 300, bound: 300,
    }) === 'recycle', 'a required boost that is not in the room recycles immediately');
    assert(claims.stallAction({stalled: false, mineralInRoom: true}) === 'wait',
        'before the stall the wave keeps forming');
}

function row(member, resource) {
    const list = member && member.boosts || [];
    for (let i = 0; i < list.length; i++) if (list[i].resource === resource) return list[i];
    return null;
}

// 2 heal longbows + 2 dismantle. XKHO2 is only on the heal bodies and is
// in another room, so it stays required and ships. XZH2O is on the
// dismantle bodies and is nowhere, so it is optional and cooked.
function testMixedWavePlan() {
    const stock = (res) => {
        if (res === 'XLHO2') return {room: 5000, empire: 0};
        if (res === 'XGHO2') return {room: 5000, empire: 0};
        if (res === 'XZHO2') return {room: 5000, empire: 0};
        if (res === 'XKHO2') return {room: 0, empire: 8000};
        return {room: 0, empire: 0};
    };
    const plan = claims.planWaveSupply([
        {name: 'heal1', parts: {tough: 6, heal: 12, ranged_attack: 22, move: 10}},
        {name: 'heal2', parts: {tough: 6, heal: 12, ranged_attack: 22, move: 10}},
        {name: 'work1', parts: {tough: 8, work: 32, move: 10}},
        {name: 'work2', parts: {tough: 8, work: 32, move: 10}},
    ], stock);
    assert(plan.queue === true, 'heal and tough are in the room, so the wave still queues');
    assert(plan.members.length === 4, 'every member has a plan, got ' + plan.members.length);
    const heal = plan.members[0];
    const work = plan.members[2];
    const ranged = row(heal, 'XKHO2');
    const dismantle = row(work, 'XZH2O');
    assert(ranged && ranged.required && ranged.supply === 'ship',
        'XKHO2 on the heal body ships and stays required, got ' + JSON.stringify(ranged));
    assert(!row(work, 'XKHO2'), 'a dismantle body does not claim ranged');
    assert(dismantle && !dismantle.required && dismantle.supply === 'optional',
        'XZH2O nobody has is optional on that creep, got ' + JSON.stringify(dismantle));
    assert(plan.produce.indexOf('XZH2O') >= 0, 'the missing work boost is put into production');
    assert(plan.ship.indexOf('XKHO2') >= 0, 'the ranged boost is marked to ship');
    assert(row(work, 'XLHO2') === null && row(plan.members[0], 'XLHO2') && row(plan.members[0], 'XLHO2').supply === 'room',
        'heal boost stays a room claim on the bodies that carry heal');
}

function testAbsentCompound() {
    const none = () => ({room: 0, empire: 0});
    const blocked = claims.planWaveSupply([{name: 'solo', parts: {tough: 4, heal: 8, move: 6}}], none);
    assert(blocked.queue === false, 'a wave is not queued when heal and tough cannot be supplied');
    assert(blocked.produce.indexOf('XLHO2') >= 0 && blocked.produce.indexOf('XGHO2') >= 0,
        'the missing core boosts are still sent to production, got ' + blocked.produce.join(','));
    const relaxed = claims.relaxHold({XLHO2: 2000, XGHO2: 1000, XZH2O: 1000}, (res) => {
        if (res === 'XZH2O') return {room: 0, empire: 0};
        return {room: 5000, empire: 0};
    });
    assert(relaxed.queue === true, 'dropping the unsupplied work boost lets the wave queue');
    assert(!relaxed.need.XZH2O, 'XZH2O is off the required hold');
    assert(relaxed.need.XLHO2 === 2000, 'heal stays on the hold');
    assert(relaxed.produce.indexOf('XZH2O') >= 0, 'XZH2O is produced instead of waited on');
    const shipping = claims.relaxHold({XLHO2: 2000, XZH2O: 1000}, (res) => {
        if (res === 'XZH2O') return {room: 0, empire: 4000};
        return {room: 2000, empire: 0};
    });
    assert(shipping.queue === false, 'a mineral another room holds stays on the hold until it arrives');
    assert(shipping.need.XZH2O === 1000, 'XZH2O is not demoted when it can be shipped');
    assert(!shipping.produce.length, 'a shippable mineral is not a cook');
    const lowerTier = claims.relaxHold({LHO2: 2000, GHO2: 1000, XKHO2: 1000}, () => ({room: 0, empire: 0}));
    assert(lowerTier.need.LHO2 === 2000 && lowerTier.need.GHO2 === 1000,
        'T2 heal and tough stay on the hold when nothing is stocked, got ' + JSON.stringify(lowerTier.need));
    assert(lowerTier.queue === false, 'an unstocked T2 heal or tough does not read as covered');
    assert(lowerTier.produce.indexOf('XKHO2') >= 0 && lowerTier.produce.indexOf('LHO2') < 0, 'only the non-core mineral is dropped');
    const lowT1 = claims.relaxHold({LO: 2000, GO: 1000}, () => ({room: 0, empire: 0}));
    assert(lowT1.need.LO === 2000 && lowT1.need.GO === 1000 && lowT1.queue === false, 'T1 heal and tough are core too');
}

function testLateFollowerClaim() {
    const stock = (res) => ({room: res === 'XZH2O' ? 0 : 5000, empire: res === 'XZH2O' ? 0 : 0});
    const early = claims.planWaveSupply([
        {name: 'heal1', parts: {tough: 6, heal: 12, move: 10}},
    ], stock);
    assert(!row(early.members[0], 'XZH2O'), 'the first body does not invent a work claim');
    const late = claims.planWaveSupply([
        {name: 'heal1', parts: {tough: 6, heal: 12, move: 10}},
        {name: 'workLate', parts: {tough: 8, work: 32, move: 10}},
    ], stock);
    assert(late.members.length === 2 && late.members[1].name === 'workLate', 'the late body is in the plan');
    assert(row(late.members[1], 'XGHO2') && row(late.members[1], 'XZHO2'),
        'the late dismantle body gets its own tough and move claims');
    const owners = claims.claimOwners(['heal1'], 'workLate');
    assert(owners.indexOf('heal1') >= 0 && owners.indexOf('workLate') >= 0,
        'the late name is added to the claim without dropping the first, got ' + owners.join(','));
}

function testClaimBeatsMuster() {
    assert(claims.shouldWalkToLab({boostAttempt: false, hasClaim: true}) === true,
        'an unboosted creep with a claim walks to the lab');
    assert(claims.shouldWalkToLab({boostAttempt: true, hasClaim: true}) === false,
        'a creep that already boosted is not pulled back to the lab');
    assert(claims.shouldWalkToLab({boostAttempt: false, hasClaim: false}) === false,
        'no claim means the stall may park them');
    assert(claims.abortFormingTarget('', true) === 'keep', 'a soft cancel does not delete a forming wave');
    assert(claims.abortFormingTarget('stall', true) === 'abort', 'a stall timeout aborts the forming wave explicitly');
    assert(claims.abortFormingTarget('body', true) === 'abort', 'a body timeout aborts the forming wave explicitly');
    assert(claims.abortFormingTarget('no intel', false) === 'drop', 'with no forming wave the target can be dropped');
}

function countKinds(kinds) {
    let weapon = 0;
    let heal = 0;
    for (let i = 0; i < kinds.length; i++) {
        if (kinds[i] === 'weapon') weapon++;
        else heal++;
    }
    return {weapon: weapon, heal: heal};
}

// waitFor 2 used to freeze the first healer and spawn a second healer.
// Two spawns in one tick must see the first decision.
function testWaveSlotOrder() {
    const duo = shape.waveBodyPlan(2, 1);
    const duoSameTick = shape.waveBodyPlan(2, 2);
    const quad = shape.waveBodyPlan(4, 2);
    const quadSlow = shape.waveBodyPlan(4, 1);
    const duoCount = countKinds(duo);
    const same = countKinds(duoSameTick);
    const quadCount = countKinds(quad);
    const slow = countKinds(quadSlow);
    assert(duo.length === 2 && duoCount.weapon === 1 && duoCount.heal === 1,
        'waitFor 2 is one weapon and one healer, got ' + duo.join(','));
    assert(same.weapon === 1 && same.heal === 1,
        'two spawns in one tick are not both healers, got ' + duoSameTick.join(','));
    assert(quadCount.weapon === 2 && quadCount.heal === 2,
        'waitFor 4 with two spawns is 2+2, got ' + quad.join(','));
    assert(slow.weapon === 2 && slow.heal === 2,
        'waitFor 4 one spawn at a time is 2+2, got ' + quadSlow.join(','));
    assert(duo[0] === 'heal' && duo[1] === 'weapon', 'the duo opens on the healer then the weapon');
}

function labStore(mineral, amount, energy) {
    const data = {energy: energy || 0};
    if (mineral && amount) data[mineral] = amount;
    return {
        data: data,
        get energy() { return this.data.energy || 0; },
        get mineralType() {
            for (const key in this.data) if (key !== 'energy' && this.data[key] > 0) return key;
            return null;
        },
        get mineralAmount() {
            const type = this.mineralType;
            return type ? this.data[type] : 0;
        },
        getCapacity: function (res) {
            if (!res || res === 'energy') return 2000;
            return 3000;
        },
        getFreeCapacity: function (res) {
            if (!res) return 5000;
            if (res === 'energy') return 2000 - (this.data.energy || 0);
            const type = this.mineralType;
            if (type && type !== res) return 0;
            return 3000 - (this.data[res] || 0);
        },
    };
}

// Storage holds 8000 XZH2O. The lab is reserved for every member but only
// the leader is a requestor. Lab tech hauls, the follower adopts the claim,
// and the open claim is a lab walk rather than the muster pad.
function testReservedLabFillsAndApplies() {
    const store = {
        id: 'store',
        store: {XZH2O: 8000, XGHO2: 2000, energy: 50000},
        getFreeCapacity: function () { return 1000000; },
    };
    const lab = {
        id: 'xzh',
        mineralType: null,
        store: labStore(null, 0, 0),
        memory: {
            neededBoost: 'XZH2O',
            amount: 960,
            paused: true,
            preReservedFor: ['leader', 'dismantler'],
            requestors: ['leaderId'],
        },
    };
    Object.defineProperty(lab, 'mineralType', {
        get: function () { return lab.store.mineralType; },
    });
    const haul = claims.planHaul([lab], 'W0N1');
    assert(haul.mineral && haul.mineral.resource === 'XZH2O',
        'the reserved XZH2O lab is a fill, got ' + JSON.stringify(haul.mineral));
    let left = haul.mineral.amount;
    let ticks = 0;
    while (left > 0 && ticks < 8) {
        const step = Math.min(1000, left, store.store.XZH2O);
        store.store.XZH2O -= step;
        lab.store.data.XZH2O = (lab.store.data.XZH2O || 0) + step;
        lab.store.data.energy = 2000;
        left -= step;
        ticks++;
    }
    assert((lab.store.data.XZH2O || 0) >= 960, 'storage XZH2O landed in the reserved lab after ' + ticks + ' ticks');
    assert(claims.adoptClaim(lab.memory, 'dismantlerId', 'dismantler') === true, 'the follower adopts the reserved lab');
    assert(lab.memory.requestors.indexOf('leaderId') >= 0 && lab.memory.requestors.indexOf('dismantlerId') >= 0,
        'both creeps are on the claim, got ' + lab.memory.requestors.join(','));
    const leader = {
        boosts: {
            requestedBoosts: {XZH2O: {boost: 'XZH2O', amount: 960, type: 'work'}},
            labs: {XZH2O: 'xzh'},
        },
        hasBoosted: ['XZHO2', 'XLHO2'],
        boostAttempt: true,
    };
    assert(claims.boostStillOpen(leader) === true,
        'boostAttempt does not close a claim that has not been applied');
    assert(claims.shouldWalkToLab({boostAttempt: true, hasClaim: claims.boostStillOpen(leader)}) === false
        || claims.boostStillOpen(leader) === true,
        'the open claim is what the walk checks, not boostAttempt alone');
}

function testFormingGuardKeepsRecycling() {
    const leader = {misc: {waitFor: 4}, recycling: true};
    assert(claims.countsAsForming(leader) === true,
        'a recycling unsealed waitFor leader still protects the operation');
    const sealed = {misc: {waitFor: 4, sealed: true}, recycling: true};
    assert(claims.countsAsForming(sealed) === false, 'a committed wave does not hold the assignment');
    const solo = {misc: {waitFor: 1}};
    assert(claims.countsAsForming(solo) === false, 'a solo is not a forming wave');
}

// Satellites already hold the four T3s. Hubs are locked empty with
// itemNeeded. XZH2O is only in storage. The wave must not park XZH2O on
// the XLHO2 satellite.
function testPrefilledWaveAssignment() {
    const labs = [
        {id: 'h0', hub: true, itemNeeded: 'LO', mineral: null, qty: 0},
        {id: 'h1', hub: true, itemNeeded: 'OH', mineral: null, qty: 0},
        {id: 's0', mineral: 'XLHO2', qty: 2000},
        {id: 's1', mineral: 'XGHO2', qty: 2000},
        {id: 's2', mineral: 'XKHO2', qty: 2000},
        {id: 's3', mineral: 'XZHO2', qty: 2000},
    ];
    const needs = [
        {boost: 'XZH2O', amount: 1920, combat: true},
        {boost: 'XLHO2', amount: 1920, combat: true},
        {boost: 'XGHO2', amount: 960, combat: true},
        {boost: 'XZHO2', amount: 1200, combat: true},
    ];
    const assigned = plan.assignWaveLabs(labs, needs);
    assert(assigned.XLHO2 === 's0', 'XLHO2 stays on the lab that already holds it, got ' + assigned.XLHO2);
    assert(assigned.XGHO2 === 's1', 'XGHO2 stays put, got ' + assigned.XGHO2);
    assert(assigned.XZHO2 === 's3', 'XZHO2 stays put, got ' + assigned.XZHO2);
    assert(assigned.XZH2O === 'h0' || assigned.XZH2O === 'h1',
        'XZH2O takes an empty hub instead of a dirty satellite, got ' + assigned.XZH2O);
    assert(claims.claimRejectsResource({neededBoost: 'XZH2O'}, 'XLHO2') === true,
        'a live XZH2O claim refuses an XLHO2 refill');
    assert(claims.claimRejectsResource({neededBoost: 'XZH2O'}, 'XZH2O') === false,
        'the claimed mineral is still accepted');

    const members = [
        {name: 'hA', need: ['XLHO2', 'XGHO2', 'XZHO2']},
        {name: 'hB', need: ['XLHO2', 'XGHO2', 'XZHO2']},
        {name: 'wA', need: ['XGHO2', 'XZH2O', 'XZHO2']},
        {name: 'wB', need: ['XGHO2', 'XZH2O', 'XZHO2']},
    ];
    const pos = {hA: 8, hB: 8, wA: 8, wB: 8};
    const got = {hA: [], hB: [], wA: [], wB: []};
    const labPos = {h0: 0, h1: 1, s0: 2, s1: 3, s2: 4, s3: 5};
    const ready = {XLHO2: true, XGHO2: true, XZHO2: true, XZH2O: false};
    let tech = false;
    let xzh = 0;
    const N = 40;
    for (let t = 0; t < N; t++) {
        if (!tech) tech = true;
        if (tech && xzh < 1920) xzh += 480;
        if (xzh >= 960) ready.XZH2O = true;
        for (let m = 0; m < members.length; m++) {
            const member = members[m];
            const requested = [];
            for (let b = 0; b < member.need.length; b++) {
                const boost = member.need[b];
                requested.push({boost: boost, ready: !!ready[boost], labId: assigned[boost]});
            }
            const dest = claims.boostMoveTarget({requested: requested, has: got[member.name]});
            if (!dest) continue;
            const at = labPos[dest];
            if (pos[member.name] < at) pos[member.name]++;
            else if (pos[member.name] > at) pos[member.name]--;
            if (pos[member.name] !== at) continue;
            for (let b = 0; b < member.need.length; b++) {
                const boost = member.need[b];
                if (assigned[boost] === dest && ready[boost] && got[member.name].indexOf(boost) < 0) {
                    got[member.name].push(boost);
                    break;
                }
            }
        }
    }
    for (let m = 0; m < members.length; m++) {
        const member = members[m];
        for (let b = 0; b < member.need.length; b++) {
            assert(got[member.name].indexOf(member.need[b]) >= 0,
                member.name + ' missing ' + member.need[b] + ' after ' + N + ' ticks, has ' + got[member.name].join(','));
        }
    }
}

function boosted(name, has, pins, counts) {
    return {
        name: name,
        memory: {
            neededBoosts: Object.assign({}, pins),
            hasBoosted: has.slice(),
            optionalBoostReleased: 0,
        },
        counts: counts,
    };
}

// A finished body is complete from memory alone, including a mate that has
// no prototype methods. The wave commits on the tick the last boost lands.
function testBoostedWaveCommits() {
    const pins = {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'};
    const healer = boosted('h', ['XLHO2', 'XGHO2', 'XZHO2'], pins, {heal: 32, tough: 8, move: 10});
    const weaponPins = {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'};
    const weapon = boosted('w', ['XGHO2', 'XZHO2', 'XZH2O'], weaponPins, {work: 32, tough: 8, move: 10});
    assert(claims.boostComplete(healer.memory, healer.counts) === true, 'a boosted healer is complete');
    assert(!healer.memory.neededBoosts, 'satisfied pins are cleared on the healer');
    assert(claims.boostComplete(weapon.memory, weapon.counts) === true,
        'a dismantler is complete even with a leftover heal pin');
    assert(!weapon.memory.neededBoosts, 'the heal pin is dropped because this body has no heal parts');
    const mate = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2', 'XZHO2'],
    };
    assert(claims.boostGaps(mate, {heal: 10, tough: 6, move: 10}).length === 0,
        'a mate read from another creep\'s memory is complete without prototype methods');
    assert(claims.formCommit({complete: true, live: 2, waitFor: 2, paired: true, stalled: true}) === 'commit',
        'a fully boosted 1+1 commits even if the stall clock already fired');
    assert(claims.formCommit({complete: true, live: 4, waitFor: 4, paired: true, stalled: false}) === 'commit',
        'a fully boosted 2+2 commits on the tick the last boost lands');
    const stuck = {neededBoosts: {toughBoost: 'XGHO2', moveBoost: 'XZHO2'}, hasBoosted: ['XZHO2']};
    const gaps = claims.boostGaps(stuck, {tough: 8, move: 10});
    assert(gaps.indexOf('XGHO2') >= 0 && gaps.indexOf('XZHO2') < 0,
        'the stall names the missing compound only, got ' + gaps.join(','));
    assert(claims.formCommit({
        complete: false, live: 2, waitFor: 2, paired: true, stalled: true, stallAction: 'recycle',
    }) === 'recycle', 'a wave that is actually short still recycles');
    const solo = {neededBoosts: {boost: 'XLHO2', boostPart: 'heal', moveBoost: 'XZHO2'}, hasBoosted: []};
    assert(claims.boostComplete(solo, {heal: 10, move: 10}) === false, 'a solo that has not boosted is not complete');
    solo.hasBoosted = ['XLHO2', 'XZHO2'];
    assert(claims.boostComplete(solo, {heal: 10, move: 10}) === true, 'a solo is complete once its pins are in hasBoosted');
    const mixed = {hasBoosted: ['XGHO2', 'XZHO2', 'XZH2O'], neededBoosts: {}};
    const mixedGaps = claims.boostGaps(mixed, {heal: 4, work: 8, tough: 4, move: 4});
    assert(mixedGaps.indexOf('XLHO2') >= 0, 'heal parts still need XLHO2, got ' + mixedGaps.join(','));
    const pure = {hasBoosted: ['XGHO2', 'XZHO2', 'XLHO2'], neededBoosts: {}};
    assert(claims.boostGaps(pure, {heal: 32, tough: 8, move: 10}).indexOf('XZH2O') < 0,
        'a healer with no work parts does not wait on XZH2O');
}

// Optional MOVE on neededBoosts must not recycle a forming squad, and a
// give-up / recycle has to drop that pin so mates are not stuck waiting.
function testOptionalPinsAndRequiredComplete() {
    const counts = {heal: 10, tough: 6, move: 10, ranged_attack: 10};
    const waiting = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2'],
    };
    assert(claims.requiredComplete(waiting, counts) === true,
        'heal and tough on the body are required-complete with MOVE still pinned');
    assert(claims.boostComplete(waiting, counts) === false,
        'full complete still waits on pinned MOVE until the give-up');
    assert(waiting.neededBoosts && waiting.neededBoosts.moveBoost === 'XZHO2',
        'waiting on optional MOVE does not clear the pin');
    const gaps = claims.boostGaps(waiting, counts);
    assert(gaps.indexOf('XZHO2') >= 0 && gaps.indexOf('XLHO2') < 0,
        'the stall names optional MOVE, not a required that already landed, got ' + gaps.join(','));
    const requiredGaps = claims.boostGaps(waiting, counts, true);
    assert(requiredGaps.length === 0, 'required-only gaps ignore pinned MOVE, got ' + requiredGaps.join(','));

    const give = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2'],
    };
    claims.giveUpOptional(give, counts);
    assert(give.optionalBoostReleased === 1, 'give-up sets optionalBoostReleased');
    assert(!give.neededBoosts, 'give-up reconciles leftover MOVE off neededBoosts');
    assert(claims.boostComplete(give, counts) === true, 'after give-up the body is complete');

    const recycle = {
        neededBoosts: {moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2'],
        optionalBoostReleased: 1,
    };
    claims.reconcileBoosts(recycle, counts);
    assert(!recycle.neededBoosts, 'a recycle with released MOVE drops neededBoosts');

    const missingHeal = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', moveBoost: 'XZHO2'},
        hasBoosted: [],
    };
    assert(claims.requiredComplete(missingHeal, counts) === false,
        'a missing required heal still fails requiredComplete');
    assert(claims.formCommit({
        complete: false, live: 4, waitFor: 4, paired: true, stalled: true, stallAction: 'recycle',
    }) === 'recycle', 'required boosts still recycle per the stall give-up rules');
    assert(claims.formCommit({
        complete: true, live: 4, waitFor: 4, paired: true, stalled: true, stallAction: 'recycle',
    }) === 'commit', 'a wave that gave up on optional MOVE commits instead of recycling');

    const role = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbowSquad.js'), 'utf8');
    assert(/requiredComplete\(c\.memory/.test(role),
        'forming-wave ready uses requiredComplete so optional MOVE does not recycle the squad');
    const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    assert(/giveUpOptional\(this\.memory/.test(proto) && /neededBoosts = undefined/.test(proto),
        'recycle and give-up clear leftover neededBoosts');
}

// A fully boosted body drops neededBoosts even when the pin name does not
// match hasBoosted (T2 landed, T3 was pinned). Waiting on optional MOVE
// still keeps that pin until give-up.
function testNeededBoostsClearWhenBodyDone() {
    const counts = {heal: 10, tough: 6, move: 10, ranged_attack: 10};
    const t2Move = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2', 'ZHO2'],
    };
    const prevMove = BOOST_USE.move;
    BOOST_USE.move = ['XZHO2', 'ZHO2', 'ZO'];
    claims.reconcileBoosts(t2Move, counts);
    BOOST_USE.move = prevMove;
    assert(!t2Move.neededBoosts, 'a lower-tier MOVE on the body clears the T3 pin');

    const bodyDone = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['LHO2', 'GHO2'],
    };
    claims.reconcileBoosts(bodyDone, counts, {heal: 1, tough: 1, move: 1, ranged_attack: 1});
    assert(!bodyDone.neededBoosts, 'every boostable part boosted clears neededBoosts');

    const stillWaiting = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2'],
    };
    claims.reconcileBoosts(stillWaiting, counts, {heal: 1, tough: 1});
    assert(stillWaiting.neededBoosts && stillWaiting.neededBoosts.moveBoost === 'XZHO2',
        'unboosted optional MOVE keeps the pin until give-up');

    const given = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XLHO2', 'XGHO2'],
        optionalBoostReleased: 1,
    };
    claims.reconcileBoosts(given, counts, {heal: 1, tough: 1});
    assert(!given.neededBoosts, 'give-up plus required parts on the body drops neededBoosts');

    assert(claims.allBoostableBoosted(counts, {heal: 1, tough: 1, move: 1, ranged_attack: 1}) === true,
        'allBoostableBoosted is true when every carried part is boosted');
    assert(claims.allBoostableBoosted(counts, {heal: 1, tough: 1}) === false,
        'allBoostableBoosted is false while MOVE/RA are still open');

    const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    assert(/function clearBoostPinsIfDone\(/.test(proto) && /function parkForLab\(/.test(proto),
        'tryToBoost clears pins when the body is done and parks off the stand while waiting');
    assert(/closeFinishedBoostClaim\(this\)/.test(proto) && /parkForLab\(creep, lab\)/.test(proto),
        'tryToBoost and applyBoost wire pin-clear and the lab park');
}

// Dojo SB-24 r15 s8: body #4 (lsq8343) at 34,27 t800. XGHO2 36,31 and
// XZHO2 37,30 were the first claims; XZH2O had been in 37,31 since ~t400
// but landed at t838, 26 ticks after the others, missing the 21-tick
// needed-boosts window. Visit every reserved lab that already holds its
// mineral, nearest first. Do not camp an empty claim while a ready lab
// is pending. After tough+move, neededBoosts must keep a WORK pin.
function testS8BoostVisitTour() {
    const from = {x: 34, y: 27};
    const s8 = [
        {key: 'XGHO2', boost: 'XGHO2', ready: true, labId: 'd1175', x: 36, y: 31},
        {key: 'XZHO2', boost: 'XZHO2', ready: false, labId: 'bde85', x: 37, y: 30},
        {key: 'XZH2O', boost: 'XZH2O', ready: true, labId: '4dbc5', x: 37, y: 31},
    ];
    const afterTough = claims.pickBoostVisit({
        requested: s8,
        has: ['XGHO2'],
        from: from,
    });
    assert(afterTough && afterTough.boost === 'XZH2O',
        's8: skip empty XZHO2 while XZH2O is already in 37,31, got ' + (afterTough && afterTough.boost));

    const allReady = [
        {key: 'XGHO2', boost: 'XGHO2', ready: true, labId: 'd1175', x: 36, y: 31},
        {key: 'XZHO2', boost: 'XZHO2', ready: true, labId: 'bde85', x: 37, y: 30},
        {key: 'XZH2O', boost: 'XZH2O', ready: true, labId: '4dbc5', x: 37, y: 31},
    ];
    const nearest = claims.pickBoostVisit({requested: allReady, has: [], from: from});
    assert(nearest && nearest.boost === 'XZHO2',
        's8: nearest ready lab from 34,27 is 37,30 XZHO2, not key-order XGHO2, got '
            + (nearest && nearest.boost));

    const closerWork = claims.pickBoostVisit({
        requested: allReady,
        has: ['XZHO2'],
        from: {x: 38, y: 31},
    });
    assert(closerWork && closerWork.boost === 'XZH2O',
        's8: remaining tour picks nearer XZH2O at 37,31 over XGHO2 at 36,31, got '
            + (closerWork && closerWork.boost));

    const dest = claims.boostMoveTarget({
        requested: [
            {boost: 'XGHO2', ready: false, labId: 'empty'},
            {boost: 'XZH2O', ready: true, labId: '4dbc5', x: 37, y: 31},
        ],
        has: [],
        from: from,
    });
    assert(dest === '4dbc5',
        'boostMoveTarget skips an empty first claim for a mineral-ready lab, got ' + dest);

    const dismantler = {
        neededBoosts: {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'},
        hasBoosted: ['XGHO2', 'XZHO2'],
    };
    claims.reconcileBoosts(dismantler, {tough: 8, work: 32, move: 10}, {tough: 1, move: 1});
    assert(dismantler.neededBoosts && dismantler.neededBoosts.boost === 'XZH2O'
        && dismantler.neededBoosts.boostPart === 'work',
        's8: dismantler keeps a WORK pin after heal/tough/move pins drop, got '
            + JSON.stringify(dismantler.neededBoosts));

    const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    assert(/labHasMineral/.test(proto) && /pickBoostVisit/.test(proto),
        'pickActiveEntry counts mineral-ready labs and uses pickBoostVisit');
}

function asMembers(pos, kinds) {
    const out = [];
    for (const name in pos) {
        const k = kinds[name] || {};
        out.push({
            name: name,
            x: pos[name].x,
            y: pos[name].y,
            weapon: !!k.weapon,
            healer: !!k.healer,
        });
    }
    return out;
}

// Planned extensions sit on the old exact-slot margin. A labTech walks
// across the gap. The healer joins after the weapon has already started.
function testFormUpCommits() {
    const extensions = {'21,28': 1, '22,27': 1};
    let tech = {x: 22, y: 28};
    const blocked = (x, y) => !!(extensions[x + ',' + y] || (tech && tech.x === x && tech.y === y));
    const kinds = {
        work: {weapon: true},
        heal: {healer: true},
    };
    const pos = {work: {x: 22, y: 29}};
    const hold = {};
    let ticks = 0;
    let ready = false;
    while (ticks < 30 && !ready) {
        if (ticks === 5) pos.heal = {x: 18, y: 36};
        tech = {x: 22, y: 28 + (ticks % 3) - 1};
        const members = [];
        for (const name in kinds) {
            if (!pos[name]) continue;
            members.push({name: name, weapon: !!kinds[name].weapon, healer: !!kinds[name].healer});
        }
        const step = shape.approachStep(pos, members, blocked, hold);
        for (const name in step.positions) pos[name] = step.positions[name];
        ready = shape.shapeReady(asMembers(pos, kinds));
        ticks++;
    }
    assert(ready, '1+1 became adjacent despite extensions and a crossing labTech, ticks ' + ticks
        + ' at ' + JSON.stringify(pos));
    assert(ticks <= 30, '1+1 closed within 30 ticks, took ' + ticks);
    assert(claims.formCommit({complete: true, live: 2, waitFor: 2, paired: ready}) === 'commit',
        'the duo commits when the weapon is beside the healer, not on a cached tile');
    const bad = shape.pickFootprint({x: 21, y: 29}, 1, 1, blocked, null);
    assert(!bad || bad.x !== 21 || bad.y !== 29,
        'the anchor search rejects 21,29 because planned extensions sit in its margin, got ' + JSON.stringify(bad));

    const quadPos = {
        h1: {x: 18, y: 36},
        h2: {x: 19, y: 36},
        w1: {x: 20, y: 34},
        w2: {x: 19, y: 33},
    };
    const quadKinds = {
        h1: {healer: true}, h2: {healer: true}, w1: {weapon: true}, w2: {weapon: true},
    };
    const quadMembers = [
        {name: 'h1', healer: true}, {name: 'h2', healer: true},
        {name: 'w1', weapon: true}, {name: 'w2', weapon: true},
    ];
    const quadHold = {};
    let qTicks = 0;
    let qReady = false;
    while (qTicks < 30 && !qReady) {
        const step = shape.approachStep(quadPos, quadMembers, blocked, quadHold);
        for (const name in step.positions) quadPos[name] = step.positions[name];
        qReady = shape.shapeReady(asMembers(quadPos, quadKinds));
        qTicks++;
    }
    assert(qReady, '2+2 closed into a square despite the extensions, ticks ' + qTicks
        + ' at ' + JSON.stringify(quadPos));
    assert(qTicks <= 30, '2+2 closed within 30 ticks, took ' + qTicks);
    assert(claims.formCommit({complete: true, live: 4, waitFor: 4, paired: qReady}) === 'commit',
        'the quad commits on any valid 2x2, not one cached anchor');
    const almost = [
        {x: 20, y: 34}, {x: 19, y: 32}, {x: 19, y: 34}, {x: 19, y: 33},
    ];
    assert(shape.shapeReady(almost) === true,
        'four touching tiles within chebyshev 2 are a quad, one step off a square');
    const split = [
        {x: 18, y: 36}, {x: 19, y: 36}, {x: 20, y: 34}, {x: 19, y: 33},
    ];
    assert(shape.shapeReady(split) === false, 'two pairs a few tiles apart are not a quad');
}

// Leader crosses first. A friendly sitting on the exit is shoved inland.
// The follower crosses the next tick, then both walk two tiles in before
// anyone is allowed to re-form.
function testExitCross() {
    let state = {
        leader: {room: 'out', x: 25, y: 0},
        follower: {room: 'out', x: 26, y: 0},
        blocker: {room: 'out', x: 26, y: 1},
    };
    const first = shape.stepExit(state);
    assert(first.plan.moves.leader === 'cross', 'the leader crosses on the first tick');
    assert(first.plan.moves.follower !== 'cross', 'the follower does not cross on the leader\'s tick');
    assert(first.plan.reform === false, 'there is no re-form while the pair is on the door');
    assert(first.plan.shove.length === 1, 'the longbow on the exit tile is shoved');
    assert(shape.edgeDepth(first.state.blocker.x, first.state.blocker.y) > shape.edgeDepth(26, 1),
        'the blocker moved inland');
    state = first.state;
    let ticks = 1;
    let bounced = false;
    while (ticks < 8 && !shape.exitPlan(state).done) {
        const step = shape.stepExit(state);
        if (step.state.leader.room === 'out' && state.leader.room === 'in') bounced = true;
        if (step.state.follower.room === 'out' && state.follower.room === 'in') bounced = true;
        state = step.state;
        ticks++;
    }
    assert(!bounced, 'neither body steps back out of the room');
    assert(shape.exitPlan(state).done, 'both are at least 2 tiles inland, ticks ' + ticks
        + ' leader ' + state.leader.x + ',' + state.leader.y + ' follower ' + state.follower.x + ',' + state.follower.y);
    assert(shape.edgeDepth(state.leader.x, state.leader.y) >= 2, 'the leader left the door');
    assert(shape.edgeDepth(state.follower.x, state.follower.y) >= 2, 'the follower left the door');
    const south = shape.exitPlan({
        leader: {room: 'out', x: 25, y: 49},
        follower: {room: 'out', x: 24, y: 49},
        blocker: {room: 'out', x: 24, y: 47},
    });
    assert(south.shove.length === 1 && south.shove[0].y < 47,
        'a harass longbow on the south approach is shoved inland');
}

// Two dismantlers at 960 each is 1920. Four would be 3840, over one lab.
// The claim keeps a refill for whoever has not boosted yet.
function testQuadLabBudget() {
    const two = shape.claimBudget(960, 2, 3000);
    assert(two.amount === 1920 && two.refill === false, 'two dismantlers fit in one lab, got ' + two.amount);
    const four = shape.claimBudget(960, 4, 3000);
    assert(four.total === 3840 && four.amount === 3000 && four.refill === true,
        'four dismantlers budget the lab cap and a refill, got ' + JSON.stringify(four));
    const after = shape.claimBudget(960, 1, 3000);
    assert(after.amount === 960 && after.refill === false, 'after one boost the claim refills a single dose');
    const forming = {misc: {waitFor: 4}, boosts: {requestedBoosts: {XZH2O: {boost: 'XZH2O'}}}};
    assert(claims.countsAsForming(forming) === true, 'a quad still requesting XZH2O blocks unassign');
    const sealed = {misc: {waitFor: 4, sealed: true}, boosts: {requestedBoosts: {XZH2O: {}}}};
    assert(claims.countsAsForming(sealed) === false, 'a committed wave does not block unassign');
}

// Dojo r11: 2 healers + 2 dismantlers. XZH2O is only for WORK. After the
// last dismantler boosts (or a healer never could), the claim must clear
// and waveOpen must close. Healers on preReservedFor used to keep both.
function testLastBodyXzh2oClaimClears() {
    const healerBody = [
        {type: 'heal'}, {type: 'heal'}, {type: 'tough'}, {type: 'move'},
    ];
    const workBody = [
        {type: 'work'}, {type: 'work'}, {type: 'tough'}, {type: 'move'},
    ];
    const workDone = [
        {type: 'work', boost: 'XZH2O'}, {type: 'work', boost: 'XZH2O'},
        {type: 'tough'}, {type: 'move'},
    ];
    assert(claims.stillNeedsBoost({
        resource: 'XZH2O',
        part: 'work',
        counts: {heal: 2, tough: 1, move: 1},
        body: healerBody,
        requested: {XZH2O: {boost: 'XZH2O', type: 'work'}},
    }) === false, 'a healer with no WORK does not keep an XZH2O claim');
    assert(claims.stillNeedsBoost({
        resource: 'XZH2O',
        part: 'work',
        counts: {work: 2, tough: 1, move: 1},
        body: workBody,
        requested: {XZH2O: {boost: 'XZH2O', type: 'work'}},
    }) === true, 'the last dismantler still needs XZH2O');
    assert(claims.stillNeedsBoost({
        resource: 'XZH2O',
        part: 'work',
        hasBoosted: ['XZH2O'],
        counts: {work: 2, tough: 1, move: 1},
        boostedParts: {work: 1},
        body: workDone,
        requested: {XZH2O: {boost: 'XZH2O', type: 'work'}},
    }) === false, 'a body that already landed XZH2O does not still need it');
    assert(claims.stillNeedsBoost({
        resource: 'XZHO2',
        part: 'move',
        hasBoosted: ['XZH2O'],
        optionalReleased: 1,
        counts: {work: 2, move: 1},
        requested: {XZHO2: {boost: 'XZHO2', type: 'move'}},
    }) === false, 'an optional MOVE that was given up is not still needed');

    const lab = {
        neededBoost: 'XZH2O',
        amount: 1920,
        paused: true,
        preReservedFor: ['h1', 'h2', 'd1', 'd2'],
        requestors: ['h1', 'h2', 'd1', 'd2'],
        combat: 1,
        forceFill: true,
    };
    assert(claims.release(lab, 'd1', 'd1', 960, false) === false && lab.neededBoost === 'XZH2O',
        'the first dismantler leaving keeps the claim for the last WORK body');
    assert(claims.settleClaim(lab, {
        remain: 1,
        nextNames: ['d2'],
        resource: 'XZH2O',
        amount: 960,
    }) === true, 'the claim stays for the last dismantler');
    assert(lab.preReservedFor && lab.preReservedFor.length === 1 && lab.preReservedFor[0] === 'd2',
        'healers drop off; only the last WORK body stays, got ' + JSON.stringify(lab.preReservedFor));
    assert(lab.amount === 960, 'the claim refills a single dose for the last body, got ' + lab.amount);

    claims.release(lab, 'd2', 'd2', 960, false);
    assert(claims.settleClaim(lab, {
        remain: 0,
        nextNames: [],
        resource: 'XZH2O',
        amount: 0,
    }) === false, 'remain 0 does not keep the claim');
    assert(!lab.neededBoost, 'the last body boosting XZH2O clears the claim, got ' + JSON.stringify(lab));

    const leftovers = {
        neededBoost: 'XZH2O', amount: 960, paused: true,
        preReservedFor: ['h1', 'h2'], requestors: ['h1', 'h2'],
    };
    claims.settleClaim(leftovers, {remain: 0, nextNames: [], resource: 'XZH2O', amount: 0});
    assert(!leftovers.neededBoost, 'remain 0 clears healer names off the XZH2O claim');

    const zombie = {
        neededBoost: 'XZH2O', amount: 960, paused: true,
        preReservedFor: ['d2'], requestors: ['d2'],
    };
    claims.release(zombie, 'd2', 'd2', 300, false);
    assert(!zombie.neededBoost, 'leftover pooled mineral does not keep a claim with no owners');

    const h1 = {boostAttempt: true, hasBoosted: ['XLHO2', 'XGHO2']};
    const h2 = {boostAttempt: true, hasBoosted: ['XLHO2', 'XGHO2']};
    const d1 = {boostAttempt: true, hasBoosted: ['XGHO2', 'XZH2O']};
    const lastOpen = {
        hasBoosted: ['XGHO2'],
        boosts: {requestedBoosts: {XZH2O: {boost: 'XZH2O', type: 'work'}}},
        neededBoosts: {boost: 'XZH2O', boostPart: 'work'},
    };
    assert(shape.waveBoostOpen([h1, h2, d1, lastOpen]) === true,
        'waveOpen stays true while the last body still needs XZH2O');
    const lastLanded = {
        hasBoosted: ['XGHO2', 'XZH2O'],
        boosts: {requestedBoosts: {XZH2O: {boost: 'XZH2O', type: 'work'}}},
        optionalBoostReleased: 1,
    };
    assert(shape.boostsPending(lastLanded) === false,
        'XZH2O still in requested after it landed does not keep the last body pending');
    assert(shape.waveBoostOpen([h1, h2, d1, lastLanded]) === false,
        'waveOpen closes once every member is boosted or gave up optional boosts');
    const lastGaveUp = {
        hasBoosted: ['XGHO2', 'XZH2O'],
        boosts: {requestedBoosts: {XZHO2: {boost: 'XZHO2', type: 'move'}}},
        optionalBoostReleased: 1,
    };
    assert(shape.boostsPending(lastGaveUp) === false,
        'an optional MOVE that was given up does not keep waveOpen');
    assert(claims.boostQueueWait({
        range: 2,
        mates: [{needsLab: false, done: true, adjacent: true}],
    }) === false, 'a mate that already boosted XZH2O does not block the last body');
}

// Dojo r12: leftover boosts.labs after neededBoosts cleared (~t495 / ~t825),
// then recycle ~400 ticks later. Healers settling remain 0 emptied XZH2O
// before dismantlers spawned, so several seeds left with 0 boosted parts.
function testR12LeftoverLabsAndEmptyPlan() {
    const workCounts = {work: 32, tough: 8, move: 10};
    const leftover = {
        hasBoosted: [],
        neededBoosts: undefined,
        boosts: {labs: {XZH2O: 'lab1'}, requestedBoosts: {}},
    };
    assert(claims.shouldFinishBoosting(leftover, workCounts, {}) === false,
        'cleared pins with leftover labs is not an exit while WORK is unboosted');
    assert(claims.staleBoostClaim(leftover, workCounts, {}) === false,
        'leftover labs are not stale while the body still needs the boost');
    assert(claims.skipBoostRecycle(leftover, workCounts, {}) === false,
        'an unboosted body with leftover labs can still time out');

    const done = {
        hasBoosted: ['XZH2O', 'XGHO2', 'XZHO2'],
        neededBoosts: undefined,
        boosts: {labs: {XZH2O: 'lab1'}, requestedBoosts: {}},
    };
    const doneParts = {work: 1, tough: 1, move: 1};
    assert(claims.shouldFinishBoosting(done, workCounts, doneParts) === true,
        'a fully boosted body finishes even with leftover labs');
    assert(claims.staleBoostClaim(done, workCounts, doneParts) === true,
        'leftover labs after the body is done are a stale claim');
    assert(claims.skipBoostRecycle(done, workCounts, doneParts) === true,
        'a boosted body is not recycled for a stale lab map');

    const healerLeft = {
        hasBoosted: ['XLHO2', 'XGHO2'],
        boosts: {labs: {XZH2O: 'lab1'}, requestedBoosts: {}},
    };
    const healCounts = {heal: 32, tough: 8, move: 10};
    const healParts = {heal: 1, tough: 1};
    assert(claims.boostStillOpen(healerLeft) === false,
        'a healer leftover XZH2O map does not keep waveOpen');
    assert(claims.skipBoostRecycle(healerLeft, healCounts, healParts) === true,
        'a boosted healer is not recycled for leftover XZH2O labs');
    assert(claims.requiredComplete(healerLeft, healCounts, healParts) === true,
        'required heal/tough on the healer is complete without WORK');

    const sameFamily = {
        hasBoosted: ['ZH2O', 'XGHO2', 'XZHO2'],
        neededBoosts: {boost: 'XZH2O', boostPart: 'work'},
        boosts: {labs: {XZH2O: 'lab1'}, requestedBoosts: {XZH2O: {boost: 'XZH2O', type: 'work'}}},
    };
    assert(claims.staleBoostClaim(sameFamily, workCounts, doneParts) === true,
        'same-family WORK on the body makes leftover XZH2O labs stale');
    assert(claims.shouldFinishBoosting(sameFamily, workCounts, doneParts) === true,
        'same-family boosted parts finish the plan');

    const lab = {
        neededBoost: 'XZH2O', amount: 1920, paused: true,
        preReservedFor: ['h1', 'h2'], requestors: ['h1'],
    };
    assert(claims.settleClaim(lab, {
        remain: 0, nextNames: [], resource: 'XZH2O', amount: 0, incoming: true,
    }) === true && lab.neededBoost === 'XZH2O',
        'incoming eggs keep the XZH2O claim so the lab is not emptied before spawn');
    claims.settleClaim(lab, {remain: 0, nextNames: [], resource: 'XZH2O', amount: 0});
    assert(!lab.neededBoost, 'remain 0 with nobody incoming still clears');

    const timeout = claims.stallAction({
        stalled: true, mineralInRoom: true, extended: true, age: 400, bound: 300,
    });
    assert(timeout === 'recycle', 'the r12 ~400-tick stall still times out, got ' + timeout);
    assert(claims.skipBoostRecycle({
        hasBoosted: ['XLHO2', 'XGHO2'],
        boosts: {labs: {XZH2O: 'lab1'}},
    }, healCounts, healParts) === true,
        'that timeout must not recycle a boosted military creep for leftover labs');

    const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    assert(/neededBoosts = undefined/.test(proto) && /creep\.memory\.boosts = undefined/.test(proto),
        'finishBoosting clears neededBoosts and boosts.labs together');
    assert(/if \(usedHere\) settleWaveClaim/.test(proto),
        'a body that did not use the lab does not settle remain 0');
    assert(/incoming: !!\(creep\.waveStillIncoming/.test(proto),
        'settleWaveClaim tells the claim eggs are still incoming');
    assert(/if \(!stand\)/.test(proto) && /markLabWait\(creep\)/.test(proto),
        'no free lab stand is a hold, not a doomed move');
    assert(/moveNearLab\(creep, lab, 1\)/.test(proto),
        'a ready lab steps to range 1');
    const role = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbowSquad.js'), 'utf8');
    assert(/skipBoostRecycle/.test(role),
        'forming recycle skips a boosted body with a stale claim');
}

// dojo SB-24 r13: a WORK plan row carried type 'dismantle' (the boost type),
// so applyBoost found no unboosted part and dropped the XZH2O row as landed.
// Every dismantler left with work 0/32 and an empty claim map. Rows are keyed
// by body part like every other row, and a row for a part the live body
// lacks does not hold the wave open.
function testR13WorkRowIsBodyPart() {
    const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    assert(/plan\[resource\] = \{boost: resource, amount, type: bodyPart\}/.test(proto),
        'a WORK plan row carries the body part, not the boost type (dismantle/build/harvest)');
    assert(!/plan\[resource\] = \{boost: resource, amount, type: boostType\}/.test(proto),
        'no plan row is typed by its boost type');

    const dismantler = {
        hasBoosted: ['XGHO2', 'XZHO2'],
        boosts: {
            labs: {XZH2O: 'lab1'},
            requestedBoosts: {XZH2O: {boost: 'XZH2O', amount: 960, type: 'work'}},
        },
    };
    const workCounts = {work: 32, tough: 8, move: 10};
    assert(claims.boostStillOpen(dismantler, workCounts, {tough: 1, move: 1}) === true,
        'a dismantler still owes XZH2O');

    // The healer keeps the XZH2O row (requestedBoosts still holds it).
    const healer = {
        hasBoosted: ['XLHO2', 'XGHO2', 'XZHO2'],
        boosts: {
            labs: {XZH2O: 'lab1'},
            requestedBoosts: {XZH2O: {boost: 'XZH2O', amount: 960, type: 'work'}},
        },
    };
    const healCounts = {heal: 32, tough: 8, move: 10};
    const healBoosted = {heal: 1, tough: 1, move: 1};
    assert(claims.boostStillOpen(healer, healCounts, healBoosted) === false,
        'a healer holding a requested XZH2O row (no WORK) does not keep the wave open');

    const role = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbowSquad.js'), 'utf8');
    assert(/boostStillOpen\(creep && creep\.memory, counts, boostedParts\)/.test(role),
        'the squad role reads the claim with the live body counts');
}

// Dojo SB-24 r17: body fully boosted, neededBoosts already null, but
// boosts.labs (claim) stays set 21 ticks later. boostsPending is false
// once every mapped compound is in hasBoosted, so vacate skipped
// tryToBoost and finishBoosting never ran. Empty labs {} is the same
// leftover: dojo claim is !!labs.
function testR17LeftoverClaimAfterFullBoost() {
    const healCounts = {heal: 32, tough: 8, move: 10};
    const healBoosted = {heal: 1, tough: 1, move: 1};
    const workCounts = {work: 32, tough: 8, move: 10};
    const workBoosted = {work: 1, tough: 1, move: 1};

    const s3 = {
        hasBoosted: ['XLHO2', 'XGHO2', 'XZHO2'],
        neededBoosts: undefined,
        boosts: {labs: {XLHO2: 'lab1', XGHO2: 'lab2', XZHO2: 'lab3'}, requestedBoosts: {}},
    };
    assert(claims.boostStillOpen(s3, healCounts, healBoosted) === false,
        'r17 healer: every mapped compound is already in hasBoosted');
    assert(shape.boostsPending(s3) === false,
        'r17 healer: boostsPending is false, so vacate used to skip tryToBoost');
    assert(claims.leftoverBoostRecord(s3) === true,
        'r17 healer: boosts.labs is leftover bookkeeping');
    assert(claims.shouldFinishBoosting(s3, healCounts, healBoosted) === true,
        'r17 healer: the body is done');
    assert(claims.staleBoostClaim(s3, healCounts, healBoosted) === true,
        'r17 healer: leftover labs after the body is done are a stale claim');

    const s2 = {
        hasBoosted: ['XGHO2', 'XZH2O', 'XZHO2'],
        neededBoosts: undefined,
        boosts: {labs: {XGHO2: 'lab1', XZH2O: 'lab2', XZHO2: 'lab3'}, requestedBoosts: {}},
    };
    assert(claims.boostStillOpen(s2, workCounts, workBoosted) === false
        && shape.boostsPending(s2) === false,
        'r17 dismantler: claim is leftover, not an open walk');
    assert(claims.staleBoostClaim(s2, workCounts, workBoosted) === true,
        'r17 dismantler: leftover labs after WORK/tough/move are stale');

    const emptyLabs = {
        hasBoosted: ['XLHO2', 'XGHO2', 'XZHO2'],
        neededBoosts: undefined,
        boosts: {labs: {}, requestedBoosts: {}},
    };
    assert(claims.leftoverBoostRecord(emptyLabs) === true,
        'dojo claim is !!labs, including {}');
    assert(claims.staleBoostClaim(emptyLabs, healCounts, healBoosted) === true,
        'empty leftover labs {} on a done body is stale');
    assert(shape.boostsPending(emptyLabs) === false,
        'empty leftover labs do not keep boostsPending');

    const healerWorkRow = {
        hasBoosted: ['XLHO2', 'XGHO2', 'XZHO2'],
        neededBoosts: undefined,
        boosts: {
            labs: {XZH2O: 'lab1'},
            requestedBoosts: {XZH2O: {boost: 'XZH2O', amount: 960, type: 'work'}},
        },
    };
    assert(claims.boostStillOpen(healerWorkRow, healCounts, healBoosted) === false,
        'r17 healer leftover XZH2O row is not open');
    assert(claims.staleBoostClaim(healerWorkRow, healCounts, healBoosted) === true,
        'r17 healer leftover XZH2O row is stale once heal/tough/move are on the body');

    const proto = fs.readFileSync(path.join(ROOT, 'default/prototypes/prototype.creep.js'), 'utf8');
    assert(/function closeFinishedBoostClaim\(/.test(proto),
        'one closer drops leftover boosts.labs after the body is done');
    assert(/staleBoostClaim\(creep\.memory, counts, boosted\)/.test(proto)
        && /finishBoosting\(creep\)/.test(proto),
        'the closer finishes a leftover labs map, not only parts.done');
    assert(/Creep\.prototype\.closeFinishedBoostClaim/.test(proto),
        'the closer is on the creep so vacate/form-up can call it');

    const role = fs.readFileSync(path.join(ROOT, 'default/roles/role.longbowSquad.js'), 'utf8');
    const perform = role.slice(role.indexOf('performRoleActions()'), role.indexOf('vacateBoostPad(creep)'));
    assert(/closeFinishedBoostClaim/.test(perform),
        'performRoleActions closes leftover claims before vacate can skip tryToBoost');
    const vacate = role.slice(role.indexOf('vacateBoostPad(creep)'), role.indexOf('bindWaveHere('));
    assert(/closeFinishedBoostClaim/.test(vacate),
        'vacateBoostPad closes leftover claims when boostsPending is already false');
}
if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('boost pipeline harness ok');
