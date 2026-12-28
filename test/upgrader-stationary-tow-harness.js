'use strict';

const assert = require('assert');
const Module = require('module');
const path = require('path');

// Minimal Screeps globals so role.upgrader and prototype.creep load directly in Node.
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_NOT_ENOUGH_ENERGY = -6;
global.ERR_FULL = -8;
global.ERR_BUSY = -4;
global.ERR_TIRED = -11;
global.ERR_RCL_NOT_ENOUGH = -14;
global.ERR_INVALID_TARGET = -7;

global.WORK = 'work';
global.MOVE = 'move';
global.CARRY = 'carry';
global.CLAIM = 'claim';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.TOUGH = 'tough';
global.RESOURCE_ENERGY = 'energy';

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_POWER_BANK = 'powerBank';
global.STRUCTURE_CONTROLLER = 'controller';
global.STRUCTURE_INVADER_CORE = 'invaderCore';
global.OBSTACLE_OBJECT_TYPES = [
    'spawn', 'extension', 'link', 'constructedWall', 'storage', 'tower',
    'observer', 'powerSpawn', 'powerBank', 'lab', 'terminal', 'nuker',
    'factory', 'invaderCore',
];
global.LOOK_STRUCTURES = 'structure';
global.SAFE_RAMPART_HITS = 10000;
global.TERMINAL_ENERGY_BUFFER = 10000;
global.LINK_CAPACITY = 800;
global.LAB_BOOST_MINERAL = 30;
global.LAB_BOOST_ENERGY = 20;
global.CREEP_LIFE_TIME = 1500;
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';
global.MY_ROOMS = ['W1N1'];
global.INTEL = {};
global.ICONS = {wait23: 'w', wait21: 'w', wait19: 'w', wait17: 'w', wait13: 'w', wait11: 'w', wait7: 'w', wait10: 'w', wait3: 'w', wait1: 'w'};
global.CREEP_HEAP = {};
global.creepHeap = (name) => (global.CREEP_HEAP[name] || (global.CREEP_HEAP[name] = {}));
global.Game = {time: 1000, rooms: {}, creeps: {}, getObjectById: () => null};
global.Memory = {creeps: {}, rooms: {}};
global.resolveControllerContainer = (room) => (room && room._testContainer) || null;

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(target) {
        const p = target && target.pos ? target.pos : target;
        if (!p) return Infinity;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
    isNearTo(target) {
        return this.getRangeTo(target) <= 1;
    }
    isEqualTo(target) {
        const p = target && target.pos ? target.pos : target;
        return !!p && this.x === p.x && this.y === p.y && (!p.roomName || p.roomName === this.roomName);
    }
    isExit() {
        return this.x === 0 || this.x === 49 || this.y === 0 || this.y === 49;
    }
    checkForWall() { return false; }
    checkForObstacleStructure() { return false; }
    checkForCreep() { return null; }
}
global.RoomPosition = RoomPosition;
global.Creep = function Creep() {};

// Controllable counters/hooks for sibling modules.
const hooks = {
    penaltyCalls: 0,
    penaltyValue: 0,
    expectsPad: true,
    pickStandPos: null,
};

