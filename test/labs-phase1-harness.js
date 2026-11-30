/*
 * Labs overhaul phase 1: working-stock export, staging-room priority,
 * reagent demand before the inputs arrive.
 * No Screeps VM. Run: node test/labs-phase1-harness.js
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
global.RESOURCE_LEMERGIUM_OXIDE = 'LO';
global.RESOURCE_LEMERGIUM_ALKALIDE = 'LHO2';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_GHODIUM_ACID = 'GH2O';
global.RESOURCE_CATALYZED_GHODIUM_ACID = 'XGH2O';
global.RESOURCE_GHODIUM_ALKALIDE = 'GHO2';
global.RESOURCE_CATALYZED_GHODIUM_ALKALIDE = 'XGHO2';
global.RESOURCE_KEANIUM_ALKALIDE = 'KHO2';
global.RESOURCE_CATALYZED_KEANIUM_ALKALIDE = 'XKHO2';
global.RESOURCE_UTRIUM_ACID = 'UH2O';
global.RESOURCE_CATALYZED_UTRIUM_ACID = 'XUH2O';
global.RESOURCE_ZYNTHIUM_ALKALIDE = 'ZHO2';
global.RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE = 'XZHO2';
global.RESOURCE_ZYNTHIUM_ACID = 'ZH2O';
global.RESOURCE_CATALYZED_ZYNTHIUM_ACID = 'XZH2O';
global.RESOURCE_GHODIUM_HYDRIDE = 'GH';
global.RESOURCE_LEMERGIUM_ACID = 'LH2O';
global.RESOURCE_CATALYZED_LEMERGIUM_ACID = 'XLH2O';

global.LAB_WAR_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XGHO2', 'XUH2O', 'XLH2O', 'XZHO2'];
global.LAB_PEACE_PRIORITY = ['XGH2O', 'XLHO2', 'XKHO2', 'XLH2O', 'XGHO2'];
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
    XGH2O: ['GH2O', 'X'],
    GH2O: ['GH', 'OH'],
    XKHO2: ['KHO2', 'X'],
    KHO2: ['KO', 'OH'],
    XGHO2: ['GHO2', 'X'],
    XUH2O: ['UH2O', 'X'],
    XZHO2: ['ZHO2', 'X'],
    XZH2O: ['ZH2O', 'X'],
    XLH2O: ['LH2O', 'X'],
};
global.ALL_BOOSTS = ['XLHO2', 'LHO2', 'XGH2O', 'XGHO2', 'XKHO2', 'XUH2O', 'XZHO2', 'XZH2O', 'GH2O', 'OH', 'G'];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {energy: {amount: 1, components: {}}};
global.REACTION_AMOUNT = 10000;
global.LAB_REACTION_MINERAL = 5;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';

global.ORDER_SELL = 'sell';
global.FIND_STRUCTURES = 1;
global.DEFENSIVE_BUBBLE = 10;

let boostMode = 'stockpile';
global.BOOST_AMOUNT = function (room, boost) {
    if (boostMode === 'deficit') {
        if (boost === 'XGH2O') return 20000;
        if (boost === 'XKHO2') return 15000;
        return 1000;
    }
    const level = (room && room.level) || 8;
    const base = level >= 8 ? 50000 : 25000;
    return base * 2;
};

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
    spawns: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 0; }},
    map: {
        describeExits() { return null; },
        getRoomLinearDistance(a, b) {
            const parse = (name) => {
                const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
                if (!m) return {x: 0, y: 0};
                return {x: (m[1] === 'W' ? -1 : 1) * (+m[2]), y: (m[3] === 'N' ? -1 : 1) * (+m[4])};
            };
            const pa = parse(a);
            const pb = parse(b);
            return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
        },
    },
    market: {credits: 10000000, calcTransactionCost(amount) { return Math.ceil(amount / 20); }},
    getObjectById() { return null; },
};
global.Memory = {targetRooms: {}, _banker: {}};
global.MY_ROOMS = [];
global.INTEL = {};

const plan = require(path.join(ROOT, 'default/modules/siegeReserve.js'));
const keep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));
const transfers = require(path.join(ROOT, 'default/modules/terminal/termTransfers.js'));
const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));
const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));
const siegeBoost = require(path.join(ROOT, 'default/modules/highCommand/hcSiegeBoost.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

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
        storage: {id: name + '-s', structureType: 'storage', store: store(o.storage || {}, o.storageFree)},
        terminal: {
            id: name + '-t',
            structureType: 'terminal',
            cooldown: 0,
            store: store(o.terminal || {}, o.terminalFree),
        },
    };
    room.storage.room = room;
    room.terminal.room = room;
    Game.rooms[name] = room;
    return room;
}

function lab(id, room) {
    const obj = {
        id: id,
        room: room,
        structureType: 'lab',
        store: store({}, 2000),
        memory: {},
        pos: {x: 10, y: 10, getRangeTo() { return 1; }},
        isActive() { return true; },
    };
    return obj;
}

function resetCaches() {
    Game.time += 30;
    delete global._empNeedTick;
    delete global._empNeedByRoom;
}

// --- export floor -----------------------------------------------------------

function testExportFloor() {
    resetCaches();
    boostMode = 'stockpile';
    Memory._boostHold = undefined;
    delete Memory._boostHold;
    Memory.targetRooms = {
        E38S13: {type: 'roomDenial', assignedRoom: 'E37S16'},
    };
    const launch = makeRoom('E41S23', 'launch', {
        terminal: {XLHO2: 4115, energy: 40000},
        storage: {},
    });
    const staging = makeRoom('E37S16', 'frontier', {
        terminal: {energy: 20000},
        storage: {},
    });
    global.MY_ROOMS = ['E41S23', 'E37S16'];

    assert(keep.combatWorkingStock('XLHO2') === 4000, 'two heal waves is 4000, got ' + keep.combatWorkingStock('XLHO2'));
    assert(keep.isCombatT3Boost('XLHO2') === true, 'XLHO2 is combat T3');
    assert(keep.isCombatT3Boost('XGH2O') === false, 'upgrade T3 is not combat T3');

    const floor = transfers.getExportFloor(launch, 'XLHO2');
    assert(floor === 4000, 'quiet launch export floor is two waves, not 100k, got ' + floor);
    const send = transfers.getTerminalExportable(launch, 'XLHO2');
    assert(send === 115, '4115 XLHO2 exports the surplus above two waves, got ' + send);

    const stagingKeep = keep.getRoomKeepAmount(staging, 'XLHO2');
    assert(stagingKeep === 4000, 'a dry spawn room demands a working stock, got ' + stagingKeep);
    const launchKeep = keep.getRoomKeepAmount(launch, 'XLHO2');
    assert(launchKeep >= 3000 && launchKeep <= 10000,
        'launch keep is the local working stock, got ' + launchKeep);

    const planned = [];
    transfers.planResourceTransfers(planned, 'XLHO2', [
        {name: 'E41S23'},
        {name: 'E37S16'},
    ]);
    const hop = planned.filter(t => t.resource === 'XLHO2' && t.from === 'E41S23' && t.to === 'E37S16');
    assert(hop.length === 1 && hop[0].amount === 115,
        'surplus ships to the dry staging room, got ' + JSON.stringify(planned));

    // Mid-boost reservation raises the floor above the working stock.
    resetCaches();
    const busy = {
        id: 'lab-busy',
        memory: {neededBoost: 'XLHO2', amount: 5500},
        store: store({}),
    };
    launch.labs = [busy];
    launch.terminal.store = store({XLHO2: 6000, energy: 40000});
    delete launch._keepAmt;
    const busyFloor = transfers.getExportFloor(launch, 'XLHO2');
    assert(busyFloor === 5500, 'a live boost reservation is not stripped, got ' + busyFloor);
    const busySend = transfers.getTerminalExportable(launch, 'XLHO2');
    assert(busySend === 500, 'only the amount above the reservation exports, got ' + busySend);

    // Fast lane: a fresh hold may send below the working stock.
    resetCaches();
    launch.labs = [];
    launch.terminal.store = store({XLHO2: 4115, energy: 40000});
    Memory._boostHold = {
        room: 'E37S16',
        dest: 'E38S13',
        tick: Game.time,
        need: plan.waveNeed('ranged', 4),
    };
    assert(plan.reservedElsewhere('E41S23', 'XLHO2') === true, 'the hold still flags the launch room');
    const fast = transfers.getExportFloor(launch, 'XLHO2');
    assert(fast === 0, 'a fresh hold sends below the working stock, got ' + fast);
    const fastSend = transfers.getTerminalExportable(launch, 'XLHO2');
    assert(fastSend === 4115, 'the fast lane can send the whole terminal pile, got ' + fastSend);
    delete Memory._boostHold;
    launch.labs = [];
}

function testStorageToTerminal() {
    resetCaches();
    boostMode = 'stockpile';
    delete Memory._boostHold;
    Memory.targetRooms = {
        E38S13: {type: 'roomDenial', assignedRoom: 'E37S16'},
    };
    const launch = makeRoom('E41S23', 'launch', {
        terminal: {energy: 40000},
        storage: {XLHO2: 4115},
    });
    makeRoom('E37S16', 'frontier', {terminal: {energy: 20000}, storage: {}});
    global.MY_ROOMS = ['E41S23', 'E37S16'];
    delete launch._whBag;
    delete launch._whBagTick;

    const tech = Object.create(RoleLabTech.prototype);
    tech.room = launch;
    const task = tech.findNetworkBoostExport(launch.storage, launch.terminal);
    assert(task && task.resource === 'XLHO2', 'storage surplus is staged for the dry room, got ' + JSON.stringify(task));
    assert(task && task.amount === 115, 'only the surplus above two waves is pulled, got ' + (task && task.amount));
    assert(task && task.withdrawTarget === launch.storage.id && task.deliveryTarget === launch.terminal.id,
        'the pull is storage to terminal');

    // Operational floor still wins when it is higher than the working stock.
    resetCaches();
    launch.labs = [{id: 'lab-hold', memory: {neededBoost: 'XLHO2', amount: 5500}, store: store({})}];
    launch.storage.store = store({XLHO2: 6000});
    launch.terminal.store = store({energy: 40000});
    delete launch._whBag;
    const held = tech.findNetworkBoostExport(launch.storage, launch.terminal);
    const heldAmt = held ? held.amount : 0;
    assert(heldAmt === 500, 'a mid-boost pile is not emptied into the terminal, got ' + heldAmt);
    launch.labs = [];
}

// --- priority ---------------------------------------------------------------

function testHealTarget() {
    assert(plan.healLabTarget(5000, 5000, {xlho2: 0, lho2: 4000}) === 'XLHO2',
        'a dry staging room forces XLHO2 when the empire already holds a wave');
    assert(plan.healLabTarget(5000, 5000, {xlho2: 0, lho2: 0, needsPrecursor: true}) === 'LHO2',
        'LHO2 is first when the XLHO2 cook still needs that reagent');
    assert(plan.healLabTarget(5000, 5000, {xlho2: 2500, lho2: 100}) === 'LHO2',
        'T3 on hand and a short precursor makes LHO2');
    assert(plan.healLabTarget(5000, 5000, {xlho2: 2500, lho2: 2500}) === null,
        'a stocked staging room does not force the heal chain');
    assert(plan.healLabTarget(872, 16944) === 'XLHO2', 'empire-only calls stay on XLHO2');

    const ordered = plan.orderLabPriority(LAB_PEACE_PRIORITY, true);
    assert(ordered[0] === 'XLHO2', 'combat lead starts with heal, got ' + ordered[0]);
    assert(ordered.indexOf('XGHO2') < ordered.indexOf('XGH2O'), 'tough stays ahead of upgrade');
    assert(ordered.indexOf('XKHO2') < ordered.indexOf('XGH2O'), 'ranged stays ahead of upgrade');
    assert(ordered.indexOf('XUH2O') < ordered.indexOf('XGH2O'), 'attack stays ahead of upgrade');
    assert(ordered.indexOf('XZHO2') < ordered.indexOf('XGH2O'), 'move stays ahead of upgrade');
    const quiet = plan.orderLabPriority(LAB_PEACE_PRIORITY, false);
    assert(quiet[0] === 'XGH2O', 'peace with no siege still starts from the configured list');
}

function testTryPriority() {
    resetCaches();
    boostMode = 'stockpile';
    delete Memory._boostHold;
    global.HOSTILES = [];
    Memory.targetRooms = {
        E38S13: {type: 'roomDenial', assignedRoom: 'E37S16'},
    };
    makeRoom('E41S23', 'launch', {
        terminal: {energy: 40000, LHO2: 5000, X: 5000},
        storage: {XLHO2: 5000, LHO2: 5000},
    });
    makeRoom('E37S16', 'frontier', {terminal: {energy: 20000}, storage: {}});
    const labRoom = makeRoom('E35S11', 'frontier', {
        terminal: {energy: 40000},
        storage: {GH2O: 3000, X: 3000},
    });
    const hub = [lab('h0', labRoom), lab('h1', labRoom)];
    labRoom.labs = hub;
    global.MY_ROOMS = ['E41S23', 'E37S16', 'E35S11'];

    const mgr = new LabManager(labRoom);
    mgr.hub = hub;
    const picked = mgr.tryPriority(labRoom);
    assert(picked === 'XLHO2', 'dry staging room forces XLHO2 ahead of a ready XGH2O cook, got ' + picked);
    mgr.setupProduction(hub, picked, labRoom);
    assert(hub[0].memory.itemNeeded === 'LHO2' && hub[1].memory.itemNeeded === 'X',
        'XLHO2 writes LHO2 and X demand before either reagent is local, got '
        + hub[0].memory.itemNeeded + ',' + hub[1].memory.itemNeeded);
    assert(labRoom.memory.producingBoost === 'XLHO2', 'the cook is XLHO2');
    assert(labRoom.memory.labProductionWaiting && labRoom.memory.labProductionWaiting.boost === 'XLHO2',
        'the cook waits for the reagent send');

    Game.time += 1;
    delete labRoom._boostPickTick;
    const again = mgr.tryPriority(labRoom);
    assert(again === 'XLHO2', 'the next tick does not flip to XGH2O, got ' + again);
    const stop = mgr.shouldStopProduction(labRoom, []);
    assert(!stop, 'missing reagents do not halt the cook during the wait, got ' + JSON.stringify(stop));
    assert(hub[0].memory.itemNeeded === 'LHO2' && hub[1].memory.itemNeeded === 'X',
        'reagent demand stays on the hub labs');
    const needs = transfers.getRoomLabNeeds(labRoom);
    assert(needs.has('LHO2') && needs.has('X'), 'terminal lab needs include the missing reagents');

    // Precursor on hand: make LHO2 instead of asking for a ship of it.
    resetCaches();
    delete labRoom.memory.producingBoost;
    delete labRoom.memory.labProductionWaiting;
    delete labRoom._boostPickTick;
    delete labRoom._labGoals;
    hub[0].memory = {};
    hub[1].memory = {};
    labRoom.storage.store = store({LO: 2000, OH: 2000, GH2O: 3000, X: 3000});
    delete labRoom._whBag;
    const precursor = mgr.tryPriority(labRoom);
    assert(precursor === 'LHO2', 'local LO and OH make LHO2 before upgrade, got ' + precursor);
}

function testDeficitPreshship() {
    resetCaches();
    boostMode = 'deficit';
    delete Memory._boostHold;
    global.HOSTILES = [];
    Memory.targetRooms = {
        E38S13: {type: 'roomDenial', assignedRoom: 'E37S16'},
    };
    makeRoom('E37S16', 'frontier', {
        terminal: {energy: 20000, GH2O: 3000, X: 3000},
        storage: {XLHO2: 5000, LHO2: 5000},
    });
    const labRoom = makeRoom('E35S11', 'frontier', {
        terminal: {energy: 40000},
        storage: {
            XLHO2: 5000, LHO2: 5000, XGHO2: 1000, XZHO2: 1000, XUH2O: 1000, XZH2O: 1000, XLH2O: 1000,
            XKHO2: 15000,
        },
    });
    const hub = [lab('d0', labRoom), lab('d1', labRoom)];
    labRoom.labs = hub;
    global.MY_ROOMS = ['E37S16', 'E35S11'];

    const mgr = new LabManager(labRoom);
    mgr.hub = hub;
    const picked = mgr.findBoostToProduce(labRoom);
    assert(picked === 'XGH2O', 'the largest gap is chosen before its reagents arrive, got ' + picked);
    mgr.setupProduction(hub, picked, labRoom);
    assert(hub[0].memory.itemNeeded === 'GH2O' && hub[1].memory.itemNeeded === 'X',
        'reagent demand is GH2O and X, got ' + hub[0].memory.itemNeeded + ',' + hub[1].memory.itemNeeded);

    // A different recipe becomes cookable on the next tick. Stay on XGH2O.
    Game.time += 1;
    labRoom.storage.store = store({
        XLHO2: 5000, LHO2: 5000, XGHO2: 1000, XZHO2: 1000, XUH2O: 1000, XZH2O: 1000, XLH2O: 1000,
        XKHO2: 15000, KHO2: 2000, X: 2000,
    });
    delete labRoom._whBag;
    delete labRoom._boostPickTick;
    const stuck = mgr.findBoostToProduce(labRoom);
    assert(stuck === 'XGH2O', 'the cook does not flip while the reagent send is still in flight, got ' + stuck);
    assert(hub[0].memory.itemNeeded === 'GH2O', 'hub demand is not rewritten to the new recipe');
    const stop = mgr.shouldStopProduction(labRoom, []);
    assert(!stop, 'the waiting cook is not halted, got ' + JSON.stringify(stop));
    boostMode = 'stockpile';
}

function testSiegeAffordable() {
    resetCaches();
    boostMode = 'stockpile';
    delete Memory._boostHold;
    global.HOSTILES = [];
    Memory.targetRooms = {
        E38S13: {type: 'roomDenial', assignedRoom: 'E37S16'},
    };
    const staging = makeRoom('E37S16', 'frontier', {
        terminal: {energy: 20000},
        // Tough, ranged, and move are stocked. Heal is the gap.
        storage: {XGHO2: 1000, XKHO2: 1000, XZHO2: 1500},
    });
    makeRoom('E41S23', 'launch', {terminal: {energy: 40000}, storage: {XLHO2: 9000}});
    global.MY_ROOMS = ['E37S16', 'E41S23'];
    global.getResourceTotal = function () { return 99999; };

    siegeBoost.resetSiegeGateReason();
    const blocked = siegeBoost.siegeAffordable({name: 'E38S13'});
    assert(blocked === false, 'empire stock does not make a dry spawn room affordable');
    const why = siegeBoost.getSiegeGateReason() || '';
    assert(why.indexOf('XLHO2') !== -1 && why.indexOf('E37S16') !== -1,
        'the gate names the missing heal boost and the spawn room, got ' + why);

    resetCaches();
    staging.storage.store = store({XLHO2: 2000, XGHO2: 1000, XKHO2: 1000, XZHO2: 1500});
    delete staging._whBag;
    global.getResourceTotal = function () { return 0; };
    siegeBoost.resetSiegeGateReason();
    const ready = siegeBoost.siegeAffordable({name: 'E38S13'});
    assert(ready === true, 'the spawn room holding one wave is affordable even when the empire sum is 0, got '
        + siegeBoost.getSiegeGateReason());
}

testExportFloor();
testStorageToTerminal();
testHealTarget();
testTryPriority();
testDeficitPreshship();
testSiegeAffordable();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('labs phase 1 ok');
