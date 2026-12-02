/*
 * Boost-hold routing: a hub under the global combat shelf still ships one
 * wave of XLHO2 to a staging pad, stages it from storage while a hub manager
 * is alive, pays the terminal fee below the energy buffer, and does not
 * abort the siege as a stall while that stock is en route.
 * No Screeps VM. Run: node test/boost-hold-harness.js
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
global.ALL_BOOSTS = ['XLHO2', 'LHO2', 'XGH2O', 'XGHO2', 'XKHO2', 'XUH2O', 'XZHO2', 'XZH2O', 'GH2O', 'OH', 'G'];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.COMMODITIES = {energy: {amount: 1, components: {}}};
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.REACTION_AMOUNT = 10000;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 15000;
global.TERMINAL_ENERGY_TARGET = 35000;
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.FIND_STRUCTURES = 1;
global.ORDER_SELL = 'sell';
global.BOOST_AMOUNT = function () { return 50000; };
global.FRIENDLIES = [];
global.HOSTILES = [];
global.INTEL = {};
global._ = {
    min(list) {
        return list && list.length ? list[0] : undefined;
    },
    size(obj) {
        if (!obj) return 0;
        return Object.keys(obj).length;
    },
};
global.log = {a() {}, e() {}, w() {}, d() {}, i() {}};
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

function parseRoom(name) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    if (!m) return {x: 0, y: 0};
    return {x: (m[1] === 'W' ? -1 : 1) * (+m[2]), y: (m[3] === 'N' ? -1 : 1) * (+m[4])};
}

global.Game = {
    time: 5000,
    rooms: {},
    spawns: {},
    creeps: {},
    cpu: {limit: 100, bucket: 10000, tickLimit: 500, getUsed() { return 0; }},
    map: {
        describeExits() { return null; },
        getRoomLinearDistance(a, b) {
            const pa = parseRoom(a);
            const pb = parseRoom(b);
            return Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y));
        },
    },
    market: {credits: 10000000, calcTransactionCost(amount) { return Math.ceil(amount / 20); }},
    getObjectById(id) {
        return global.Game._byId ? global.Game._byId[id] : null;
    },
};
global.Game._byId = {};
global.Memory = {targetRooms: {}, _banker: {marketHub: 'E41S23'}};
global.MY_ROOMS = [];

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';

const plan = require(path.join(ROOT, 'default/modules/siegeReserve.js'));
const keep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));
const transfers = require(path.join(ROOT, 'default/modules/terminal/termTransfers.js'));
const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));
const RoleLabTech = require(path.join(ROOT, 'default/roles/role.labTech.js'));
const gate = require(path.join(ROOT, 'default/modules/offensiveGate.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function store(contents, free) {
    const data = Object.assign({}, contents);
    data.getFreeCapacity = function () { return free == null ? 500000 : free; };
    data.getUsedCapacity = function () {
        let n = 0;
        for (const key in this) {
            if (typeof this[key] === 'number') n += this[key];
        }
        return n;
    };
    return data;
}

function labsFor(room) {
    return [0, 1].map(function (i) {
        return {id: room.name + '-lab' + i, memory: {}, store: store({}), room: room};
    });
}

function makeRoom(name, role, opts) {
    const o = opts || {};
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        memory: {forceRole: role},
        labs: [],
        towers: [],
        containers: [],
        droppedResources: [],
        tombstones: [],
        myCreeps: [],
        storage: {
            id: name + '-s',
            structureType: 'storage',
            store: store(o.storage || {}, o.storageFree),
        },
        terminal: {
            id: name + '-t',
            structureType: 'terminal',
            cooldown: 0,
            store: store(o.terminal || {}, o.terminalFree),
        },
    };
    room.labs = o.labs === false ? [] : labsFor(room);
    room.storage.room = room;
    room.terminal.room = room;
    Game.rooms[name] = room;
    Game._byId[room.storage.id] = room.storage;
    Game._byId[room.terminal.id] = room.terminal;
    return room;
}

function tick() {
    Game.time += 1;
    delete global._empNeedTick;
    delete global._empNeedByRoom;
}

function xlho2Of(room) {
    const bag = keep.warehouseBag(room) || {};
    return bag.XLHO2 || 0;
}

// --- hold lifetime ----------------------------------------------------------

function testHoldExtendsWhilePulling() {
    const empty = function () { return {}; };
    const short = function () { return {XLHO2: 31}; };
    const first = plan.decide({
        dest: 'E52TARGET', loadout: 'ranged', waitFor: 4, now: 1000, hold: null,
        rooms: [{name: 'E52S16', launch: 1, dist: 1}], stocksOf: empty,
    });
    assert(first.reason === 'pull' && first.hold.tick === 1000 && first.hold.room === 'E52S16',
        'the first siege pulls, got ' + JSON.stringify(first));

    const later = plan.decide({
        dest: 'E52TARGET', loadout: 'ranged', waitFor: 4,
        now: 1000 + plan.HOLD_TICKS - 10, hold: first.hold, rooms: [],
        spawnRoom: 'E52S16', stocksOf: short,
    });
    assert(later.reason === 'pull' && later.hold.tick === 1000 + plan.HOLD_TICKS - 10,
        'a pad that is still short extends the hold before it expires, got ' + JSON.stringify(later));
    assert(later.hold.dest === 'E52TARGET', 'the extended hold stays on the same siege');

    const other = plan.decide({
        dest: 'E37TARGET', loadout: 'ranged', waitFor: 4,
        now: later.hold.tick + 10, hold: later.hold, rooms: [],
        spawnRoom: 'E37S16', stocksOf: empty,
    });
    assert(other.reason === 'busy' && other.hold.dest === 'E52TARGET',
        'a second siege stays busy on the fresh hold, got ' + JSON.stringify(other));
}

// --- hub shelf --------------------------------------------------------------

const HUB = 'E41S23';
const STRONGHOLD_PAD = 'E52S16';
const DENIAL_PAD = 'E37S16';

function buildEmpire() {
    Game.rooms = {};
    Game._byId = {};
    const names = [HUB, STRONGHOLD_PAD, DENIAL_PAD];
    for (let i = 0; i < 22; i++) names.push('E' + (10 + i) + 'S20');
    const hub = makeRoom(HUB, 'core', {
        terminal: {XLHO2: 6270, energy: 5000},
        storage: {energy: 80000},
        storageFree: 500000,
    });
    const stronghold = makeRoom(STRONGHOLD_PAD, 'launch', {
        terminal: {energy: 20000},
        storage: {XLHO2: 31},
    });
    const denial = makeRoom(DENIAL_PAD, 'frontier', {
        terminal: {energy: 20000},
        storage: {},
    });
    for (let i = 3; i < names.length; i++) {
        makeRoom(names[i], 'outpost', {terminal: {energy: 10000}, storage: {}});
    }
    global.MY_ROOMS = names;
    Memory._banker = {marketHub: HUB};
    Memory.targetRooms = {
        E52TARGET: {type: 'stronghold', assignedRoom: STRONGHOLD_PAD, tick: 1000},
        E37TARGET: {type: 'roomDenial', assignedRoom: DENIAL_PAD, tick: 1000},
    };
    delete Memory._boostHold;
    tick();
    return {hub: hub, stronghold: stronghold, denial: denial, names: names};
}

function testHubExportsBelowShelf() {
    const world = buildEmpire();
    const set = gov.setpoint('XLHO2');
    assert(set === 24000, '25 lab rooms set the combat shelf at 24000, got ' + set);
    const hubKeep = keep.getRoomKeepAmount(world.hub, 'XLHO2');
    assert(hubKeep === 24000, 'the hub keep is that shelf, got ' + hubKeep);
    assert(keep.isCombatBufferRoom(world.hub) === true, 'the market hub is the combat buffer');
    assert(xlho2Of(world.hub) === 6270, 'the hub holds 6270 XLHO2, under the shelf');

    const floor = transfers.getExportFloor(world.hub, 'XLHO2');
    assert(floor < 24000, 'a live staging shortfall drops the hub floor, got ' + floor);
    const send = transfers.getTerminalExportable(world.hub, 'XLHO2');
    assert(send >= 2000, 'at least one heal wave leaves the hub, got ' + send);

    const planned = [];
    transfers.planResourceTransfers(planned, 'XLHO2', [
        {name: HUB},
        {name: STRONGHOLD_PAD},
        {name: DENIAL_PAD},
    ]);
    const toStronghold = planned.filter(t => t.from === HUB && t.to === STRONGHOLD_PAD && t.resource === 'XLHO2');
    const toDenial = planned.filter(t => t.from === HUB && t.to === DENIAL_PAD && t.resource === 'XLHO2');
    assert(toStronghold.length === 1 && toStronghold[0].kind === 'siege' && toStronghold[0].amount >= 100,
        'XLHO2 is sent to the stronghold pad below the energy buffer, got ' + JSON.stringify(toStronghold));
    assert(toDenial.length === 1 && toDenial[0].kind === 'siege' && toDenial[0].amount >= 2000,
        'XLHO2 is sent to the room-denial pad, got ' + JSON.stringify(toDenial));
    assert(world.hub.terminal.store.energy === 5000 && world.hub.terminal.store.energy < global.TERMINAL_ENERGY_BUFFER,
        'the sending terminal is under the 15k buffer');

    Memory._boostHold = {
        room: STRONGHOLD_PAD, dest: 'E52TARGET', tick: Game.time, need: {XLHO2: 2000},
    };
    const busy = plan.decide({
        dest: 'E37TARGET', loadout: 'ranged', waitFor: 4, now: Game.time,
        hold: Memory._boostHold, rooms: [], spawnRoom: DENIAL_PAD, stocksOf: function () { return {}; },
    });
    assert(busy.reason === 'busy' && busy.hold.dest === 'E52TARGET',
        'the second op does not take the hold, got ' + JSON.stringify(busy));
    assert(transfers.getTerminalExportable(world.hub, 'XLHO2') >= 2000,
        'a busy hold does not put the denial pad back behind the shelf');

    Memory._boostHold.tick = Game.time - plan.HOLD_TICKS;
    tick();
    assert(plan.reservedElsewhere(HUB, 'XLHO2') === false, 'an expired hold is not the fast lane');
    const expiredSend = transfers.getTerminalExportable(world.hub, 'XLHO2');
    assert(expiredSend >= 2000,
        'staging demand still exports after the hold expires, got ' + expiredSend);

    world.hub.memory.dangerousAttack = 1;
    tick();
    const defended = transfers.getTerminalExportable(world.hub, 'XLHO2');
    assert(defended >= 2000 && defended < 6270,
        'an attacked hub keeps a defense reserve and still releases a wave, got ' + defended);
    delete world.hub.memory.dangerousAttack;

    Memory.targetRooms = {};
    delete Memory._boostHold;
    tick();
    const locked = transfers.getTerminalExportable(world.hub, 'XLHO2');
    assert(locked === 0, 'with no siege the shelf keeps the hub pile, got ' + locked);
    return world;
}

function testStorageStaging(world) {
    Memory.targetRooms = {
        E52TARGET: {type: 'stronghold', assignedRoom: STRONGHOLD_PAD, tick: 1000},
        E37TARGET: {type: 'roomDenial', assignedRoom: DENIAL_PAD, tick: 1000},
    };
    delete Memory._boostHold;
    world.hub.terminal.store = store({energy: 40000});
    world.hub.storage.store = store({XLHO2: 6270, energy: 80000}, 50000);
    world.hub.myCreeps = [{
        name: 'hub1',
        spawning: false,
        memory: {role: 'hubManager'},
        store: {getCapacity() { return 1000; }, getFreeCapacity() { return 1000; }, getUsedCapacity() { return 0; }},
    }];
    tick();

    const tech = Object.create(RoleLabTech.prototype);
    tech.room = world.hub;
    tech.creep = {
        memory: {},
        store: {
            getCapacity() { return 1000; },
            getFreeCapacity() { return 1000; },
            getUsedCapacity() { return 0; },
        },
    };
    const balanced = tech.findBalancingTask(world.hub.storage, world.hub.terminal);
    assert(balanced && balanced.resource === 'XLHO2',
        'the hub manager stages XLHO2 ahead of other balancing, got ' + JSON.stringify(balanced));
    assert(balanced && balanced.amount >= 2000,
        'the staged slice covers a wave, got ' + (balanced && balanced.amount));
    assert(balanced && balanced.withdrawTarget === world.hub.storage.id
        && balanced.deliveryTarget === world.hub.terminal.id,
        'the move is storage to terminal');

    const task = tech.findTask();
    assert(task && task.resource === 'XLHO2' && task.withdrawTarget === world.hub.storage.id,
        'lab tech stages the same mineral while the hub manager is not carrying it, got ' + JSON.stringify(task));
}

function testEnergyRestock(world) {
    Memory.targetRooms = {};
    delete Memory._boostHold;
    world.hub.memory.dangerousAttack = undefined;
    world.hub.terminal.store = store({energy: 20000});
    world.hub.storage.store = store({energy: 80000}, 50000);
    world.hub.myCreeps = [];
    tick();

    const tech = Object.create(RoleLabTech.prototype);
    tech.room = world.hub;
    tech.creep = {
        memory: {},
        store: {getCapacity() { return 1000; }, getFreeCapacity() { return 1000; }, getUsedCapacity() { return 0; }},
    };
    const fee = tech.findTerminalFeeEnergy(world.hub.storage, world.hub.terminal);
    assert(fee && fee.resource === 'energy' && fee.amount === 15000,
        'tight storage fills the terminal toward 35k, not the 15k buffer, got ' + JSON.stringify(fee));
    const balanced = tech.findBalancingTask(world.hub.storage, world.hub.terminal);
    assert(balanced && balanced.resource === 'energy' && balanced.amount > 0,
        'the hub plan restocks send energy while storage headroom is tight, got ' + JSON.stringify(balanced));

    world.hub.terminal.store = store({energy: 35000});
    const full = tech.findTerminalFeeEnergy(world.hub.storage, world.hub.terminal);
    assert(!full, 'a terminal already at the working target is not filled further, got ' + JSON.stringify(full));

    world.hub.terminal.store = store({energy: 2500});
    world.hub.storage.store = store({energy: 8000}, 50000);
    const low = tech.findTerminalFeeEnergy(world.hub.storage, world.hub.terminal);
    assert(low && low.resource === 'energy' && low.amount >= 2500,
        'a terminal at 2500 still takes storage energy when the pile is under the reserve, got ' + JSON.stringify(low));
}

function testStallWaits(world) {
    Memory.targetRooms = {
        E52TARGET: {
            type: 'stronghold', assignedRoom: STRONGHOLD_PAD, tick: 1000,
            waves: 0, routeLosses: 0, bodyFails: 0,
        },
    };
    Memory._boostHold = {
        room: STRONGHOLD_PAD, dest: 'E52TARGET', tick: 1000, need: plan.waveNeed('ranged', 4),
    };
    world.hub.memory.dangerousAttack = undefined;
    world.hub.terminal.store = store({XLHO2: 6270, energy: 5000});
    world.hub.storage.store = store({energy: 80000}, 500000);
    world.stronghold.storage.store = store({XLHO2: 31});
    Game.time = 4000;
    delete global._empNeedTick;

    const op = Memory.targetRooms.E52TARGET;
    const why = gate.siegeAbortReason(op, Game.time, 'E52TARGET');
    if (why) plan.clearHold('E52TARGET');
    assert(why === '', 'a pull with empire stock is not a stall, got ' + why);
    assert(Memory._boostHold && Memory._boostHold.dest === 'E52TARGET',
        'the hold stays while the mineral is en route');

    op.bodyFails = 20;
    const body = gate.siegeAbortReason(op, Game.time, 'E52TARGET');
    assert(body === '', 'missing boosts that are en route are not a body abort, got ' + body);
    op.bodyFails = 0;

    op.routeLosses = 8;
    assert(gate.siegeAbortReason(op, Game.time, 'E52TARGET') === 'losses',
        'route losses still abort while stock is en route');
    op.routeLosses = 0;

    world.hub.terminal.store = store({energy: 5000});
    delete world.hub._whBag;
    Game.time += 1;
    const stalled = gate.siegeAbortReason(op, Game.time, 'E52TARGET');
    assert(stalled === 'stall', 'a pad the empire cannot supply still stalls, got ' + stalled);
}

function testMissingBoostWaits() {
    Game.rooms = {};
    Game._byId = {};
    Game.creeps = {};
    const hub = makeRoom('E41S23', 'core', {
        terminal: {XLHO2: 5968, energy: 20000},
        storage: {XLHO2: 445, energy: 80000},
    });
    const pad = makeRoom('E37S16', 'frontier', {
        terminal: {energy: 20000},
        storage: {},
    });
    makeRoom('E38S12', 'frontier', {
        terminal: {energy: 20000},
        storage: {},
    });
    global.MY_ROOMS = ['E41S23', 'E37S16', 'E38S12'];
    Memory._banker = {marketHub: 'E41S23'};
    Game.time = 8000;
    const op = {
        type: 'roomDenial', assignedRoom: 'E37S16', tick: Game.time,
        waves: 0, routeLosses: 0, bodyFails: 23,
    };
    Memory.targetRooms = {E37S12: op};
    delete Memory._boostHold;

    const verdict = plan.noteMissingBoost('E37S12', 'E37S16', 'no heal boost in E37S16', 4);
    assert(verdict === 'wait', 'boost elsewhere waits, got ' + verdict);
    assert(Memory._boostHold && Memory._boostHold.room === 'E37S16'
        && Memory._boostHold.dest === 'E37S12'
        && Memory._boostHold.need.XLHO2 === 2000
        && Memory._boostHold.since === Game.time,
        'the hold asks E37S16 for a heal wave, got ' + JSON.stringify(Memory._boostHold));
    assert(op.assignedRoom === 'E37S16', 'the dry pad stays the spawn when nothing in range is stocked');
    const held = Memory._boostHold;
    Game.time = 8010;
    assert(plan.noteMissingBoost('E37S12', 'E37S16', 'no heal boost in E37S16', 4) === 'wait',
        'a later miss keeps waiting');
    assert(Memory._boostHold === held && held.since === 8000,
        'the same hold is not rewritten and since does not move');
    assert(plan.noteMissingBoost('E37S12', 'E39S19', 'no heal boost in E39S19', 4) === 'wait'
        && Memory._boostHold.room === 'E37S16',
        'a probe of another room does not move the hold');
    assert(gate.siegeAbortReason(op, Game.time, 'E37S12') === '',
        'failN from the missing boost does not abort while the hold is young');

    const info = {destination: 'E37S12', operation: 'roomDenial'};
    plan.markSpawnWait(info);
    assert(plan.spawnWaited(info) === true, 'the spawn attempt is marked so the pad is not unassigned');
    assert(plan.spawnWaited({destination: 'E37S12'}) === false, 'a different queue entry is not the waiter');

    hub.terminal.store = store({LHO2: 2500, energy: 20000});
    hub.storage.store = store({energy: 80000});
    delete hub._whBagTick;
    delete pad._whBagTick;
    delete Memory._boostHold;
    Game.time += 1;
    const lower = plan.noteMissingBoost('E37S12', 'E37S16', 'no heal boost in E37S16', 4);
    assert(lower === 'wait' && Memory._boostHold && Memory._boostHold.need.LHO2 === 2000,
        'a lower heal tier elsewhere is what the hold requests, got ' + JSON.stringify(Memory._boostHold));
    delete Memory._boostHold;

    const neighbor = Game.rooms.E38S12;
    neighbor.terminal.store = store({XLHO2: 3000, energy: 20000});
    delete neighbor._whBagTick;
    hub.terminal.store = store({XLHO2: 5968, energy: 20000});
    hub.storage.store = store({XLHO2: 445, energy: 80000});
    delete hub._whBagTick;
    Game.time += 1;
    const moved = plan.noteMissingBoost('E37S12', 'E37S16', 'no heal boost in E37S16', 4);
    assert(moved === 'move' && op.assignedRoom === 'E38S12',
        'an in-range room that already holds the wave becomes the spawn, got ' + moved + ' ' + op.assignedRoom);
    assert(!Memory._boostHold, 'a stocked in-range spawn does not arm a hold');
    hub.terminal.store = store({energy: 20000});
    hub.storage.store = store({energy: 80000});
    delete hub._whBagTick;
    Game.time += 1;
    op.bodyFails = 23;
    assert(gate.siegeAbortReason(op, Game.time, 'E37S12') === '',
        'the stale miss count does not abort once the spawn holds the boost');

    op.assignedRoom = 'E37S16';
    neighbor.terminal.store = store({energy: 20000});
    delete neighbor._whBagTick;
    hub.terminal.store = store({energy: 20000});
    hub.storage.store = store({energy: 80000});
    delete hub._whBagTick;
    delete pad._whBagTick;
    delete Memory._boostHold;
    Game.time += 1;
    const lack = plan.noteMissingBoost('E37S12', 'E37S16', 'no heal boost in E37S16', 4);
    assert(lack === 'lack', 'no empire heal boost is a real miss, got ' + lack);
    assert(!Memory._boostHold, 'a real miss does not arm a hold');
    op.bodyFails = 20;
    op.tick = Game.time;
    assert(gate.siegeAbortReason(op, Game.time, 'E37S12') === 'body',
        'empire-wide absence still aborts on the body count');

    hub.terminal.store = store({XLHO2: 5968, energy: 20000});
    hub.storage.store = store({XLHO2: 445, energy: 80000});
    delete hub._whBagTick;
    Memory._boostHold = {
        room: 'E37S16', dest: 'E37S12', tick: Game.time,
        since: Game.time - plan.HOLD_TICKS, need: {XLHO2: 2000},
    };
    op.bodyFails = 0;
    op.tick = Game.time;
    const timed = plan.noteMissingBoost('E37S12', 'E37S16', 'no heal boost in E37S16', 4);
    assert(timed === 'timeout', 'an aged hold is a timeout, got ' + timed);
    assert(plan.boostWaitState('E37S12', Game.time) === 'timeout', 'the abort gate sees the timeout');
    assert(gate.siegeAbortReason(op, Game.time, 'E37S12') === 'body',
        'the hold times out even when the empire still has the boost and failN is 0');

    pad.storage.store = store({XLHO2: 2000});
    delete pad._whBagTick;
    assert(plan.boostWaitState('E37S12', Game.time) === '',
        'a pad that received the wave is not a timeout');
}

// --- model-driven boost tier ------------------------------------------------

function testUnboostedTier() {
    Game.time = 9500;
    const base = {healParts: 20, bodies: 1};
    const op = {type: 'roomDenial', assignedRoom: 'E37S16', tick: Game.time};
    Memory.targetRooms = {E37S12: op};
    Memory._siegeQueueWhy = {};
    delete Memory._boostHold;

    // One tower, planned work-tile dump 180: unboosted heal covers it.
    const light = plan.assignSiegeBoosts(op, {towers: 1, name: 'E37S12'}, 'E37S12',
        ['tough', 'heal'], ['ranged_attack', 'move'], Object.assign({damage: 180}, base));
    assert(light && light.tier === 'none', 'one light tower is viable unboosted, got ' + JSON.stringify(light));
    assert(op.boosts === undefined && op.optionalBoosts === undefined, 'the unboosted op has no boosts');
    assert(plan.readyToQueue('E37S12', 'ranged', 1) === true, 'an unboosted op queues with no hold');
    assert(!Memory._boostHold, 'an unboosted op does not arm a boost hold');
    assert(/unboosted/.test(Memory._siegeQueueWhy.E37S12 || ''), 'the unboosted decision is stamped');

    // Heavy dump: boosts required, minimal viable tier.
    const mid = plan.assignSiegeBoosts(op, {towers: 3, name: 'E37S12'}, 'E37S12',
        ['tough', 'heal'], ['ranged_attack', 'move'], Object.assign({damage: 600}, base));
    assert(mid.tier === 't2' && op.boostTier === 't2' && op.boosts.length === 2,
        'a mid dump requires the minimal tier, got ' + JSON.stringify(mid));
    const heavy = plan.assignSiegeBoosts(op, {towers: 6, name: 'E37S12'}, 'E37S12',
        ['tough', 'heal'], ['ranged_attack', 'move'], Object.assign({damage: 1800}, base));
    assert(heavy.tier === 't3' && op.boosts.length === 2 && op.optionalBoosts.length === 2,
        'a heavy dump requires boosts at T3, got ' + JSON.stringify(heavy));
}

function testNoBoostStockDowngrade() {
    Game.rooms = {};
    Game._byId = {};
    makeRoom('E41S23', 'core', {terminal: {energy: 20000}, storage: {energy: 80000}});
    makeRoom('E37S16', 'frontier', {terminal: {energy: 20000}, storage: {}});
    global.MY_ROOMS = ['E41S23', 'E37S16'];
    Memory._banker = {marketHub: 'E41S23'};
    Game.time = 9000;
    const op = {
        type: 'roomDenial', assignedRoom: 'E37S16', tick: Game.time, boostTier: 't3',
        waves: 0, routeLosses: 0, bodyFails: 0,
    };
    Memory.targetRooms = {E37S12: op};
    Memory._siegeQueueWhy = {};
    Memory._spawnWhy = {};
    delete Memory._boostHold;

    const ready = plan.readyToQueue('E37S12', 'ranged', 4);
    assert(ready === false, 'a required tier with no stock does not queue');
    assert(op.boostDecision === 'no-boost-stock' && op.boostDecisionTick === 9000,
        'the no-stock decision is recorded with its tick, got ' + JSON.stringify(op));
    assert(Array.isArray(op.boostShort) && op.boostShort.some((s) => s.indexOf('XLHO2') === 0),
        'the short list names the missing heal boost, got ' + JSON.stringify(op.boostShort));
    assert(/no-boost-stock/.test(Memory._siegeQueueWhy.E37S12 || ''), 'the queue reason is stamped');
    assert(/no-boost-stock/.test(Memory._spawnWhy.E37S12 || ''), 'the spawn reason is stamped');

    // Still inside the bounded wait: the decision tick does not move.
    Game.time = 9010;
    assert(plan.readyToQueue('E37S12', 'ranged', 4) === false, 'the wait continues inside the bound');
    assert(op.boostDecisionTick === 9000, 'the decision tick stays fixed so the wait can expire');
    assert(plan.boostWaitState('E37S12', Game.time) === '', 'no timeout before the bound');
    assert(gate.siegeAbortReason(op, Game.time, 'E37S12') === '', 'no abort before the bound');

    // After HOLD_TICKS the existing abort gate says 'body'.
    Game.time = 9000 + plan.HOLD_TICKS;
    assert(plan.readyToQueue('E37S12', 'ranged', 4) === false, 'still not queued after the bound');
    assert(op.boostDecisionTick === 9000, 'a later call does not restart the wait');
    assert(plan.boostWaitState('E37S12', Game.time) === 'timeout', 'the bounded wait times out');
    const why = gate.siegeAbortReason(op, Game.time, 'E37S12');
    assert(why === 'body', 'the abort reason is body, got ' + why);
    assert(gate.downgradeStall(why, 'roomDenial', true) === true, 'a dest with remotes downgrades to remoteDenial');
    assert(gate.downgradeStall(why, 'roomDenial', false) === false, 'a dest with no remotes aborts through the backoff');

    // Stock arriving clears the decision.
    const pad = Game.rooms.E37S16;
    pad.storage.store = store({XLHO2: 2000, XGHO2: 1000, XKHO2: 1000, XZHO2: 1500});
    delete pad._whBagTick;
    delete pad._whBag;
    Game.time += 1;
    plan.readyToQueue('E37S12', 'ranged', 4);
    assert(op.boostDecision === undefined, 'a stocked pad clears the no-stock decision');
}

testHoldExtendsWhilePulling();
const world = testHubExportsBelowShelf();
testStorageStaging(world);
testEnergyRestock(world);
testStallWaits(world);
testMissingBoostWaits();
testUnboostedTier();
testNoBoostStockDowngrade();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('boost hold routing ok');
