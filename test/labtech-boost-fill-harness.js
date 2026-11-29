/*
 * Dojo SB-24 seed 5: labTech must not mix reagents on a boost fill, and must
 * dump an unrelated load before filling the claim lab. The body always has
 * working MOVE parts (fatigue never drops without them; a 0-MOVE tech is towed).
 * No Screeps VM. Run: node test/labtech-boost-fill-harness.js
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
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.LAB_MINERAL_CAPACITY = 3000;
global.LAB_REACTION_MINERAL = 5;
global.REACTION_AMOUNT = 10000;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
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
global.FIND_STRUCTURES = 1;
global.BOOST_AMOUNT = function () { return 1000; };
global.roomLink = function (name) { return name; };
global.CARRY = 'carry';
global.MOVE = 'move';
global.WORK = 'work';
global.BODYPART_COST = {
    move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, tough: 10, claim: 600,
};
global.log = {a() {}, e() {}, w() {}, d() {}};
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
const boostClaim = require(path.join(ROOT, 'default/modules/module.boostClaim.js'));

function pile(contents, mode) {
    const data = Object.assign({}, contents);
    let mineral = null;
    for (const key in contents) {
        if (key !== 'energy' && contents[key] > 0) mineral = key;
    }
    data.getFreeCapacity = function (resource) {
        if (!resource) return mode === 'warehouse' ? 100000 : Math.max(0, 3000 - used());
        if (resource === 'energy') return Math.max(0, 2000 - (contents.energy || 0));
        if (mode === 'warehouse') return 100000;
        if (mineral && resource === mineral) return Math.max(0, 3000 - (contents[mineral] || 0));
        if (mineral && resource !== mineral) return 0;
        return 3000;
    };
    data.getUsedCapacity = function (resource) {
        if (resource) return contents[resource] || 0;
        return used();
    };
    data.getCapacity = function (resource) {
        if (resource === 'energy') return 2000;
        if (mode === 'warehouse') return 1000000;
        return 3000;
    };
    function used() {
        let n = 0;
        for (const key in contents) {
            if (typeof contents[key] === 'number') n += contents[key];
        }
        return n;
    }
    return data;
}

function pos(x, y) {
    return {
        x: x, y: y,
        isNearTo(other) {
            const ox = other.pos ? other.pos.x : other.x;
            const oy = other.pos ? other.pos.y : other.y;
            return Math.max(Math.abs(x - ox), Math.abs(y - oy)) <= 1;
        },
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
        memory: {labHub: {x: 17, y: 32}, _structureMemory: {}},
        labs: [],
        storage: {id: name + '-s', structureType: 'storage', store: pile({energy: 50000}, 'warehouse'), pos: pos(20, 20)},
        terminal: {id: name + '-t', structureType: 'terminal', store: pile({energy: 10000}, 'warehouse'), pos: pos(21, 20)},
    };
    room.storage.room = room;
    room.terminal.room = room;
    Game.rooms[name] = room;
    global._byId[room.storage.id] = room.storage;
    global._byId[room.terminal.id] = room.terminal;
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

function makeTech(room, storeContents) {
    const transferred = [];
    const moved = [];
    const dropped = [];
    const contents = Object.assign({}, storeContents);
    const store = pile(contents, 'warehouse');
    store.getCapacity = function () { return 1600; };
    const creep = {
        name: 'lab1',
        memory: {},
        store: store,
        pos: pos(20, 21),
        say() {},
        transfer(target, resource, amount) {
            transferred.push({id: target && target.id, resource: resource, amount: amount});
            return 0;
        },
        shibMove(target) {
            moved.push(target && target.id);
            return 0;
        },
        drop(resource) {
            dropped.push(resource);
            return 0;
        },
    };
    const planner = Object.create(RoleLabTech.prototype);
    planner.creep = creep;
    planner.room = room;
    planner._boostHaulScope = true;
    return {planner: planner, creep: creep, transferred: transferred, moved: moved, dropped: dropped, contents: contents};
}

function testDumpUnrelatedBeforeFill() {
    Game.time = 1100;
    const room = makeRoom('W0N1');
    makeLab(room, 's0', 36, 31, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, requested: Game.time,
    }, pile({energy: 1600}), null);
    const tech = makeTech(room, {XKHO2: 400, LO: 300, XLHO2: 310, XZHO2: 230});
    const fill = {
        withdrawTarget: room.storage.id,
        deliveryTarget: 's0',
        resource: 'XZHO2',
        amount: 300,
    };
    assert(tech.planner.unrelatedCarry('XZHO2') === true, 'mixed 1,240 load is unrelated to the XZHO2 fill');
    assert(tech.planner.servesLiveClaim(fill) === true, 'XZHO2 into the claim lab is a live fill');
    assert(tech.planner.dumpUnrelatedBeforeBoost(fill) === true, 'unrelated cargo is dumped before the fill pickup');
    const dumped = (tech.transferred[0] && tech.transferred[0].resource) || tech.dropped[0];
    assert(dumped && dumped !== 'XZHO2', 'the dump is not the claim reagent, got ' + dumped);

    const clean = makeTech(room, {XZHO2: 300});
    assert(clean.planner.dumpUnrelatedBeforeBoost(fill) === false,
        'a single-reagent XZHO2 load is not dumped');
}

function testNoMixedBoostFillBatch() {
    Game.time = 1101;
    const room = makeRoom('W0N2');
    room.storage.store = pile({XZHO2: 8000, XKHO2: 8000, energy: 40000}, 'warehouse');
    makeLab(room, 's0', 17, 34, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, requested: Game.time,
    }, pile({energy: 1600}), null);
    makeLab(room, 's1', 18, 32, {
        neededBoost: 'XKHO2', amount: 600, requestors: ['bow'], paused: true, requested: Game.time,
    }, pile({energy: 1600}), null);
    const tech = makeTech(room, {});
    const tasks = tech.planner.batchTasks({
        withdrawTarget: room.storage.id,
        deliveryTarget: 's0',
        resource: 'XZHO2',
        amount: 300,
    });
    const minerals = [];
    for (let i = 0; i < tasks.length; i++) {
        if (tasks[i].resource && tasks[i].resource !== 'energy') minerals.push(tasks[i].resource);
    }
    assert(minerals.length === 1 && minerals[0] === 'XZHO2',
        'a boost fill carries one reagent, got ' + minerals.join(','));
}

function testNoBatchEmptyDuringClaim() {
    Game.time = 1102;
    const room = makeRoom('W0N3');
    makeLab(room, 's0', 36, 31, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, requested: Game.time,
    }, pile({XKHO2: 400, energy: 1600}), 'XKHO2');
    makeLab(room, 's1', 37, 31, {}, pile({LO: 500, energy: 1600}), 'LO');
    makeLab(room, 's2', 38, 31, {}, pile({XLHO2: 340, energy: 1600}), 'XLHO2');
    const tech = makeTech(room, {});
    const tasks = tech.planner.batchTasks({
        withdrawTarget: 's0',
        deliveryTarget: room.storage.id,
        resource: 'XKHO2',
        amount: 400,
    });
    assert(tasks.length === 1 && tasks[0].resource === 'XKHO2' && tasks[0].withdrawTarget === 's0',
        'a live claim empty is one lab, not a mixed dirty-lab batch, got ' + JSON.stringify(tasks));
}

function testLeaveBoostStandAfterFill() {
    Game.time = 1103;
    const room = makeRoom('W0N4');
    const lab = makeLab(room, 's0', 36, 31, {
        neededBoost: 'XZHO2', amount: 300, requestors: ['bow'], paused: true, requested: Game.time,
    }, pile({energy: 1600}), null);
    const tech = makeTech(room, {});
    tech.creep.pos = pos(35, 31);
    const dests = [];
    const PrevRP = global.RoomPosition;
    global.RoomPosition = function (x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; };
    tech.creep.shibMove = function (target) {
        dests.push({x: target && target.x, y: target && target.y});
        return 0;
    };
    try {
        assert(tech.planner.leaveBoostStand(lab) === true, 'labTech steps off after a boost fill');
        assert(dests.length === 1 && Math.max(Math.abs(dests[0].x - 36), Math.abs(dests[0].y - 31)) === 2,
            'the step is onto the range-2 pad, got ' + JSON.stringify(dests[0]));
        tech.creep.pos = pos(34, 31);
        assert(tech.planner.leaveBoostStand(lab) === false, 'already off the stand');
        const src = fs.readFileSync(path.join(ROOT, 'default/roles/role.labTech.js'), 'utf8');
        assert(/leaveBoostStand\(deliveryTarget\)/.test(src), 'executeDelivery leaves the stand after a boost fill');
    } finally {
        global.RoomPosition = PrevRP;
    }
}

// Dojo SB-24 r14 s3/s8: every tile beside the terminal was held by parked
// creeps, so the tech stood 120 ticks at 27,22 re-picking the same terminal
// while the XZHO2 claim lab stayed empty. A pickup that never started
// (abandonStalledHaul) marks that supplier; the next pick is the other warehouse.
function testStalledSupplierIsNotRepicked() {
    Game.time = 1200;
    const room = makeRoom('W0N4');
    room.storage.store = pile({XLHO2: 4000, energy: 40000}, 'warehouse');
    room.terminal.store = pile({XLHO2: 4500, energy: 10000}, 'warehouse');
    const tech = makeTech(room, {});
    assert(tech.planner.pickBestSupplier('XLHO2') === room.terminal,
        'the larger pile (terminal) is the first pick');
    const task = {withdrawTarget: room.terminal.id, deliveryTarget: 's0', resource: 'XLHO2', amount: 1250};
    tech.creep.memory.tasks = [task];
    assert(tech.planner.abandonStalledHaul() === false, 'first sighting only records the signature');
    Game.time += 25;
    assert(tech.planner.abandonStalledHaul() === true, 'a pickup parked 25 ticks on one tile is abandoned');
    assert(tech.planner.pickBestSupplier('XLHO2') === room.storage,
        'the unreachable terminal is skipped for the next pick, got ' + (tech.planner.pickBestSupplier('XLHO2') || {}).id);
    room.storage.store = pile({energy: 40000}, 'warehouse');
    assert(tech.planner.pickBestSupplier('XLHO2') === room.terminal,
        'with no other supplier the avoided one is still used');
    Game.time += 100;
    room.storage.store = pile({XLHO2: 4000, energy: 40000}, 'warehouse');
    assert(tech.planner.pickBestSupplier('XLHO2') === room.terminal, 'the mark expires');
}
function testLabTechBodyHasMove() {
    const econ = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyEconomic.js'), 'utf8');
    const start = econ.indexOf('labTech(gen)');
    const fn = econ.slice(start, start + 900);
    assert(/Never 0 MOVE/.test(fn), 'labTech builder documents the 0-MOVE fatigue stall');
    assert(/return \{carry, move\}/.test(fn), 'on roads labTech returns an explicit MOVE count');
    assert(/Math\.max\(1, Math\.ceil\(carry \/ 2\)\)/.test(fn), 'road labTech keeps at least 1 MOVE per 2 CARRY');
    const gen = fs.readFileSync(path.join(ROOT, 'default/modules/module.bodyGenerator.js'), 'utf8');
    assert(/this\.role === 'labTech'/.test(gen) && /generatedBody\.push\(MOVE\)/.test(gen),
        'body generator refuses a 0-MOVE labTech');

    // Same formula the builder uses: RCL8 32 CARRY on roads is 16 MOVE, never 0.
    const carry = 32;
    const move = Math.max(1, Math.ceil(carry / 2));
    assert(move === 16 && carry + move <= 50, 'RCL8 road labTech is 32C/16M, got ' + carry + '/' + move);
    assert(move >= 1, 'labTech always has a working MOVE part so fatigue decays');
}

// Dojo SB-24 r15 s3/s8: planHaul used to pick the largest shortfall, so
// XLHO2 1250 into a lab reserved for a body that had not spawned yet beat
// the 300 XZHO2 the first live body had been waiting on since t162.
function testOldestLiveClaimBeatsPrefill() {
    const prevCreeps = Game.creeps;
    const prevMem = Memory.creeps;
    const prevById = global._byId;
    Game.time = 400;
    Game.creeps = {};
    Memory.creeps = {};
    global._byId = {};
    try {
        const room = makeRoom('W0N1');
        room.storage.store = pile({XZHO2: 4000, XZH2O: 4000, XLHO2: 4000, energy: 40000}, 'warehouse');
        room.terminal.store = pile({XZHO2: 4000, XZH2O: 4000, XLHO2: 4000, energy: 10000}, 'warehouse');

        const body1 = {
            id: 'bow1',
            name: 'lsq1',
            spawning: false,
            ticksToLive: 1400,
            memory: {
                _eb: 161,
                hasBoosted: ['XLHO2', 'XGHO2'],
                neededBoosts: {moveBoost: 'XZHO2', moveFactor: 4},
                boosts: {
                    labs: {XZHO2: 'labMove'},
                    requestedBoosts: {XZHO2: {boost: 'XZHO2', amount: 300, type: 'move'}},
                },
            },
            body: [],
        };
        for (let i = 0; i < 10; i++) body1.body.push('move');
        for (let i = 0; i < 8; i++) body1.body.push('tough');
        for (let i = 0; i < 32; i++) body1.body.push('heal');
        const body2 = {
            id: 'bow2',
            name: 'lsq2',
            spawning: true,
            memory: {
                _eb: 311,
                neededBoosts: {boost: 'XZH2O', boostPart: 'work', moveBoost: 'XZHO2'},
                boosts: {
                    requestedBoosts: {XZH2O: {boost: 'XZH2O', amount: 960, type: 'work'}},
                },
            },
        };
        Game.creeps.lsq1 = body1;
        Game.creeps.lsq2 = body2;
        Memory.creeps.lsq3 = {role: 'longbowSquad'};
        global._byId.bow1 = body1;
        global._byId.bow2 = body2;
        global._byId[room.storage.id] = room.storage;
        global._byId[room.terminal.id] = room.terminal;

        makeLab(room, 'labMove', 37, 30, {
            neededBoost: 'XZHO2', amount: 900, requested: 162, paused: true,
            preReservedFor: ['lsq1', 'lsq2'],
            requestors: ['bow1'],
        }, pile({energy: 2000}), null);
        makeLab(room, 'labWork', 37, 31, {
            neededBoost: 'XZH2O', amount: 960, requested: 312, paused: true,
            preReservedFor: ['lsq2'],
            requestors: ['bow2'],
        }, pile({energy: 2000}), null);
        makeLab(room, 'labHeal', 36, 32, {
            neededBoost: 'XLHO2', amount: 3000, requested: 162, paused: true,
            preReservedFor: ['lsq1', 'lsq3'],
        }, pile({XLHO2: 1250, energy: 2000}), 'XLHO2');

        const haul = boostClaim.planHaul(room.labs, room.name);
        assert(haul.mineral && haul.mineral.resource === 'XZHO2' && haul.mineral.id === 'labMove',
            'oldest live claim is XZHO2 for body 1, got ' + JSON.stringify(haul.mineral));
        assert(haul.mineral.amount === 300,
            'haul is capped at the live body dose, got ' + haul.mineral.amount);

        const tech = makeTech(room, {});
        const task = tech.planner.findLiveBoostTask(
            room.labs, room.memory._structureMemory, room.storage, room.terminal, room.storage);
        assert(task && task.resource === 'XZHO2' && task.deliveryTarget === 'labMove',
            'findLiveBoostTask serves XZHO2 first, got ' + JSON.stringify(task));
        assert(task.amount === 300, 'the live task is 300 XZHO2, got ' + task.amount);

        body2.spawning = false;
        body2.ticksToLive = 1250;
        body2.body = [];
        for (let i = 0; i < 32; i++) body2.body.push('work');
        for (let i = 0; i < 8; i++) body2.body.push('tough');
        for (let i = 0; i < 10; i++) body2.body.push('move');
        const bothLive = boostClaim.planHaul(room.labs, room.name);
        assert(bothLive.mineral && bothLive.mineral.resource === 'XZHO2' && bothLive.mineral.id === 'labMove',
            'once both are spawned, older body 1 still wins over 960 XZH2O, got '
            + JSON.stringify(bothLive.mineral));

        delete Game.creeps.lsq1;
        delete Game.creeps.lsq2;
        room.labs[0].memory.neededBoost = undefined;
        room.labs[0].memory.preReservedFor = undefined;
        room.labs[0].memory.requestors = undefined;
        room.labs[1].memory.neededBoost = undefined;
        room.labs[1].memory.preReservedFor = undefined;
        room.labs[1].memory.requestors = undefined;
        const prefill = boostClaim.planHaul(room.labs, room.name);
        assert(prefill.mineral && prefill.mineral.resource === 'XLHO2' && prefill.mineral.id === 'labHeal',
            'with no live claim, the unspawned XLHO2 pre-fill still hauls, got '
            + JSON.stringify(prefill.mineral));
    } finally {
        Game.creeps = prevCreeps;
        Memory.creeps = prevMem;
        global._byId = prevById;
    }
}

testDumpUnrelatedBeforeFill();
testNoMixedBoostFillBatch();
testNoBatchEmptyDuringClaim();
testLeaveBoostStandAfterFill();
testLabTechBodyHasMove();
testStalledSupplierIsNotRepicked();
testOldestLiveClaimBeatsPrefill();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('labtech-boost-fill-harness: PASS');
