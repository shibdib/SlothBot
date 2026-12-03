'use strict';

/*
 * Boost lifecycle owner: open / close / sweep with fixtures. No live Screeps.
 * Run: node test/boost-lifecycle-harness.js
 */

const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/pathFinder',
    'default/misc',
    'default/roles',
    'default/prototypes',
    'default/modules/terminal',
    'default/modules/highCommand',
    'default/modules/spawning',
    'default/modules/bodies',
    'default/modules/roomPlanner',
];

const fs = require('fs');
const Module = require('module');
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
let passed = 0;
function assert(cond, msg) {
    if (cond) passed++;
    else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

global.Game = {time: 1000, creeps: {}, rooms: {}, getObjectById: function (id) {
    return global._byId && global._byId[id] || null;
}};
global.Memory = {creeps: {}, targetRooms: {}};
global._byId = {};
global.LAB_MINERAL_CAPACITY = 3000;
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.BOOST_COMPONENTS = {};
global.BOOST_USE = {};
global.log = {a() {}, e() {}, w() {}, d() {}};
global.PathFinder = {CostMatrix: function CostMatrix() {}, search() { return {path: [], ops: 0}; }};
global.CREEP_LIFE_TIME = 1500;
// Modules such as pathTraffic and spawnHub read direction and body constants
// at load time. Define them before anything is required.
const HARNESS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let d = 0; d < HARNESS_DIRS.length; d++) {
    if (global[HARNESS_DIRS[d]] == null) global[HARNESS_DIRS[d]] = d + 1;
}
const HARNESS_CONSTS = {
    MOVE: 'move', WORK: 'work', CARRY: 'carry', ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal', TOUGH: 'tough', CLAIM: 'claim',
    OK: 0, ERR_NOT_OWNER: -1, ERR_NO_PATH: -2, ERR_BUSY: -4, ERR_NOT_FOUND: -5,
    ERR_NOT_ENOUGH_RESOURCES: -6, ERR_INVALID_TARGET: -7, ERR_FULL: -8, ERR_NOT_IN_RANGE: -9,
    ERR_TIRED: -11, ERR_NO_BODYPART: -12,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
};
for (const key in HARNESS_CONSTS) {
    if (global[key] == null) global[key] = HARNESS_CONSTS[key];
}
// bodyHelpers.js and other bot modules read structure, look, and find constants
// at load time. Define the ones not set above before requiring role.labTech.js.
const HARNESS_STRUCTURES = {
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_STORAGE: 'storage',
    STRUCTURE_LINK: 'link', STRUCTURE_TERMINAL: 'terminal', STRUCTURE_TOWER: 'tower',
    STRUCTURE_LAB: 'lab', STRUCTURE_FACTORY: 'factory', STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_CONTAINER: 'container', STRUCTURE_ROAD: 'road', STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_NUKER: 'nuker', STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_EXTRACTOR: 'extractor', STRUCTURE_PORTAL: 'portal', STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_CONTROLLER: 'controller', STRUCTURE_INVADER_CORE: 'invaderCore',
    FIND_STRUCTURES: 1, FIND_CREEPS: 2, FIND_DROPPED_RESOURCES: 3, FIND_TOMBSTONES: 4,
    LOOK_CREEPS: 'creep', LOOK_STRUCTURES: 'structure', LOOK_CONSTRUCTION_SITES: 'constructionSite',
    RESOURCE_ENERGY: 'energy',
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'link', 'constructedWall', 'storage', 'tower',
        'observer', 'powerSpawn', 'powerBank', 'lab', 'terminal', 'nuker', 'factory', 'invaderCore'],
};
for (const key in HARNESS_STRUCTURES) {
    if (global[key] == null) global[key] = HARNESS_STRUCTURES[key];
}
// tools.profiler reads Screeps globals at load time. Stub the ones not defined here.
const SCREEPS_STUBS = [
    'RawMemory', 'InterShardMemory', 'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke',
    'OwnedStructure', 'PowerCreep', 'Resource', 'RoomObject', 'RoomPosition', 'RoomVisual',
    'Ruin', 'Source', 'Store', 'Structure', 'StructureContainer', 'StructureController',
    'StructureExtension', 'StructureExtractor', 'StructureFactory', 'StructureInvaderCore',
    'StructureKeeperLair', 'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver',
    'StructurePowerBank', 'StructurePowerSpawn', 'StructurePortal', 'StructureRampart',
    'StructureRoad', 'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone', 'Room',
];
for (let i = 0; i < SCREEPS_STUBS.length; i++) {
    if (global[SCREEPS_STUBS[i]] == null) global[SCREEPS_STUBS[i]] = function ScreepsStub() {};
}

