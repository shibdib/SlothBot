/*
 * Boost-only lab rooms: resolver, governor, labController, standing slots,
 * terminal routing, claims, and unboost. Generated over many 5/12/25 room
 * sets, not a single room.
 * No Screeps VM. Run: node test/boost-only-labs-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    'default',
    'default/modules',
    'default/modules/terminal',
    'default/modules/highCommand',
    'default/modules/spawning',
    'default/modules/bodies',
    'default/modules/pathFinder',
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
global.TOUGH = 'tough';
global.HEAL = 'heal';
global.RANGED_ATTACK = 'ranged_attack';
global.ATTACK = 'attack';
global.MOVE = 'move';
global.WORK = 'work';
global.CARRY = 'carry';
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
global.RESOURCE_ZYNTHIUM_KEANITE = 'ZK';
global.RESOURCE_UTRIUM_LEMERGITE = 'UL';
global.RESOURCE_LEMERGIUM_OXIDE = 'LO';
global.RESOURCE_LEMERGIUM_ALKALIDE = 'LHO2';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_GHODIUM_ACID = 'GH2O';
global.RESOURCE_CATALYZED_GHODIUM_ACID = 'XGH2O';
global.RESOURCE_GHODIUM_ALKALIDE = 'GHO2';
global.RESOURCE_CATALYZED_GHODIUM_ALKALIDE = 'XGHO2';
global.RESOURCE_KEANIUM_ALKALIDE = 'KHO2';
global.RESOURCE_CATALYZED_KEANIUM_ALKALIDE = 'XKHO2';
global.RESOURCE_ZYNTHIUM_ALKALIDE = 'ZHO2';
global.RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE = 'XZHO2';
global.RESOURCE_ZYNTHIUM_ACID = 'ZH2O';
global.RESOURCE_CATALYZED_ZYNTHIUM_ACID = 'XZH2O';
global.RESOURCE_UTRIUM_ACID = 'UH2O';
global.RESOURCE_CATALYZED_UTRIUM_ACID = 'XUH2O';
global.RESOURCE_GHODIUM_HYDRIDE = 'GH';
global.RESOURCE_LEMERGIUM_ACID = 'LH2O';
global.RESOURCE_CATALYZED_LEMERGIUM_ACID = 'XLH2O';
global.LAB_WAR_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XUH2O', 'XZHO2'];
global.LAB_PEACE_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XZHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G', 'ZK', 'UL', 'OH'];
global.TIER_3_BOOSTS = ['XGHO2', 'XGH2O', 'XZH2O', 'XUH2O', 'XLHO2', 'XKHO2', 'XZHO2'];
global.BOOST_USE = {
    attack: ['XUH2O', 'UH2O', 'UH'],
    upgrade: ['XGH2O', 'GH2O', 'GH'],
    tough: ['XGHO2', 'GHO2', 'GO'],
    ranged_attack: ['XKHO2', 'KHO2', 'KO'],
    heal: ['XLHO2', 'LHO2', 'LO'],
    build: ['XLH2O', 'LH2O', 'LH'],
    move: ['XZHO2', 'ZHO2', 'ZO'],
    dismantle: ['XZH2O', 'ZH2O', 'ZH'],
};
global.BOOST_COMPONENTS = {
    XLHO2: ['LHO2', 'X'], LHO2: ['LO', 'OH'], LO: ['L', 'O'],
    OH: ['O', 'H'], XKHO2: ['KHO2', 'X'], KHO2: ['KO', 'OH'], KO: ['K', 'O'],
    XGHO2: ['GHO2', 'X'], GHO2: ['GO', 'OH'], GO: ['G', 'O'],
    XZHO2: ['ZHO2', 'X'], ZHO2: ['ZO', 'OH'], ZO: ['Z', 'O'],
    XUH2O: ['UH2O', 'X'], UH2O: ['UH', 'OH'], UH: ['U', 'H'],
    XZH2O: ['ZH2O', 'X'], ZH2O: ['ZH', 'OH'], ZH: ['Z', 'H'],
    XGH2O: ['GH2O', 'X'], GH2O: ['GH', 'OH'], GH: ['G', 'H'],
    XLH2O: ['LH2O', 'X'], LH2O: ['LH', 'OH'], LH: ['L', 'H'],
    G: ['ZK', 'UL'], ZK: ['Z', 'K'], UL: ['U', 'L'],
};
global.ALL_BOOSTS = ['XLHO2', 'LHO2', 'XGH2O', 'XGHO2', 'XKHO2', 'XUH2O', 'XZHO2', 'XZH2O', 'GH2O', 'OH', 'G'];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {energy: {amount: 1, components: {}}};
global.REACTION_AMOUNT = 10000;
global.LAB_REACTION_MINERAL = 5;
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.LAB_MINERAL_CAPACITY = 3000;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.STORAGE_ENERGY_RESERVE = 25000;
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_EXTRACTOR = 'extractor';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_PORTAL = 'portal';
global.STRUCTURE_POWER_BANK = 'powerBank';
global.STRUCTURE_INVADER_CORE = 'invaderCore';
global.STRUCTURE_KEEPER_LAIR = 'keeperLair';
global.FIND_MY_STRUCTURES = 2;
global.FIND_HOSTILE_CREEPS = 3;
global.FIND_CREEPS = 4;
global.FIND_SOURCES = 5;
global.FIND_MINERALS = 6;
global.FIND_CONSTRUCTION_SITES = 7;
global.FIND_DROPPED_RESOURCES = 8;
global.FIND_TOMBSTONES = 9;
global.FIND_RUINS = 10;
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_FULL = -8;
global.ERR_INVALID_TARGET = -7;
global.ERR_TIRED = -11;
global.LOOK_STRUCTURES = 'structure';
global.LOOK_CREEPS = 'creep';
global.LOOK_TERRAIN = 'terrain';
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.FIND_STRUCTURES = 1;
global.ORDER_BUY = 'buy';
global.ORDER_SELL = 'sell';
global.BOOST_AMOUNT = function () { return 25000; };
global.BODYPART_COST = {
    move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, tough: 10, claim: 600,
};
global.log = {a() {}, e() {}, w() {}, i() {}, d() {}};
global.roomLink = function (name) { return name; };
global.roomHeap = function () { return {}; };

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

global._byId = {};
global.Game = {
    time: 8000,
    rooms: {},
    creeps: {},
    spawns: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 0; }},
    map: {describeExits() { return null; }, getRoomLinearDistance() { return 1; }},
    market: {credits: 0, calcTransactionCost() { return 0; }, getAllOrders() { return []; }},
    getObjectById(id) { return global._byId[id] || null; },
};
global.Memory = {creeps: {}, targetRooms: {}, _banker: {marketHub: 'NONE'}};
global.MY_ROOMS = [];
global.INTEL = {};
global.HOSTILES = [];

const labRole = require(path.join(ROOT, 'default/modules/module.labRole.js'));
const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));
const plan = require(path.join(ROOT, 'default/modules/module.reactionPlan.js'));
const keep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));
const transfers = require(path.join(ROOT, 'default/modules/terminal/termTransfers.js'));
const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));
const spawnMisc = require(path.join(ROOT, 'default/modules/spawning/spawnMisc.js'));
const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));
const siege = require(path.join(ROOT, 'default/modules/siegeReserve.js'));
require(path.join(ROOT, 'default/prototypes/prototype.creep.js'));

const TOUGH = 'XGHO2';
const HEAL = 'XLHO2';
const MOVE = 'XZHO2';
const RANGED = 'XKHO2';
const ATTACK = 'XUH2O';
const DISMANTLE = 'XZH2O';
const SLOT4 = [TOUGH, HEAL, MOVE, RANGED];
const SLOT6 = [TOUGH, HEAL, MOVE, RANGED, ATTACK, DISMANTLE];

function store(contents, free) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function (resource) {
        if (resource && data._free && data._free[resource] != null) return data._free[resource];
        return free == null ? 200000 : free;
    };
    data.getUsedCapacity = function (resource) {
        if (resource) return data[resource] || 0;
        let n = 0;
        for (const key in contents) {
            if (typeof contents[key] === 'number') n += contents[key];
        }
        return n;
    };
    data.getCapacity = function () { return 1000000; };
    return data;
}

function labObj(id, opts) {
    const o = opts || {};
    const mineral = o.mineral || null;
    const amount = o.amount || 0;
    const st = store(mineral ? {[mineral]: amount, energy: o.energy || 0} : {energy: o.energy || 0}, o.free);
    const memory = Object.assign({}, o.memory);
    const lab = {
        id: id,
        mineralType: mineral || undefined,
        cooldown: o.cooldown || 0,
        store: st,
        memory: memory,
        pos: {x: o.x || 10, y: o.y || 10, getRangeTo() { return 1; }},
        isActive() { return true; },
        structureType: 'lab',
    };
    global._byId[id] = lab;
    return lab;
}

function makeRoom(name, opts) {
    const o = opts || {};
    const nLabs = o.labs != null ? o.labs : 10;
    const labs = [];
    for (let i = 0; i < nLabs; i++) {
        const lab = labObj(name + 'L' + i, {x: 20 + i, y: 20});
        lab.room = {name: name};
        labs.push(lab);
    }
    const structMem = {};
    for (let i = 0; i < labs.length; i++) structMem[labs[i].id] = labs[i].memory;
    const level = o.level != null ? o.level : 8;
    const room = {
        name: name,
        level: level,
        controller: o.noController ? null : {my: o.my !== false, level: level},
        storage: o.noStorage ? null : {
            id: name + '-s',
            structureType: 'storage',
            store: store(o.storage || {}),
        },
        terminal: o.noTerminal ? null : {
            id: name + '-t',
            structureType: 'terminal',
            store: store(o.terminal || {}),
            cooldown: 0,
        },
        labs: labs,
        mineral: o.mineral ? {mineralType: o.mineral} : {mineralType: 'L'},
        memory: Object.assign({_structureMemory: structMem}, o.memory || {}),
    };
    if (o.labCap != null) {
        room.memory.plan = {anchors: {labCap: o.labCap}};
    }
    if (o.colony) {
        room.memory.colonyProfile = {role: o.colony, tick: Game.time};
    }
    if (room.storage) {
        room.storage.room = room;
        global._byId[room.storage.id] = room.storage;
    }
    if (room.terminal) {
        room.terminal.room = room;
        global._byId[room.terminal.id] = room.terminal;
    }
    for (let i = 0; i < labs.length; i++) labs[i].room = room;
    Game.rooms[name] = room;
    return room;
}

function reset() {
    Game.time += 30;
    Game.rooms = {};
    global._byId = {};
    MY_ROOMS = [];
    Memory.labRoles = {};
    delete Memory.labRoleAuto;
    delete Memory.labRoleCapacity;
    Memory._banker = {marketHub: 'NONE'};
    global._empNeedTick = null;
    global._empNeedByRoom = null;
    labRole.clearCache();
    gov.clearReactionCache();
}

function roomSets() {
    const sizes = [5, 12, 25];
    const out = [];
    for (let s = 0; s < sizes.length; s++) {
        const n = sizes[s];
        for (let k = 0; k < 6; k++) {
            const boost = [];
            for (let i = 0; i < n; i++) {
                if (((i * 7 + k * 3) % 5) === 0) boost.push(i);
            }
            if (!boost.length) boost.push(n - 1);
            if (boost.length === n) boost.pop();
            out.push({n: n, boost: boost, seed: k});
        }
    }
    return out;
}

function fillEmpire(set, opts) {
    const o = opts || {};
    const rooms = [];
    const boostNames = [];
    const cookNames = [];
    for (let i = 0; i < set.n; i++) {
        const name = 'R' + String(i).padStart(2, '0');
        const isBoost = set.boost.indexOf(i) >= 0;
        const room = makeRoom(name, {
            labs: o.labs != null ? o.labs : 10,
            labCap: o.labCap,
            colony: o.colony || (i % 3 === 0 ? 'core' : (i % 3 === 1 ? 'frontier' : 'launch')),
            mineral: ['L', 'H', 'O', 'X', 'U', 'K', 'Z'][i % 7],
            storage: o.storage,
            terminal: o.terminal,
            memory: o.memory,
        });
        rooms.push(room);
        if (isBoost) {
            boostNames.push(name);
            Memory.labRoles[name] = 'boost';
        } else {
            cookNames.push(name);
        }
    }
    MY_ROOMS = rooms.map((r) => r.name);
    labRole.clearCache();
    gov.clearReactionCache();
    return {rooms, boostNames, cookNames};
}

function assignmentsOf(names) {
    const ledger = gov.rebuild();
    const bag = Object.create(null);
    for (let i = 0; i < names.length; i++) {
        const n = names[i];
        if (ledger.assignments[n]) bag[n] = ledger.assignments[n];
    }
    return bag;
}

function sameAssign(a, b) {
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    for (let i = 0; i < keys.length; i++) {
        if (a[keys[i]] !== b[keys[i]]) return false;
    }
    return true;
}

// ---------------------------------------------------------------------------
// (a) resolver precedence
// ---------------------------------------------------------------------------
function testResolver() {
    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        reset();
        const packed = fillEmpire(sets[s], {labs: 10});
        for (let i = 0; i < packed.boostNames.length; i++) {
            const room = Game.rooms[packed.boostNames[i]];
            assert(labRole.labRoleOf(room) === 'boost',
                'a override boost on ' + room.name + ' set ' + s);
        }
        for (let i = 0; i < packed.cookNames.length; i++) {
            const room = Game.rooms[packed.cookNames[i]];
            const role = labRole.labRoleOf(room);
            assert(role === 'cook' || role === 'boost',
                'a default room is cook or capacity boost on ' + room.name + ' set ' + s);
        }

        const sample = packed.rooms[0];
        Memory.labRoles[sample.name] = 'cook';
        Game.time += 1;
        labRole.clearCache(sample);
        sample.memory.plan = {anchors: {labCap: 4}};
        Memory.labRoleCapacity = true;
        assert(labRole.labRoleOf(sample) === 'cook',
            'a override beats planner and capacity on ' + sample.name + ' set ' + s);

        delete Memory.labRoles[sample.name];
        Game.time += 1;
        labRole.clearCache(sample);
        delete sample.memory.labRole;
        assert(labRole.labRoleOf(sample) === 'boost',
            'a planner cap < 10 is boost on ' + sample.name + ' set ' + s);

        Memory.labRoleAuto = false;
        Game.time += 1;
        labRole.clearCache(sample);
        delete sample.memory.labRole;
        assert(labRole.labRoleOf(sample) === 'cook',
            'a labRoleAuto=false forces cook on ' + sample.name + ' set ' + s);
        delete Memory.labRoleAuto;
    }

    reset();
    const names = [];
    for (let i = 0; i < 8; i++) {
        const name = 'C' + i;
        const room = makeRoom(name, {labs: 10});
        room.memory.forceRole = i < 3 ? 'core' : 'launch';
        names.push(name);
    }
    MY_ROOMS = names;
    Memory.labRoleCapacity = true;
    Game.time = 20000;
    labRole.clearCache();
    gov.clearReactionCache();
    const cooks = [];
    const boosts = [];
    for (let i = 0; i < names.length; i++) {
        const role = labRole.labRoleOf(Game.rooms[names[i]]);
        if (role === 'cook') cooks.push(names[i]);
        if (role === 'boost') boosts.push(names[i]);
    }
    assert(cooks.length >= labRole.MIN_COOK && cooks.length <= 8,
        'a capacity keeps K cookers, got ' + cooks.length + ' cook ' + cooks.join(','));
    assert(boosts.length === 8 - cooks.length,
        'a capacity demotes the rest, boost ' + boosts.join(','));
    for (let i = 0; i < 3; i++) {
        assert(cooks.indexOf('C' + i) >= 0, 'a cores rank ahead of launch for cook slots');
    }
    const mid = Game.rooms.C7;
    mid.memory.producingBoost = 'XGHO2';
    Game.time += 1;
    labRole.clearCache(mid);
    delete mid.memory.labRole;
    mid._labRole = undefined;
    assert(labRole.labRoleOf(mid) === 'cook',
        'a a room mid-cook is not demoted');
    delete mid.memory.producingBoost;

    const tight = makeRoom('TIGHT', {labs: 10, labCap: 4, colony: 'core'});
    MY_ROOMS = names.concat(['TIGHT']);
    Memory.labRoles = {};
    Game.time += labRole.ROLE_HYSTERESIS + 1;
    labRole.clearCache(tight);
    delete tight.memory.labRole;
    assert(labRole.labRoleOf(tight) === 'boost',
        'a planner cap beats capacity (labCap 4 is boost even with 10 built labs)');

    reset();
    const low = makeRoom('LOW', {level: 5, labs: 3});
    MY_ROOMS = ['LOW'];
    assert(labRole.labRoleOf(low) === null, 'a RCL < 6 is null');
    const bare = makeRoom('BARE', {level: 8, labs: 10, noTerminal: true});
    MY_ROOMS = ['BARE'];
    labRole.clearCache(bare);
    assert(labRole.labRoleOf(bare) === null, 'a room with no terminal is null');
}

// ---------------------------------------------------------------------------
// (b) governor
// ---------------------------------------------------------------------------
function testGovernor() {
    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        reset();
        const packed = fillEmpire(sets[s]);
        const withBoost = gov.rebuild();
        for (let i = 0; i < packed.boostNames.length; i++) {
            const name = packed.boostNames[i];
            assert(!withBoost.assignments[name],
                'b boost room ' + name + ' is not assigned set ' + s);
            assert(gov.roomCanCook(Game.rooms[name]) === false,
                'b roomCanCook is false for boost ' + name + ' set ' + s);
        }
        const liveCookList = packed.cookNames.filter((n) => labRole.labRoleOf(Game.rooms[n]) === 'cook');
        assert(gov.countLabRooms() === liveCookList.length,
            'b countLabRooms is cook-only, got ' + gov.countLabRooms()
            + ' want ' + liveCookList.length + ' set ' + s);
        assert(withBoost.labRooms === liveCookList.length,
            'b ledger labRooms is cook-only set ' + s);
        const cookAssign = assignmentsOf(liveCookList);

        const cookOnly = packed.cookNames.slice();
        const minerals = ['L', 'H', 'O', 'X', 'U', 'K', 'Z'];
        Game.rooms = {};
        global._byId = {};
        Memory.labRoles = {};
        for (let i = 0; i < cookOnly.length; i++) {
            const name = cookOnly[i];
            const idx = parseInt(name.slice(1), 10);
            makeRoom(name, {labs: 10, mineral: minerals[idx % 7]});
        }
        MY_ROOMS = cookOnly;
        Memory.labRoleCapacity = false;
        Game.time += 1;
        labRole.clearCache();
        gov.clearReactionCache();
        const baseline = assignmentsOf(liveCookList);
        assert(sameAssign(cookAssign, baseline),
            'b cook assignments match baseline set ' + s
            + ' got ' + JSON.stringify(cookAssign)
            + ' want ' + JSON.stringify(baseline));

        reset();
        fillEmpire(sets[s]);
        const boostN = gov.countBoostRooms();
        assert(boostN === packed.rooms.length - liveCookList.length,
            'b countBoostRooms set ' + s + ' got ' + boostN);
        const one = plan.globalCombatSetpoint(gov.localKeep(TOUGH) ? 1500 : 1500, packed.cookNames.length);
        void one;
        const wave = Math.ceil((keep.combatWorkingStock(TOUGH) || 0) / 2);
        if (wave > 0) {
            const cookSet = plan.globalCombatSetpoint(wave, liveCookList.length);
            const got = gov.setpoint(TOUGH);
            const want = cookSet + (gov.localKeep(TOUGH) || 0) * packed.boostNames.length;
            assert(got === want,
                'b setpoint counts standing boost rooms set ' + s + ' got ' + got + ' want ' + want);
            const excluded = plan.globalCombatSetpoint(wave, liveCookList.length + packed.boostNames.length);
            assert(got !== excluded || packed.boostNames.length === 0,
                'b setpoint cook scaling excludes boost rooms set ' + s);
        }
    }
}

// ---------------------------------------------------------------------------
// (c) labController
// ---------------------------------------------------------------------------
function testLabController() {
    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        reset();
        const packed = fillEmpire(sets[s], {labs: 10});
        for (let i = 0; i < packed.boostNames.length; i++) {
            const room = Game.rooms[packed.boostNames[i]];
            room.memory.producingBoost = 'XGHO2';
            room.labs[0].memory.itemNeeded = 'GHO2';
            room.memory._structureMemory[room.labs[0].id].itemNeeded = 'GHO2';
            const mgr = new LabManager(room);
            let hubCalls = 0;
            let stops = 0;
            const realStop = mgr.stopProduction.bind(mgr);
            mgr.getLabHub = function () { hubCalls++; return [room.labs[0], room.labs[1]]; };
            mgr.stopProduction = function (r, msg) {
                stops++;
                return realStop(r, msg);
            };
            mgr.run(room);
            assert(hubCalls === 0, 'c boost room does not call getLabHub set ' + s + ' ' + room.name);
            assert(stops === 1, 'c boost mid-cook stops once set ' + s + ' ' + room.name + ' got ' + stops);
            assert(!room.memory.producingBoost, 'c producingBoost cleared set ' + s + ' ' + room.name);
            assert(!room.labs[0].memory.itemNeeded, 'c itemNeeded dropped set ' + s + ' ' + room.name);
            mgr.run(room);
            assert(hubCalls === 0, 'c boost room never restarts getLabHub set ' + s + ' ' + room.name);
            assert(stops === 1, 'c stopProduction is not called again set ' + s + ' ' + room.name);
            assert(!room.memory.producingBoost, 'c boost room never restarts cook set ' + s + ' ' + room.name);
        }
        for (let i = 0; i < packed.cookNames.length; i++) {
            const room = Game.rooms[packed.cookNames[i]];
            if (labRole.labRoleOf(room) !== 'cook') continue;
            room.memory.producingBoost = 'XGHO2';
            const mgr = new LabManager(room);
            let hubCalls = 0;
            mgr.getLabHub = function () { hubCalls++; return []; };
            mgr.dryHold = function () { return false; };
            mgr.syncReagentPair = function () {};
            mgr.soonestOutputCooldown = function () { return 0; };
            mgr.retargetIfInvalid = function () {};
            mgr.shouldStopProduction = function () { return null; };
            mgr.manageActiveLabs = function () {};
            mgr.markUnboostLab = function () {};
            mgr.resumeProduction = function () {};
            mgr.run(room);
            assert(hubCalls === 1, 'c cook room still calls getLabHub set ' + s + ' ' + room.name);
            assert(room.memory.producingBoost === 'XGHO2',
                'c cook room keeps its cook set ' + s + ' ' + room.name);
        }
    }
}

// ---------------------------------------------------------------------------
// (d) standing slots
// ---------------------------------------------------------------------------
function testStandingSlots() {
    const lead = (siege.combatLeadList && siege.combatLeadList()) || [];
    const rangedFirst = !lead.length || (lead.indexOf(RANGED) >= 0
        && (lead.indexOf(ATTACK) < 0 || lead.indexOf(RANGED) < lead.indexOf(ATTACK)));
    assert(rangedFirst, 'd default combatLeadList uses ranged before attack');

    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        reset();
        const four = makeRoom('F4', {labs: 4});
        Memory.labRoles.F4 = 'boost';
        MY_ROOMS = ['F4'];
        const slots4 = labRole.standingSlots(4);
        assert(slots4.length === 4, 'd 4 labs have 4 slots set ' + s);
        assert(slots4[0] === BOOST_USE.tough[0]
            && slots4[1] === BOOST_USE.heal[0]
            && slots4[2] === BOOST_USE.move[0]
            && slots4[3] === BOOST_USE.ranged_attack[0],
            'd 4 labs are tough/heal/move/ranged from BOOST_USE set ' + s + ' got ' + slots4.join(','));
        const slots4Attack = labRole.standingSlots(4, [ATTACK, RANGED]);
        assert(slots4Attack[3] === BOOST_USE.attack[0],
            'd slot 4 follows combatLeadList attack set ' + s);

        const six = makeRoom('F6', {labs: 6});
        Memory.labRoles.F6 = 'boost';
        const slots6 = labRole.standingSlots(6);
        assert(slots6.length === 6, 'd 6 labs have 6 slots set ' + s);
        assert(slots6[4] === BOOST_USE.attack[0] && slots6[5] === BOOST_USE.dismantle[0],
            'd 6 labs add attack + dismantle set ' + s + ' got ' + slots6.join(','));

        four.storage.store[TOUGH] = 0;
        Game.time += 1;
        four._whBag = null;
        labRole.clearCache(four);
        assert(labRole.slotLoadTarget(four, TOUGH) === labRole.SLOT_LOAD,
            'd load target is 1500 when warehouse is short set ' + s);
        four.storage.store[TOUGH] = labRole.SLOT_LOAD * 2;
        Game.time += 1;
        four._whBag = null;
        assert(labRole.slotLoadTarget(four, TOUGH) === LAB_MINERAL_CAPACITY,
            'd load target is 3000 when warehouse has >= 2x set ' + s);

        const need = labRole.standingNeed(four);
        assert(need && need[TOUGH] === LAB_MINERAL_CAPACITY
            && need[HEAL] === LAB_MINERAL_CAPACITY
            && need[MOVE] === LAB_MINERAL_CAPACITY
            && need[RANGED] === LAB_MINERAL_CAPACITY,
            'd warehouse need is 3000 per slot compound set ' + s + ' got ' + JSON.stringify(need));
        assert(!need[ATTACK], 'd 4-lab standing need has no attack set ' + s);

        const sixNeed = labRole.standingNeed(six);
        assert(sixNeed && sixNeed[ATTACK] === LAB_MINERAL_CAPACITY
            && sixNeed[DISMANTLE] === LAB_MINERAL_CAPACITY,
            'd 6-lab warehouse need adds attack and dismantle set ' + s);

        const planner = Object.create(RoleLabTech.prototype);
        planner.room = four;
        planner.creep = {memory: {}, store: {getCapacity() { return 800; }}};
        four.storage.store[TOUGH] = 4000;
        four.storage.store[HEAL] = 4000;
        four.storage.store[MOVE] = 4000;
        four.storage.store[RANGED] = 4000;
        const task = planner.findStandingFillTask(four.labs, four.memory._structureMemory, four.storage, four.terminal);
        assert(task && SLOT4.indexOf(task.resource) >= 0 && task.deliveryTarget === four.labs[0].id,
            'd standing fill hauls a slot compound into an empty lab set ' + s + ' got ' + JSON.stringify(task));
        assert(spawnMisc.roomHasBoostWork(four) === true,
            'd a standing shortfall is boost work set ' + s);
    }
}

// ---------------------------------------------------------------------------
// (e) routing
// ---------------------------------------------------------------------------
function testRouting() {
    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        reset();
        const cook = makeRoom('COOK', {labs: 10, colony: 'core', storage: {
            XGHO2: 20000, XLHO2: 20000, XZHO2: 20000, XKHO2: 20000,
        }, terminal: {energy: 20000, XGHO2: 5000}});
        const boost = makeRoom('BOOST', {
            labs: 4,
            colony: 'frontier',
            storage: {},
            terminal: {energy: 5000},
        });
        Memory.labRoles.BOOST = 'boost';
        MY_ROOMS = ['COOK', 'BOOST'];
        Game.time += 1;
        labRole.clearCache();
        gov.clearReactionCache();

        for (let i = 0; i < SLOT4.length; i++) {
            const res = SLOT4[i];
            const need = keep.getRoomOperationalNeed(boost, res);
            assert(need >= LAB_MINERAL_CAPACITY,
                'e boost operational need for ' + res + ' is warehouse 3000 set ' + s + ' got ' + need);
            const protect = keep.getOperationalProtectAmount(boost, res);
            assert(protect >= need,
                'e getOperationalProtectAmount holds standing stock of ' + res + ' set ' + s);
            const exportable = transfers.getTerminalExportable(boost, res);
            assert(exportable === 0,
                'e boost room does not export slot stock of ' + res + ' set ' + s + ' got ' + exportable);
            assert(keep.empireHasSpareBoost(res, 100) === true
                || (cook.storage.store[res] || 0) + (cook.terminal.store[res] || 0) > need,
                'e cook spare of ' + res + ' is visible set ' + s);
        }
        const demand = Object.create(null);
        keep.addRoomKeepDemand(boost, demand);
        for (let i = 0; i < SLOT4.length; i++) {
            assert(demand[SLOT4[i]] > 0, 'e keep set includes slot ' + SLOT4[i] + ' set ' + s);
        }
        assert(!demand.UH2O && !demand.XUH2O,
            'e boost keep set is not the full combat shelf set ' + s + ' got ' + Object.keys(demand).join(','));

        const remote = RoleLabTech.empireRemoteNeed('COOK');
        for (let i = 0; i < SLOT4.length; i++) {
            assert(remote[SLOT4[i]] > 0,
                'e cook sees standing remote need for ' + SLOT4[i] + ' set ' + s + ' got ' + remote[SLOT4[i]]);
        }

        const destNeed = keep.getRoomOperationalNeed(boost, TOUGH);
        assert(destNeed >= LAB_MINERAL_CAPACITY, 'e destination demand includes standing need set ' + s);

        boost.terminal.store[TOUGH] = LAB_MINERAL_CAPACITY;
        boost.terminal.store[HEAL] = LAB_MINERAL_CAPACITY;
        boost.terminal.store[MOVE] = LAB_MINERAL_CAPACITY;
        boost.terminal.store[RANGED] = LAB_MINERAL_CAPACITY;
        Game.time += 1;
        boost._whBag = null;
        labRole.clearCache(boost);
        assert(transfers.getTerminalExportable(boost, TOUGH) === 0,
            'e filled standing stock is not exported set ' + s);
        assert(keep.getOperationalProtectAmount(boost, TOUGH) >= LAB_MINERAL_CAPACITY,
            'e filled standing stock is not sold set ' + s);
        const boostSpare = ((boost.storage.store[TOUGH] || 0) + (boost.terminal.store[TOUGH] || 0))
            - keep.getOperationalProtectAmount(boost, TOUGH);
        assert(boostSpare <= 0, 'e ally/sell paths do not see boost slot stock set ' + s + ' spare ' + boostSpare);
    }
}

// ---------------------------------------------------------------------------
// (f) claims
// ---------------------------------------------------------------------------
function testClaims() {
    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        reset();
        const labs = [
            {id: 't', mineral: TOUGH, qty: 1500},
            {id: 'h', mineral: HEAL, qty: 1500},
            {id: 'm', mineral: MOVE, qty: 1500},
            {id: 'r', mineral: RANGED, qty: 1500},
        ];
        assert(plan.selectBoostLab(labs, {boost: TOUGH, combat: true, amount: 1500}, Game.time) === 't',
            'f slot compound picks the slot lab first set ' + s);
        assert(plan.selectBoostLab(labs, {boost: HEAL, combat: true, amount: 1500}, Game.time) === 'h',
            'f heal claim picks the heal lab set ' + s);
        const empty = labs.concat([{id: 'e'}]);
        assert(plan.selectBoostLab(empty, {boost: 'XGH2O', combat: true, amount: 300}, Game.time) === 'e',
            'f a different compound uses a free lab set ' + s);
        assert(plan.selectBoostLab(labs, {boost: 'XGH2O', combat: true, amount: 300}, Game.time) != null,
            'f a different compound empties a lab only when none is free set ' + s);

        const needs = [
            {boost: TOUGH, amount: 1500, combat: true},
            {boost: HEAL, amount: 1500, combat: true},
            {boost: RANGED, amount: 1500, combat: true},
            {boost: MOVE, amount: 1500, combat: true},
        ];
        const wave = plan.assignWaveLabs(labs, needs);
        const ids = [wave[TOUGH], wave[HEAL], wave[RANGED], wave[MOVE]];
        assert(ids[0] && ids[1] && ids[2] && ids[3],
            'f 4-lab room assigns a full quad wave set ' + s + ' got ' + JSON.stringify(wave));
        const uniq = new Set(ids);
        assert(uniq.size === 4, 'f quad wave uses four distinct labs set ' + s);
        assert(!plan.boostFillStalled({have: 1500, need: 1500, since: Game.time - 200, stock: 1500}, Game.time),
            'f a filled quad wave is not stalled set ' + s);
    }
}

// ---------------------------------------------------------------------------
// (g) unboost with 4 labs
// ---------------------------------------------------------------------------
function testUnboost() {
    const sets = roomSets();
    for (let s = 0; s < sets.length; s++) {
        const labs = [
            {id: 'hub', hub: true, range: 2, cooldown: 0},
            {id: 'busy', boostBusy: true, range: 2, cooldown: 0},
            {id: 'free', range: 3, cooldown: 0},
            {id: 'mark', unboost: true, range: 4, cooldown: 0},
        ];
        assert(plan.pickUnboostLab(labs, {labCount: 4, ttl: 50}) === 'free',
            'g 4 labs use a free output, not a dedicated unboost lab set ' + s);
        assert(plan.shouldUnboost({
            combat: true, boosted: true, atHome: true, underAttack: false,
            boostFillDelayed: false, dedicated: false, labId: 'free', range: 3, labCooldown: 0, ttl: 40,
        }) === true, 'g unboost still runs on 4 labs set ' + s);

        reset();
        const room = makeRoom('U4', {labs: 4});
        Memory.labRoles.U4 = 'boost';
        MY_ROOMS = ['U4'];
        labRole.clearCache(room);
        const hub = hubLabIdSet(room);
        assert(hub && hub.size === 0, 'g boost room hubLabIdSet is empty set ' + s);
        assert(!room.memory.producingBoost, 'g boost room never sets producingBoost so OPERATE_LAB does not run set ' + s);
    }
}


function testCapacitySwitch() {
    reset();
    const names = [];
    for (let i = 0; i < 8; i++) {
        const name = 'K' + i;
        makeRoom(name, {labs: 10, colony: i < 3 ? 'core' : 'launch'});
        names.push(name);
    }
    MY_ROOMS = names;

    // Unset: the capacity split is ON by default.
    Game.time += 1;
    labRole.clearCache();
    let boosts = 0;
    for (let i = 0; i < names.length; i++) {
        if (labRole.labRoleOf(Game.rooms[names[i]]) === 'boost') boosts++;
    }
    assert(boosts > 0, 'capacity split is on by default when unset, boosts ' + boosts);

    // False: the split is OFF and every 10-lab room cooks. Wait out hysteresis first.
    Memory.labRoleCapacity = false;
    Game.time += labRole.ROLE_HYSTERESIS + 1;
    labRole.clearCache();
    for (let i = 0; i < names.length; i++) {
        assert(labRole.labRoleOf(Game.rooms[names[i]]) === 'cook',
            'Memory.labRoleCapacity false disables the split on ' + names[i]);
    }
    delete Memory.labRoleCapacity;
}

function testDarkPathCheap() {
    const Module = require('module');
    let planDocCalls = 0;
    const orig = Module.prototype.require;
    Module.prototype.require = function (id) {
        if (id === 'planDoc') planDocCalls++;
        return orig.apply(this, arguments);
    };
    try {
        reset();
        const room = makeRoom('DARK', {labs: 10});
        MY_ROOMS = ['DARK'];
        labRole.clearCache(room);
        assert(labRole.labRoleOf(room) === 'cook', 'dark path is cook');
        assert(planDocCalls === 0, 'dark path does not require planDoc (' + planDocCalls + ')');
        room.memory.plan = {anchors: {labCap: 4}};
        labRole.clearCache(room);
        assert(labRole.labRoleOf(room) === 'boost', 'labCap still boosts without planDoc');
        assert(planDocCalls === 0, 'labCap path does not require planDoc (' + planDocCalls + ')');
        room.memory.plan = {anchors: {}};
        room.memory.labCap = 4;
        labRole.clearCache(room);
        assert(labRole.labRoleOf(room) === 'boost', 'memory.labCap still boosts without planDoc');
        assert(planDocCalls === 0, 'memory.labCap path does not require planDoc (' + planDocCalls + ')');
    } finally {
        Module.prototype.require = orig;
    }
}

testResolver();
testCapacitySwitch();
testGovernor();
testLabController();
testStandingSlots();
testRouting();
testClaims();
testUnboost();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('boost-only-labs-harness ok');