const stubs = {
    'tools.profiler': {registerClass: () => {}},
    'bodyEconomic': {
        planUpgraderNeed: () => ({count: 2, maxWork: 15}),
        funnelSpendHeld: () => false,
        bootstrapEconomy: () => false,
        bootstrapExtensionSitesQueued: () => false,
    },
    'bodyHelpers': {
        liveControllerLink: (room) => (room && room._testLink) || null,
        roomExpectsUpgradePad: () => hooks.expectsPad,
    },
    'planUtils': {
        pickLinkUpgradeStand: () => hooks.pickStandPos,
        pickContainerUpgradeStand: () => hooks.pickStandPos,
        linkUpgradeStandPenalty: () => {
            hooks.penaltyCalls++;
            return hooks.penaltyValue;
        },
    },
    'pathUtils': {
        clearShibMove: () => {},
        getShibMove: () => null,
        pathLeavesForSameRoomTarget: () => false,
        noteExitArrival: () => false,
        exitBounceActive: () => false,
        pathIsSameRoomDetour: () => false,
        clearTrailerTowState: (c) => {
            if (c && c.memory) {
                delete c.memory.towDestination;
                delete c.memory.towCreep;
            }
        },
        creepTravelRoom: () => null,
    },
    'pathTow': {runTowTruck: () => false},
    'module.lowPower': {isOn: () => false},
    'pathTraffic': {findYieldDirection: () => 0, markMoveBlocked: () => {}, isTileWalkable: () => true},
    'pathFormation': {stepInlandOffExit: () => false, isSquadCreep: () => false, isQuadCreep: () => false},
    'pathMatrix': {skInShot: () => false, skStepOut: () => false},
    'remoteMining': {},
    'skThreat': {},
    'spawnFlow': {},
    'bodySiegeBoosts': {isOptionalSiegeBoost: () => false},
    'spawnHub': {hasLiveHubManager: () => false, stepExtensionFill: () => ({}), haulerFillTargets: () => []},
    'idleReuse': {noteIdle: () => {}, expireIdle: () => {}, clearIdle: () => {}, noteRecycling: () => {}},
    'prototype.creep.movement': {},
    'prototype.creep.work': {},
    'prototype.creep.combat': {},
    'milCpu': {
        tickBag: () => ({}),
        memoTick: (b, k, t, fn) => fn(),
        parkGoalKey: () => '',
        parkEarlyExit: () => true,
    },
    'siegeSquad': {squadOwnsBody: () => false, boostsPending: () => false},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

require(path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js'));
const RoleUpgrader = require(path.join(__dirname, '..', 'default', 'roles', 'role.upgrader.js'));

function makeRoom(opts = {}) {
    const link = opts.noLink ? null : {
        id: 'link1',
        pos: new RoomPosition(20, 20, 'W1N1'),
        store: {energy: opts.linkEnergy != null ? opts.linkEnergy : 0},
    };
    const room = {
        name: 'W1N1',
        level: 8,
        controller: {level: 8, my: true, pos: new RoomPosition(20, 18, 'W1N1')},
        storage: {store: {energy: 100000}},
        memory: {},
        myCreeps: [],
        creeps: [],
        hostileCreeps: [],
        spawns: [],
        sources: [],
        constructionSites: [],
        _testLink: link,
        _testContainer: null,
    };
    return room;
}

function makeUpgrader(room, opts = {}) {
    const moveCount = opts.move || 0;
    const workCount = opts.work || 15;
    const creep = Object.create(Creep.prototype);
    creep.id = opts.id || 'upg1';
    creep.name = opts.name || 'upg_test';
    creep.room = room;
    creep.pos = new RoomPosition(opts.x != null ? opts.x : 20, opts.y != null ? opts.y : 19, room.name);
    creep.ticksToLive = opts.ttl != null ? opts.ttl : 1000;
    creep.hits = 1000;
    creep.hitsMax = 1000;
    creep.spawning = false;
    creep.fatigue = 0;
    creep.body = [];
    for (let i = 0; i < workCount; i++) creep.body.push({type: WORK, hits: 100});
    for (let i = 0; i < moveCount; i++) creep.body.push({type: MOVE, hits: 100});
    creep.store = {
        energy: opts.energy != null ? opts.energy : 0,
        getFreeCapacity: () => 50,
    };
    creep.memory = Object.assign({
        role: 'upgrader',
        colony: room.name,
        boostAttempt: true,
        other: {},
    }, opts.memory || {});

    creep._calls = {shibMove: 0, upgrade: 0, withdraw: 0, idleFor: 0, recycle: 0};
    creep.shibMove = () => { creep._calls.shibMove++; return OK; };
    creep.upgradeController = (ctrl) => {
        creep._calls.upgrade++;
        if (creep.pos.getRangeTo(ctrl) > 3) return ERR_NOT_IN_RANGE;
        if ((creep.store.energy || 0) <= 0) return ERR_NOT_ENOUGH_RESOURCES;
        return OK;
    };
    creep.withdraw = () => { creep._calls.withdraw++; return OK; };
    creep.tryToBoost = () => false;
    creep.recycleCreep = () => { creep._calls.recycle++; return true; };
    creep.say = () => {};
    const origIdleFor = Creep.prototype.idleFor;
    creep.idleFor = function (ticks) {
        creep._calls.idleFor++;
        return origIdleFor.call(this, ticks);
    };
    room.myCreeps.push(creep);
    return creep;
}

function resetCounters() {
    hooks.penaltyCalls = 0;
    hooks.penaltyValue = 0;
    hooks.expectsPad = true;
    hooks.pickStandPos = new RoomPosition(21, 19, 'W1N1');
    global.CREEP_HEAP = {};
}

// 1. Parked 0-MOVE upgrader on a dry pad stays parked without dry-fallback or penalty scans.
{
    resetCounters();
    const room = makeRoom({linkEnergy: 0});
    const creep = makeUpgrader(room, {
        move: 0,
        energy: 0,
        x: 20,
        y: 19,
        memory: {inPosition: true, upgradeStandPos: {x: 20, y: 19, roomName: 'W1N1'}},
    });
    for (let t = 0; t < 5; t++) {
        Game.time = 1001 + t;
        new RoleUpgrader(creep);
    }
    assert.strictEqual(creep.memory.inPosition, true, '0-MOVE upgrader on dry pad must stay inPosition');
    assert.strictEqual(creep.memory.other.stationary, true, '0-MOVE upgrader on dry pad must stay stationary');
    assert.strictEqual(creep.memory.other.dryFallbackUntil, undefined, '0-MOVE upgrader must not enter dryFallbackUntil');
    assert.strictEqual(creep._calls.shibMove, 0, '0-MOVE upgrader on dry pad must never call shibMove');
    assert.strictEqual(creep._calls.upgrade, 0, '0-MOVE upgrader with 0 energy on dry pad must skip upgradeController');
    assert.strictEqual(hooks.penaltyCalls, 0, 'parked 0-MOVE upgrader on dry pad must not re-run linkUpgradeStandPenalty');
}

// 2. Parked upgrader with carried energy on a dry pad stays in tryParkedUpgrade fast path.
{
    resetCounters();
    const room = makeRoom({linkEnergy: 0});
    const creep = makeUpgrader(room, {
        move: 0,
        energy: 50,
        x: 20,
        y: 19,
        memory: {inPosition: true, upgradeStandPos: {x: 20, y: 19, roomName: 'W1N1'}},
    });
    Game.time = 1101;
    new RoleUpgrader(creep);
    assert.strictEqual(creep._calls.upgrade, 1, 'parked upgrader with carried energy must still upgrade on dry pad');
    assert.strictEqual(creep._calls.withdraw, 0, 'must not call withdraw when pad is empty');
    assert.strictEqual(hooks.penaltyCalls, 0, 'must stay on tryParkedUpgrade fast path and skip linkUpgradeStandPenalty');
}

// 3. 0-MOVE upgrader on a blockingStand (penalty <= -40) never unparks or calls shibMove.
{
    resetCounters();
    hooks.penaltyValue = -50;
    const room = makeRoom({linkEnergy: 400});
    const creep = makeUpgrader(room, {
        move: 0,
        energy: 50,
        x: 20,
        y: 19,
        memory: {inPosition: false},
    });
    for (let t = 0; t < 3; t++) {
        Game.time = 1201 + t;
        new RoleUpgrader(creep);
    }
    assert.strictEqual(creep._calls.shibMove, 0, '0-MOVE upgrader on blockingStand must never call shibMove');
    assert.strictEqual(creep.memory.inPosition, true, '0-MOVE upgrader on work stand must park');
    assert.strictEqual(creep.memory.other.stationary, true, '0-MOVE upgrader on work stand must stay stationary');
    assert.strictEqual(creep._calls.upgrade, 3, '0-MOVE upgrader on work stand must keep upgrading');
}

// 4. 0-MOVE upgrader in controller range with carried energy (off pad) keeps towDestination.
{
    resetCounters();
    const room = makeRoom({linkEnergy: 400});
    const creep = makeUpgrader(room, {
        move: 0,
        energy: 50,
        x: 20,
        y: 15, // range 3 from controller (20,18), range 5 from link (20,20)
        memory: {inPosition: false},
    });
    Game.time = 1301;
    new RoleUpgrader(creep);
    assert.ok(creep.memory.towDestination, 'off-pad 0-MOVE upgrader with energy must keep towDestination');
    assert.strictEqual(creep.memory.inPosition, false, 'off-pad 0-MOVE upgrader must not lock inPosition');
    assert.strictEqual(creep._calls.shibMove, 0, 'off-pad 0-MOVE upgrader must not call shibMove');
    assert.strictEqual(creep._calls.upgrade, 1, 'off-pad 0-MOVE upgrader in range with energy should still upgrade');
}

// 5. 0-MOVE upgrader in retireForPadRebuild never calls shibMove.
{
    resetCounters();
    hooks.expectsPad = true;
    const room = makeRoom({noLink: true});
    const creep = makeUpgrader(room, {
        move: 0,
        energy: 0,
        ttl: 400, // below CULL_TTL_PROTECT so retireForPadRebuild runs
        x: 10,
        y: 10,
        memory: {inPosition: false},
    });
    Game.time = 1401;
    new RoleUpgrader(creep);
    assert.strictEqual(creep._calls.shibMove, 0, 'retireForPadRebuild must never call shibMove on 0-MOVE upgrader');
    assert.ok(creep.memory.towDestination, 'retireForPadRebuild should request tow for out-of-range 0-MOVE upgrader');
}

// 6. idleFor(5) on a 0-MOVE upgrader marks heap.idleSet immediately and readIdle holds.
{
    resetCounters();
    const room = makeRoom({linkEnergy: 400});
    const creep = makeUpgrader(room, {
        move: 0,
        energy: 0,
        x: 10,
        y: 10,
        memory: {inPosition: false},
    });
    Game.time = 1501;
    creep.idleFor(5);
    const heap = global.creepHeap(creep.name);
    assert.strictEqual(heap.idleSet, true, 'idleFor on 0-MOVE upgrader must set heap.idleSet immediately for economyIdleSkip');
    Game.time = 1502;
    assert.strictEqual(creep.idle, 1506, 'readIdle must hold idle for 0-MOVE upgrader');
}

console.log('upgrader-stationary-tow-harness: PASS');