const owner = require(path.join(ROOT, 'default/modules/module.boostLifecycle.js'));
const boostClaim = require(path.join(ROOT, 'default/modules/module.boostClaim.js'));

function store(contents) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function () { return 3000; };
    data.getUsedCapacity = function (r) { return r ? (contents[r] || 0) : 0; };
    return data;
}

function makeRoom(name) {
    const room = {name: name, memory: {_structureMemory: {}}, labs: []};
    Game.rooms[name] = room;
    return room;
}

function makeLab(room, id, mem) {
    const memory = mem || {};
    room.memory._structureMemory[id] = memory;
    const lab = {id: id, room: room, memory: memory, store: store({}), mineralType: null};
    room.labs.push(lab);
    global._byId[id] = lab;
    return lab;
}

function reset() {
    Game.time += 100;
    Game.creeps = {};
    Game.rooms = {};
    Memory.creeps = {};
    global._byId = {};
}

function makeCreep(name, roomName, extra) {
    const mem = Object.assign({role: 'longbowSquad', colony: roomName, misc: {}}, extra || {});
    const creep = {id: 'id-' + name, name: name, memory: mem, room: Game.rooms[roomName] || null, body: []};
    Game.creeps[name] = creep;
    Memory.creeps[name] = mem;
    global._byId[creep.id] = creep;
    return creep;
}

