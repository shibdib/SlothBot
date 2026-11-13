/*
 * Labs overhaul phase 2: empire reaction assignment, global combat cap,
 * precursor batches.
 * No Screeps VM. Run: node test/labs-phase2-harness.js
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

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function tally(assignment) {
    const counts = Object.create(null);
    const names = Object.keys(assignment);
    for (let i = 0; i < names.length; i++) {
        const boost = assignment[names[i]];
        counts[boost] = (counts[boost] || 0) + 1;
    }
    return {counts, rooms: names.length};
}

function testSetpoint() {
    assert(plan.localCombatKeep(0) === 0, 'a non-combat wave does not invent a pile');
    assert(plan.localCombatKeep(2000) === 3000, 'a short wave rises to the 3k floor, got ' + plan.localCombatKeep(2000));
    assert(plan.localCombatKeep(4000) === 4000, 'two heal waves stay 4000');
    assert(plan.localCombatKeep(50000) === 10000, 'the local pile caps at 10k, got ' + plan.localCombatKeep(50000));
    const one = plan.globalCombatSetpoint(2000, 1);
    const many = plan.globalCombatSetpoint(2000, 25);
    assert(one === 8000, 'one lab room aims at 8000, got ' + one);
    assert(many === 24000, '25 lab rooms aim at 24000, got ' + many);
    assert(many < 25 * 3000, 'the empire cap is not one stockpile per lab room');
    assert(many > one, 'more lab rooms raise the empire cap');
}

function testAssignPure() {
    const rooms = [];
    for (let i = 0; i < 25; i++) {
        const name = 'R' + (i < 10 ? '0' : '') + i;
        rooms.push({name: name, stock: {}, mineral: null, current: null});
    }
    const jobs = [
        {boost: 'XLHO2', deficit: 8000, staging: true, tier: 3, reagents: ['LHO2', 'X'], mineral: 'L', rank: 1, need: 500},
        {boost: 'LHO2', deficit: 6000, staging: true, tier: 2, reagents: ['LO', 'OH'], mineral: 'L', rank: 101, need: 500},
        {boost: 'LO', deficit: 6000, staging: true, tier: 1, reagents: ['L', 'O'], mineral: 'L', rank: 102, need: 500},
        {boost: 'OH', deficit: 6000, staging: true, tier: 1, reagents: ['O', 'H'], mineral: null, rank: 103, need: 500},
    ];
    const spread = tally(plan.assignLabTargets(rooms, jobs));
    assert(spread.rooms === 25, 'every lab room gets one compound, got ' + spread.rooms);
    assert((spread.counts.XLHO2 || 0) <= 2, 'XLHO2 does not take every room, got ' + spread.counts.XLHO2);
    assert((spread.counts.XLHO2 || 0) >= 1, 'the short T3 still has a cook');
    assert((spread.counts.LHO2 || 0) > 0 && ((spread.counts.LO || 0) + (spread.counts.OH || 0)) > 0,
        'idle rooms cook precursors, got ' + JSON.stringify(spread.counts));

    const holders = plan.assignLabTargets([
        {name: 'Heal', stock: {LHO2: 2000, X: 2000}, mineral: null, current: null},
        {name: 'Ranged', stock: {KHO2: 2000, X: 2000}, mineral: null, current: null},
        {name: 'Empty', stock: {}, mineral: null, current: null},
    ], [
        {boost: 'XLHO2', deficit: 8000, staging: true, tier: 3, reagents: ['LHO2', 'X'], mineral: 'L', rank: 1, need: 500},
        {boost: 'LHO2', deficit: 6000, staging: true, tier: 2, reagents: ['LO', 'OH'], mineral: 'L', rank: 101, need: 500},
        {boost: 'XKHO2', deficit: 8000, staging: true, tier: 3, reagents: ['KHO2', 'X'], mineral: 'K', rank: 2, need: 500},
        {boost: 'KHO2', deficit: 6000, staging: true, tier: 2, reagents: ['KO', 'OH'], mineral: 'K', rank: 110, need: 500},
    ]);
    assert(holders.Heal === 'XLHO2', 'the room holding LHO2 and X cooks XLHO2, got ' + holders.Heal);
    assert(holders.Ranged === 'XKHO2', 'the room holding KHO2 and X cooks XKHO2, got ' + holders.Ranged);
    assert(holders.Empty && holders.Empty !== 'XLHO2' && holders.Empty !== 'XKHO2',
        'the empty room does not pile onto a T3 that already has a cook, got ' + holders.Empty);

    const minerals = plan.assignLabTargets([
        {name: 'Lroom', stock: {}, mineral: 'L', current: null},
        {name: 'Kroom', stock: {}, mineral: 'K', current: null},
        {name: 'Empty', stock: {}, mineral: null, current: null},
    ], [
        {boost: 'XLHO2', deficit: 8000, staging: true, tier: 3, reagents: ['LHO2', 'X'], mineral: 'L', rank: 1, need: 500},
        {boost: 'LO', deficit: 6000, staging: true, tier: 1, reagents: ['L', 'O'], mineral: 'L', rank: 102, need: 500},
        {boost: 'XKHO2', deficit: 8000, staging: true, tier: 3, reagents: ['KHO2', 'X'], mineral: 'K', rank: 2, need: 500},
        {boost: 'KO', deficit: 6000, staging: true, tier: 1, reagents: ['K', 'O'], mineral: 'K', rank: 112, need: 500},
    ]);
    assert(minerals.Lroom === 'LO', 'the L deposit cooks LO, got ' + minerals.Lroom);
    assert(minerals.Kroom === 'KO', 'the K deposit cooks KO, got ' + minerals.Kroom);
    assert(minerals.Empty === 'XLHO2', 'the open heal T3 still gets a lead, got ' + minerals.Empty);
}

function testPrecursorBatchPure() {
    const components = {
        XLHO2: ['LHO2', 'X'],
        LHO2: ['LO', 'OH'],
        LO: ['L', 'O'],
        OH: ['O', 'H'],
        XGHO2: ['GHO2', 'X'],
        GHO2: ['GO', 'OH'],
    };
    const uses = (goal, needle) => plan.chainUses(components, goal, needle);
    const short = [{boost: 'XLHO2', empire: 0, cutoff: 8000}];
    assert(plan.keepMakingPrecursor(short, 'LHO2', 100, 6000, uses, 500) === true,
        'a far room holding some LHO2 does not stop the local batch');
    assert(plan.keepMakingPrecursor(short, 'OH', 0, 6000, uses, 4000) === true,
        'OH keeps cooking while XLHO2 is short');
    assert(plan.keepMakingPrecursor(short, 'LHO2', 6000, 6000, uses, 0) === false,
        'a finished local batch waits to ship');
    const staged = [{boost: 'XGHO2', empire: 50000, cutoff: 8000, stagingShort: true}];
    assert(plan.keepMakingPrecursor(staged, 'GHO2', 100, 6000, uses, 9000) === true,
        'a staging-room gap keeps the precursor even when the empire T3 looks full');
    const filled = [{boost: 'XLHO2', empire: 8000, cutoff: 8000}];
    assert(plan.keepMakingPrecursor(filled, 'LHO2', 0, 6000, uses, 0) === false,
        'a filled T3 does not demand more intermediate');
}

testSetpoint();
testAssignPure();
testPrecursorBatchPure();

// --- integration -----------------------------------------------------------

global.CREEP_LIFE_TIME = 1500;
const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let d = 0; d < SCREEPS_DIRS.length; d++) global[SCREEPS_DIRS[d]] = d + 1;
global.TOUGH = 'tough';
global.HEAL = 'heal';
global.RANGED_ATTACK = 'ranged_attack';
global.ATTACK = 'attack';
global.MOVE = 'move';
global.WORK = 'work';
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
global.RESOURCE_GHODIUM_HYDRIDE = 'GH';
global.RESOURCE_KEANIUM_OXIDE = 'KO';
global.RESOURCE_ZYNTHIUM_OXIDE = 'ZO';
global.RESOURCE_GHODIUM_OXIDE = 'GO';

global.LAB_WAR_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XZHO2', 'XZH2O'];
global.LAB_PEACE_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XZHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['G', 'ZK', 'UL', 'OH'];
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
    XLHO2: ['LHO2', 'X'],
    LHO2: ['LO', 'OH'],
    LO: ['L', 'O'],
    OH: ['O', 'H'],
    XKHO2: ['KHO2', 'X'],
    KHO2: ['KO', 'OH'],
    KO: ['K', 'O'],
    XGHO2: ['GHO2', 'X'],
    GHO2: ['GO', 'OH'],
    GO: ['G', 'O'],
    XZHO2: ['ZHO2', 'X'],
    ZHO2: ['ZO', 'OH'],
    ZO: ['Z', 'O'],
    XGH2O: ['GH2O', 'X'],
    GH2O: ['GH', 'OH'],
    GH: ['G', 'H'],
    G: ['ZK', 'UL'],
    ZK: ['Z', 'K'],
    UL: ['U', 'L'],
    XZH2O: ['ZH2O', 'X'],
    ZH2O: ['ZH', 'OH'],
    ZH: ['Z', 'H'],
};
global.ALL_BOOSTS = ['XLHO2', 'LHO2', 'LO', 'OH', 'XGH2O', 'GH2O', 'XGHO2', 'GHO2', 'XKHO2', 'KHO2', 'XZHO2', 'ZHO2', 'XZH2O', 'G'];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {energy: {amount: 1, components: {}}};
global.REACTION_AMOUNT = 10000;
global.LAB_REACTION_MINERAL = 5;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.ORDER_SELL = 'sell';
global.FIND_STRUCTURES = 1;
global.DEFENSIVE_BUBBLE = 10;
global.BOOST_AMOUNT = function (room) {
    const level = (room && room.level) || 8;
    const base = level >= 8 ? 50000 : 25000;
    return base * 2;
};

const logs = [];
global.log = {
    a(msg) { logs.push(String(msg)); },
    e() {},
    w() {},
    d() {},
};
global.roomLink = function (name) { return name; };
global.getResourceTotal = function () { return 0; };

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
    spawns: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 0; }},
    map: {
        describeExits() { return null; },
        getRoomLinearDistance() { return 1; },
    },
    market: {credits: 10000000, calcTransactionCost(amount) { return Math.ceil(amount / 20); }},
    getObjectById() { return null; },
};
global.Memory = {targetRooms: {}, _banker: {}};
global.MY_ROOMS = [];
global.INTEL = {};
global.HOSTILES = [];

const keep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));
const transfers = require(path.join(ROOT, 'default/modules/terminal/termTransfers.js'));
const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));
const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));
const TerminalControl = require(path.join(ROOT, 'default/modules/terminal/termClass.js'));
const termState = require(path.join(ROOT, 'default/modules/terminal/termState.js'));
require(path.join(ROOT, 'default/modules/terminal/termInventory.js'));

function store(contents, free) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function () { return free == null ? 200000 : free; };
    data.getUsedCapacity = function () {
        let n = 0;
        for (const key in contents) n += contents[key] || 0;
        return n;
    };
    return data;
}

function makeRoom(name, role, opts) {
    const o = opts || {};
    const room = {
        name: name,
        level: o.level == null ? 8 : o.level,
        controller: {my: true, level: o.level == null ? 8 : o.level},
        memory: {forceRole: role},
        labs: o.labs || [],
        mineral: o.mineral ? {mineralType: o.mineral} : null,
        storage: {id: name + '-s', structureType: 'storage', store: store(o.storage || {}, o.storageFree)},
        terminal: {
            id: name + '-t',
            structureType: 'terminal',
            cooldown: 0,
            room: null,
            store: store(o.terminal || {}, o.terminalFree),
        },
    };
    room.storage.room = room;
    room.terminal.room = room;
    Game.rooms[name] = room;
    return room;
}

function reset() {
    Game.time += 60;
    Game.rooms = {};
    global.MY_ROOMS = [];
    Memory.targetRooms = {};
    Memory._banker = {};
    delete Memory._boostHold;
    global.HOSTILES = [];
    logs.length = 0;
    gov.clearReactionCache();
}

function pairLabs(room) {
    room.labs = [
        {id: room.name + '-a', memory: {}, store: store({})},
        {id: room.name + '-b', memory: {}, store: store({})},
    ];
}

function testEmpireAssignment() {
    reset();
    Memory.targetRooms = {E0S0: {type: 'roomDenial', assignedRoom: 'STAGING'}};
    makeRoom('STAGING', 'frontier', {terminal: {energy: 20000}, storage: {}});
    const names = [];
    for (let i = 0; i < 23; i++) {
        const name = 'E' + (10 + i) + 'S10';
        const room = makeRoom(name, 'frontier', {terminal: {energy: 20000}, storage: {}});
        pairLabs(room);
        names.push(name);
    }
    const heal = makeRoom('E8S10', 'frontier', {
        terminal: {energy: 20000},
        storage: {LHO2: 3000, X: 3000},
    });
    pairLabs(heal);
    const mineral = makeRoom('E9S10', 'frontier', {
        terminal: {energy: 20000},
        storage: {},
        mineral: 'L',
    });
    pairLabs(mineral);
    mineral.memory._labAssign = 'XLHO2';
    mineral.memory.producingBoost = 'XLHO2';
    names.push('E8S10', 'E9S10', 'STAGING');
    global.MY_ROOMS = names;

    const assigned = {};
    const cookNames = names.filter((name) => name !== 'STAGING');
    for (let i = 0; i < cookNames.length; i++) {
        assigned[cookNames[i]] = gov.assignedBoost(cookNames[i]);
    }
    const spread = tally(assigned);
    assert(spread.rooms === 25, '25 lab rooms are assigned, got ' + spread.rooms);
    assert((spread.counts.XLHO2 || 0) <= 2 && (spread.counts.XLHO2 || 0) >= 1,
        'XLHO2 is cooked by a few rooms, got ' + JSON.stringify(spread.counts));
    const distinct = Object.keys(spread.counts).length;
    assert(distinct >= 3, 'work is spread across the chain, got ' + JSON.stringify(spread.counts));
    assert(assigned.E8S10 === 'XLHO2', 'the room holding both heal reagents cooks XLHO2, got ' + assigned.E8S10);
    assert(assigned.E9S10 === 'LO', 'the L deposit cooks LO, got ' + assigned.E9S10);

    const mgr = new LabManager(mineral);
    const picked = mgr.tryPriority(mineral);
    assert(picked === 'LO', 'the lab manager follows the assignment, got ' + picked);
    const flipped = logs.filter((line) => line.indexOf('lab assignment') !== -1 && line.indexOf('→') !== -1);
    assert(flipped.length === 1 && flipped[0].indexOf('XLHO2') !== -1 && flipped[0].indexOf('LO') !== -1,
        'an assignment flip is logged, got ' + JSON.stringify(logs));
}

function testGlobalCap() {
    reset();
    Memory._banker.marketHub = 'HUB';
    const hub = makeRoom('HUB', 'core', {
        terminal: {XLHO2: 40000, energy: 40000},
        storage: {},
    });
    pairLabs(hub);
    const launch = makeRoom('LAUNCH', 'launch', {
        terminal: {XLHO2: 15000, energy: 40000},
        storage: {},
    });
    makeRoom('STAGING', 'frontier', {terminal: {energy: 20000}, storage: {}});
    Memory.targetRooms = {E0S0: {type: 'roomDenial', assignedRoom: 'STAGING'}};
    global.MY_ROOMS = ['HUB', 'LAUNCH', 'STAGING'];
    Game.time += 60;
    gov.clearReactionCache();

    const set = gov.setpoint('XLHO2');
    assert(set === plan.globalCombatSetpoint(2000, gov.countLabRooms()),
        'the live setpoint matches the empire formula, got ' + set);
    assert(set >= 8000 && set < 50000, 'the setpoint replaces the 100k-per-room pile, got ' + set);
    const launchKeep = keep.getRoomKeepAmount(launch, 'XLHO2');
    assert(launchKeep >= 3000 && launchKeep <= 10000, 'launch keep is 3k–10k, got ' + launchKeep);
    const hubKeep = keep.getRoomKeepAmount(hub, 'XLHO2');
    assert(hubKeep === set, 'the hub warehouses the empire setpoint, got ' + hubKeep + ' vs ' + set);

    const floor = transfers.getExportFloor(launch, 'XLHO2');
    assert(floor === launchKeep, 'the export floor is the working stock, got ' + floor);
    const send = transfers.getTerminalExportable(launch, 'XLHO2');
    assert(send === 5000, 'surplus above the working stock exports, got ' + send);

    launch.labs = [{id: 'lab-busy', memory: {neededBoost: 'XLHO2', amount: 9000}, store: store({})}];
    delete launch._keepAmt;
    Game.time += 1;
    const busyFloor = transfers.getExportFloor(launch, 'XLHO2');
    assert(busyFloor === 9000, 'a live reservation stays above the working stock, got ' + busyFloor);
    launch.terminal.store = store({XLHO2: 10000, energy: 40000});
    const busySend = transfers.getTerminalExportable(launch, 'XLHO2');
    assert(busySend === 1000, 'only the amount above the reservation exports, got ' + busySend);

    launch.labs = [];
    launch.terminal.store = store({XLHO2: 10000, energy: 40000});
    delete launch._keepAmt;
    Memory._boostHold = {room: 'STAGING', dest: 'E0S0', tick: Game.time, need: {XLHO2: 2000}};
    Game.time += 1;
    const fast = transfers.getExportFloor(launch, 'XLHO2');
    assert(fast === 0, 'a fresh hold still sends below the working stock, got ' + fast);
    delete Memory._boostHold;

    termState.ledger = {
        tick: Game.time,
        supply: {XLHO2: 40000, X: 20000, LHO2: 20000},
        effectiveSupply: {XLHO2: 40000, X: 20000, LHO2: 20000},
        demand: {},
        equivalence: {},
        urgent: {},
    };
    const seller = new TerminalControl(hub);
    hub.terminal.store = store({XLHO2: 40000, X: 20000, energy: 40000});
    delete hub._whBag;
    delete hub._whBagTick;
    const openSale = seller.computeSellableAmount(hub.terminal, 'XLHO2');
    assert(openSale > 0, 'surplus above the empire setpoint can sell, got ' + openSale);
    hub.memory.producingBoost = 'XLHO2';
    const piped = seller.computeSellableAmount(hub.terminal, 'XLHO2');
    assert(piped < openSale, 'the lab pipeline reserve holds stock back, got ' + piped + ' vs ' + openSale);
    delete hub.memory.producingBoost;

    global.getResourceTotal = function () { return 100; };
    const blocked = seller.computeSellableAmount(hub.terminal, 'X');
    assert(blocked === 0, 'the heal-feed gate still blocks catalyst sales, got ' + blocked);
    global.getResourceTotal = function () { return 0; };
}

function testEmpirePrecursors() {
    reset();
    Memory.targetRooms = {E0S0: {type: 'roomDenial', assignedRoom: 'STAGING'}};
    makeRoom('STAGING', 'frontier', {terminal: {energy: 20000}, storage: {}});
    const far = makeRoom('FAR', 'core', {
        terminal: {LHO2: 500, OH: 500, energy: 40000},
        storage: {},
    });
    const cook = makeRoom('COOK', 'frontier', {
        terminal: {energy: 40000},
        storage: {LHO2: 100, LO: 2000, OH: 2000},
    });
    pairLabs(cook);
    global.MY_ROOMS = ['STAGING', 'FAR', 'COOK'];
    Game.time += 60;
    gov.clearReactionCache();

    assert(gov.intermediateInDemand('LHO2') === true, 'LHO2 stays in demand while XLHO2 is short');
    assert(gov.intermediateInDemand('OH') === true, 'OH stays in demand while the heal chain is short');
    assert(gov.intermediateReserve('LHO2') >= 6000, 'the sell reserve covers a working batch, got '
        + gov.intermediateReserve('LHO2'));

    const mgr = new LabManager(cook);
    assert(mgr.precursorNeeded(cook, 'LHO2') === true,
        'the cook keeps a LHO2 batch even though FAR already holds some');
    const floor = transfers.getExportFloor(far, 'LHO2');
    assert(floor < 500, 'the far pile is not locked at a core stockpile, got ' + floor);
    const send = transfers.getTerminalExportable(far, 'LHO2');
    assert(send === 500, 'the far room ships the intermediate, got ' + send);

    termState.ledger = {
        tick: Game.time,
        supply: {LHO2: 600},
        effectiveSupply: {LHO2: 600},
        demand: {},
        equivalence: {},
        urgent: {},
    };
    const seller = new TerminalControl(far);
    const sold = seller.computeSellableAmount(far.terminal, 'LHO2');
    assert(sold === 0, 'an open T3 chain is not sold out of its intermediate, got ' + sold);
}

testEmpireAssignment();
testGlobalCap();
testEmpirePrecursors();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('labs phase 2 ok');