function pins() {
    return {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2', moveBoost: 'XZHO2'};
}

function requested() {
    return {
        XLHO2: {boost: 'XLHO2', amount: 300, type: 'heal'},
        XGHO2: {boost: 'XGHO2', amount: 240, type: 'tough'},
    };
}

function labsFor(name) {
    return {XLHO2: 'lab-a', XGHO2: 'lab-b'};
}

function setupWave(name, roomName) {
    const room = Game.rooms[roomName] || makeRoom(roomName);
    const creep = makeCreep(name, roomName, {
        neededBoosts: pins(),
        boosts: {requestedBoosts: requested(), labs: labsFor(name)},
        hasBoosted: [],
    });
    const labA = makeLab(room, 'lab-a', {neededBoost: 'XLHO2', amount: 300, preReservedFor: [name], requestors: [creep.id], paused: true});
    const labB = makeLab(room, 'lab-b', {neededBoost: 'XGHO2', amount: 240, preReservedFor: [name], requestors: [creep.id], paused: true});
    return {creep: creep, room: room, labA: labA, labB: labB};
}

function leftoverOnCreep(mem) {
    return !!(mem.neededBoosts || mem.boosts);
}

function leftoverOnLab(rec, name) {
    if (!rec) return false;
    const named = (rec.preReservedFor && rec.preReservedFor.indexOf(name) >= 0)
        || (rec.requestors && rec.requestors.indexOf('id-' + name) >= 0);
    return !!(rec.neededBoost && named);
}

// 1. fully boosted
(function testFullyBoosted() {
    reset();
    const w = setupWave('lsq1', 'W1N1');
    owner.open(w.creep, {neededBoosts: pins()});
    w.creep.memory.hasBoosted = ['XLHO2', 'XGHO2', 'XZHO2'];
    w.creep.memory.neededBoosts = {boost: 'XLHO2', boostPart: 'heal', toughBoost: 'XGHO2'};
    const counts = {heal: 4, tough: 2, move: 2};
    const refused = owner.close(w.creep, 'fully-boosted', {counts: {heal: 4, tough: 2}});
    assert(refused.closed === true || refused.closed === false, 'close returns a verdict');
    w.creep.memory.hasBoosted = ['XLHO2', 'XGHO2'];
    const done = owner.close(w.creep, 'fully-boosted', {counts: {heal: 4, tough: 2, move: 2}});
    assert(done.closed === true, 'a fully boosted body closes');
    assert(!w.creep.memory.neededBoosts, 'fully boosted clears neededBoosts');
    assert(!w.creep.memory.boosts, 'fully boosted clears boosts.labs and requestedBoosts together');
    assert(!leftoverOnLab(w.labA.memory, 'lsq1') && !leftoverOnLab(w.labB.memory, 'lsq1'),
        'fully boosted releases the creep from every lab');
    assert(w.creep.memory.boostAttempt === true, 'fully boosted sets boostAttempt');
    void counts;
})();

// The #239 rule: fully-boosted is refused while a required part is unboosted.
(function testFinishRefusedWhileRequiredOpen() {
    reset();
    const w = setupWave('lsq2', 'W1N2');
    w.creep.memory.hasBoosted = [];
    const verdict = owner.close(w.creep, 'fully-boosted', {counts: {heal: 4, tough: 2}});
    assert(verdict.closed === false && verdict.refused === 'required-unboosted',
        'fully-boosted is refused while heal and tough are still unboosted');
    assert(!!w.creep.memory.neededBoosts && !!w.creep.memory.boosts,
        'a refused close leaves the claim in place');
})();

// 2. give-up timeout
(function testGiveUpTimeout() {
    reset();
    const w = setupWave('lsq3', 'W1N3');
    const v = owner.close(w.creep, 'give-up-timeout', {counts: {heal: 4, tough: 2}});
    assert(v.closed === true, 'a timeout give-up closes even while parts are unboosted');
    assert(!w.creep.memory.neededBoosts && !w.creep.memory.boosts, 'timeout clears pins and labs');
    assert(!leftoverOnLab(w.labA.memory, 'lsq3'), 'timeout releases the lab claim');
    assert(w.creep.memory.boostAttempt === true, 'timeout sets boostAttempt');
})();

// 3. give-up missing compound
(function testGiveUpMissingCompound() {
    reset();
    const w = setupWave('lsq4', 'W1N4');
    const v = owner.close(w.creep, 'give-up-missing-compound', {counts: {heal: 4}});
    assert(v.closed === true, 'a missing compound give-up closes');
    assert(!w.creep.memory.neededBoosts && !w.creep.memory.boosts, 'missing compound clears pins and labs');
    assert(!leftoverOnLab(w.labB.memory, 'lsq4'), 'missing compound releases the lab it could not fill');
})();

// 4. give-up lab lost
(function testGiveUpLabLost() {
    reset();
    const w = setupWave('lsq5', 'W1N5');
    delete global._byId['lab-a'];
    const v = owner.close(w.creep, 'give-up-lab-lost', {counts: {heal: 4}});
    assert(v.closed === true, 'a lost lab give-up closes');
    assert(!w.creep.memory.neededBoosts && !w.creep.memory.boosts, 'lab lost clears pins and labs');
    assert(!leftoverOnLab(w.labB.memory, 'lsq5'), 'lab lost still releases the surviving lab');
})();

// 5. creep dead: removed from Game.creeps and Memory.creeps is still named by a lab
(function testCreepDead() {
    reset();
    const w = setupWave('lsq6', 'W1N6');
    delete Game.creeps.lsq6;
    const v = owner.close({name: 'lsq6', id: 'id-lsq6', memory: w.creep.memory}, 'dead');
    assert(v.closed === true, 'dead closes');
    assert(!w.creep.memory.neededBoosts && !w.creep.memory.boosts, 'dead clears pins and labs');
    assert(!leftoverOnLab(w.labA.memory, 'lsq6'), 'dead releases the lab claim');
    assert(w.creep.memory.boostAttempt === undefined, 'dead does not mark boostAttempt');
})();

(function testDeadSweepRemovesNamedLab() {
    reset();
    const w = setupWave('lsq7', 'W1N7');
    delete Game.creeps.lsq7;
    delete global._byId['id-lsq7'];
    const r = owner.sweep({now: Game.time, force: true});
    assert(r.swept >= 1, 'sweep closes a dead creep with a live claim, swept=' + r.swept);
    assert(!leftoverOnLab(w.labA.memory, 'lsq7') && !leftoverOnLab(w.labB.memory, 'lsq7'),
        'sweep releases the dead creep from every lab');
    assert(!Memory.creeps.lsq7.neededBoosts && !Memory.creeps.lsq7.boosts, 'sweep clears the dead creep pins');
})();

// 6. creep recycled
(function testRecycled() {
    reset();
    const w = setupWave('lsq8', 'W1N8');
    w.creep.memory.recycling = true;
    const v = owner.close(w.creep, 'recycled', {counts: {heal: 4}});
    assert(v.closed === true, 'recycled closes');
    assert(!w.creep.memory.neededBoosts && !w.creep.memory.boosts, 'recycled clears pins and labs');
    assert(!leftoverOnLab(w.labA.memory, 'lsq8'), 'recycled releases the lab claim');
    assert(w.creep.memory.boostAttempt === true, 'recycled sets boostAttempt for a body that was given up');
})();

// 7. leak-sweep: leftover pins, empty labs:{}, and a lab left reserved after
// memory.boosts was deleted. One sweep closes them via close(); a second is a no-op.
(function testLeakSweep() {
    reset();
    const room = makeRoom('W1N9');
    const creep = makeCreep('lsq9', 'W1N9', {
        neededBoosts: pins(),
        boosts: {requestedBoosts: requested(), labs: {}},
        hasBoosted: ['XLHO2', 'XGHO2', 'XZHO2'],
    });
    const orphan = makeLab(room, 'lab-orphan', {
        neededBoost: 'XKHO2', amount: 300, preReservedFor: ['lsq9'], requestors: ['id-lsq9'], paused: true,
    });
    const first = owner.sweep({now: Game.time, force: true});
    assert(first.swept >= 1, 'leak sweep closes the leftover claim, swept=' + first.swept);
    assert(!creep.memory.neededBoosts, 'leak sweep clears leftover neededBoosts');
    assert(!creep.memory.boosts, 'leak sweep clears empty boosts.labs');
    assert(!leftoverOnLab(orphan.memory, 'lsq9'), 'leak sweep releases the lab left reserved');
    const second = owner.sweep({now: Game.time, force: true});
    assert(second.swept === 0, 'a second sweep is a no-op, swept=' + second.swept);
})();

// A spawning wave body has a pre-reservation but no pins yet. The leak sweep
// must not clear its claim while the creep still exists and has not boosted.
(function testLeakSweepKeepsLiveWaveClaim() {
    reset();
    const room = makeRoom('W2N1');
    makeCreep('lsq12', 'W2N1', {});
    const lab = makeLab(room, 'lab-wave', {
        neededBoost: 'XLHO2', amount: 300, preReservedFor: ['lsq12'], paused: true,
    });
    owner.sweep({now: Game.time, force: true});
    assert(lab.memory.neededBoost === 'XLHO2', 'leak sweep keeps the claim of a live unboosted creep');
    owner.close(Game.creeps.lsq12, 'give-up-timeout', {force: true});
    assert(!leftoverOnLab(lab.memory, 'lsq12'), 'close releases that wave claim');
})();

// Owner idempotence: open twice with the same pins records once.
(function testOpenIdempotent() {
    reset();
    const creep = makeCreep('lsq10', 'W1N10', {});
    owner.open(creep, {neededBoosts: pins()});
    const first = JSON.stringify(creep.memory.neededBoosts);
    owner.open(creep, {neededBoosts: pins()});
    assert(JSON.stringify(creep.memory.neededBoosts) === first, 'open is idempotent for the same pins');
    assert(boostClaim && typeof boostClaim.release === 'function', 'owner uses the boostClaim module');
})();

// Open then close pairs: open adopts the lab, close releases it and clears pins.
(function testOpenThenCloseIsPaired() {
    reset();
    const w = setupWave('lsq11', 'W1N11');
    owner.open(w.creep, {neededBoosts: pins()});
    const v = owner.close(w.creep, 'give-up-timeout', {force: true});
    assert(v.closed === true, 'paired close closes');
    assert(!w.creep.memory.neededBoosts && !w.creep.memory.boosts, 'paired close clears pins and boosts map');
    assert(!leftoverOnLab(w.labA.memory, 'lsq11') && !leftoverOnLab(w.labB.memory, 'lsq11'),
        'paired close releases both labs');
    const again = owner.close(w.creep, 'give-up-timeout', {force: true});
    assert(again.closed === true, 'a second close on a clean creep is harmless');
})();

// Dirty-lab boost fill: three claim labs hold foreign minerals and one
// unrelated lab is dirty too. One labTech trip must empty the three claim
// labs and skip the unrelated lab. Carry on a storage-bound empty is not
// deposited before the next empty.
(function testDirtyClaimLabsBatchedFirst() {
    reset();
    global.STRUCTURE_LAB = 'lab';
    global.STRUCTURE_STORAGE = 'storage';
    global.STRUCTURE_TERMINAL = 'terminal';
    global.RESOURCE_ENERGY = 'energy';
    global.RESOURCE_BATTERY = 'battery';
    global.RESOURCE_POWER = 'power';
    global.RESOURCE_OPS = 'ops';
    global.COMMODITIES = {};
    global.ALL_BOOSTS = [];
    global.REACTION_AMOUNT = 10000;
    global.ORDER_SELL = 'sell';
    global.TERMINAL_CAPACITY = 300000;
    global.STORAGE_CAPACITY = 1000000;
    global.FIND_STRUCTURES = 1;
    global.LAB_REACTION_MINERAL = 5;
    const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));

    const room = makeRoom('W3N1');
    const storage = {id: 'st', structureType: 'storage', store: {energy: 50000}};
    global._byId.st = storage;
    room.storage = storage;
    function dirtyLab(id, mineral, amount, mem) {
        room.memory._structureMemory[id] = mem;
        const lab = {
            id: id, room: room, memory: mem, structureType: 'lab',
            mineralType: mineral, store: {[mineral]: amount},
        };
        room.labs.push(lab);
        global._byId[id] = lab;
        return lab;
    }
    dirtyLab('xlho', 'UH2O', 300, {neededBoost: 'XLHO2', amount: 300, paused: true});
    dirtyLab('xgho', 'ZO', 300, {neededBoost: 'XGHO2', amount: 300, paused: true});
    dirtyLab('xzho', 'KO', 300, {neededBoost: 'XZHO2', amount: 300, paused: true});
    dirtyLab('junk', 'OH', 300, {});

    const planner = Object.create(RoleLabTech.prototype);
    planner.room = room;
    planner.creep = {
        memory: {role: 'labTech'},
        store: {
            getCapacity: () => 1000,
            getFreeCapacity: () => 1000,
            getUsedCapacity: () => 0,
        },
    };

    // One selection: the first claim empty plus every other claim lab.
    const trip = planner.batchTasks({
        withdrawTarget: 'xlho', deliveryTarget: 'st', resource: 'UH2O', amount: 300,
    });
    const sources = trip.map(t => t.withdrawTarget).sort().join(',');
    assert(trip.length === 3, 'one trip empties all three claim labs, got ' + trip.length);
    assert(sources === 'xgho,xlho,xzho',
        'the trip covers only the claim labs, not the unrelated dirty lab, got ' + sources);

    // Mixed carry on a storage-bound empty is not deposited first.
    planner.creep = {
        memory: {role: 'labTech'},
        store: {
            UH2O: 300, ZO: 0,
            getCapacity: () => 1000,
            getFreeCapacity: () => 700,
            getUsedCapacity: () => 300,
        },
    };
    assert(planner.dumpUnrelatedBeforeBoost(trip[1]) === false,
        'a storage-bound claim empty does not detour to deposit the carry');

    // Ordering: an unrelated dirty lab is listed first. The first empty is
    // still a lab assigned to a needed boost, and one trip clears all three
    // claim labs (one selection instead of one per lab).
    const room2 = makeRoom('W3N2');
    const storage2 = {id: 'st2', structureType: 'storage', store: {energy: 50000}};
    global._byId.st2 = storage2;
    room2.storage = storage2;
    function dirty2(id, mineral, amount, mem) {
        room2.memory._structureMemory[id] = mem;
        const l = {
            id: id, room: room2, memory: mem, structureType: 'lab',
            mineralType: mineral, store: {[mineral]: amount},
        };
        room2.labs.push(l);
        global._byId[id] = l;
        return l;
    }
    dirty2('junk2', 'OH', 300, {});
    const claimIds = ['c-xlho', 'c-xgho', 'c-xzho'];
    dirty2('c-xlho', 'UH2O', 300, {neededBoost: 'XLHO2', amount: 300, paused: true, preReservedFor: ['lsqD']});
    dirty2('c-xgho', 'ZO', 300, {neededBoost: 'XGHO2', amount: 300, paused: true, preReservedFor: ['lsqD']});
    dirty2('c-xzho', 'KO', 300, {neededBoost: 'XZHO2', amount: 300, paused: true, preReservedFor: ['lsqD']});

    const planner2 = Object.create(RoleLabTech.prototype);
    planner2.room = room2;
    planner2.creep = {
        memory: {role: 'labTech'},
        store: {
            getCapacity: () => 1000,
            getFreeCapacity: () => 1000,
            getUsedCapacity: () => 0,
        },
    };
    const structMem2 = room2.memory._structureMemory;
    let selections = 0;
    let firstId = null;
    while (selections < 6) {
        const pick = planner2.findLabWrongMineralTask(room2.labs, structMem2, storage2, undefined, new Set());
        if (!pick) break;
        selections++;
        if (selections === 1) firstId = pick.withdrawTarget;
        const batch = planner2.batchTasks(pick);
        for (let b = 0; b < batch.length; b++) {
            const emptied = global._byId[batch[b].withdrawTarget];
            if (emptied && emptied.structureType === 'lab') {
                emptied.mineralType = null;
                emptied.store = {};
            }
        }
        if (claimIds.every(id => !global._byId[id].mineralType)) break;
    }
    assert(claimIds.indexOf(firstId) >= 0,
        'the first empty is a lab assigned to a needed boost, not the unrelated dirty lab, got ' + firstId);
    assert(claimIds.every(id => !global._byId[id].mineralType),
        'every claim lab is clear after the selections');
    assert(selections < 3,
        'one batched trip clears all three claim labs, selections=' + selections);
    assert(!!global._byId.junk2.mineralType, 'the unrelated dirty lab is left for later');
}());

if (failed) {
    console.error(failed + ' failed, ' + passed + ' passed');
    process.exit(1);
}
console.log('boost lifecycle harness ok (' + passed + ' asserts)');
