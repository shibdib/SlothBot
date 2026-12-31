'use strict';
const Module = require('module');

function makePos(x, y, roomName, opts) {
    opts = opts || {};
    const pos = {
        x: x, y: y, roomName: roomName,
        getRangeTo: function (other) {
            if (!other) return 99;
            const ox = other.pos ? other.pos.x : other.x;
            const oy = other.pos ? other.pos.y : other.y;
            if (ox === undefined || oy === undefined) return 99;
            return Math.max(Math.abs(x - ox), Math.abs(y - oy));
        },
        isNearTo: function (other) { return this.getRangeTo(other) <= 1; },
        isEqualTo: function (other) { return !!(other && x === other.x && y === other.y); },
        checkForWall: function () {
            if (opts.counter) opts.counter.wall = (opts.counter.wall || 0) + 1;
            return !!opts.wall;
        },
        checkForObstacleStructure: function () { return opts.obstacle || null; },
        checkForRoad: function () { return !!opts.road; },
        checkForContainer: function () { return !!opts.container; },
        checkForRampart: function () { return null; },
        checkForCreep: function () { return opts.creep || null; },
        isExit: function () { return x === 0 || y === 0 || x === 49 || y === 49; },
        getAdjacentPosition: function (dir) {
            const d = [[0,-1],[1,-1],[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1]][dir - 1] || [0, 0];
            return makePos(x + d[0], y + d[1], roomName, opts);
        },
        lookFor: function () { return []; },
        findInRange: function () { return []; }
    };
    return pos;
}

function CreepMock() {}
global.Creep = CreepMock;
global.RoomPosition = function (x, y, roomName) { return makePos(x, y, roomName); };
global.Game = {
    time: 1000, creeps: {}, rooms: {}, structures: {}, spawns: {},
    map: {describeExits: function () { return {}; }, getRoomTerrain: function () { return {get: function () { return 0; }}; }},
    cpu: {getUsed: function () { return 0; }, limit: 20, bucket: 10000, tickLimit: 500}
};
global.Memory = {creeps: {}, rooms: {}};
global.INTEL = {};
global.ICONS = {wait23:'',wait21:'',wait19:'',wait17:'',wait13:'',wait11:'',wait7:'',wait10:'',wait3:'',wait1:'',boost:'',greenCheck:'',testFinished:''};
global.FRIENDLIES = [];
global.MY_ROOMS = [];
global.MY_ROOM_SET = new Set();
global.MY_USERNAME = 'test';
global._ = {
    sample: function (a) { return a[0]; },
    includes: function (a, v) { return !!(a && a.includes(v)); },
    size: function (o) { return o ? Object.keys(o).length : 0; },
    min: function (a) { return a[0]; }
};
global.log = {e: function () {}, a: function () {}, d: function () {}, i: function () {}};
global.RESOURCE_ENERGY = 'energy';
global.WORK = 'work'; global.MOVE = 'move'; global.CARRY = 'carry';
global.HEAL = 'heal'; global.TOUGH = 'tough'; global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack'; global.CLAIM = 'claim';
global.OK = 0; global.ERR_NOT_IN_RANGE = -9; global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_INVALID_TARGET = -7; global.ERR_RCL_NOT_ENOUGH = -14; global.ERR_TIRED = -11;
global.ERR_BUSY = -4; global.ERR_FULL = -8;
global.STRUCTURE_EXTENSION = 'extension'; global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_LINK = 'link'; global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart'; global.STRUCTURE_ROAD = 'road'; global.STRUCTURE_SPAWN = 'spawn';
global.TOP = 1; global.RIGHT = 3; global.BOTTOM = 5; global.LEFT = 7;
global.TOP_RIGHT = 2; global.BOTTOM_RIGHT = 4; global.BOTTOM_LEFT = 6; global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1; global.TERRAIN_MASK_SWAMP = 2;
global.OBSTACLE_OBJECT_TYPES = ['spawn','extension','link','constructedWall','storage','tower','observer','powerSpawn','powerBank','lab','terminal','nuker','factory','invaderCore','extractor'];
global.LOOK_CREEPS = 'creep'; global.LOOK_STRUCTURES = 'structure';
global.LOOK_CONSTRUCTION_SITES = 'constructionSite'; global.LOOK_POWER_CREEPS = 'powerCreep';
global.CREEP_LIFE_TIME = 1500;
global.resolveControllerContainer = function (room) { return room._container || null; };
const heapMap = {};
global.creepHeap = function (name) { return heapMap[name] || (heapMap[name] = {}); };
global.roomHeap = function (name) { return heapMap['room:' + name] || (heapMap['room:' + name] = {}); };

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    // Real temple policy module: it is pure, so the stub stays honest. role.upgrader.js requires it by the bare id 'temple'.
    'temple': require('../default/modules/temple.js'),
    'bodyEconomic': {
        planUpgraderNeed: function (room) { return room._planNeed || {count: 1, maxWork: 0}; },
        funnelSpendHeld: function () { return false; },
        bootstrapEconomy: function (room) { return !!room._bootstrap; },
        bootstrapExtensionSitesQueued: function () { return false; }
    },
    'bodyHelpers': {
        liveControllerLink: function (room) { return room._link || null; },
        liveControllerContainer: function (room) { return room._container || null; },
        roomCanTowWeight: function () { return false; },
        roomExpectsUpgradePad: function () { return false; }
    },
    'planUtils': {
        pickLinkUpgradeStand: function (room) { room._pickCount = (room._pickCount || 0) + 1; return room._pickedLinkStand || null; },
        pickContainerUpgradeStand: function (room) { room._pickCount = (room._pickCount || 0) + 1; return room._pickedContainerStand || null; },
        linkUpgradeStandPenalty: function () { return 0; }
    },
    'pathUtils': {
        clearShibMove: function () {}, getShibMove: function () { return null; },
        pathLeavesForSameRoomTarget: function () { return false; },
        noteExitArrival: function () { return false; },
        exitBounceActive: function () { return false; },
        pathIsSameRoomDetour: function () { return false; },
        clearTrailerTowState: function (c) { if (c.memory) { delete c.memory.towDestination; delete c.memory.towCreep; } },
        creepTravelRoom: function (c) { return (c.memory && c.memory.destination) || (c.pos && c.pos.roomName) || ''; }
    },
    'pathTow': {},
    'module.lowPower': {isOn: function () { return false; }, refresh: function () {}, parkCreep: function () { return false; }},
    'pathTraffic': {findYieldDirection: function () { return 0; }, markMoveBlocked: function () {}, isTileWalkable: function () { return true; }},
    'pathFormation': {stepInlandOffExit: function () { return false; }, isSquadCreep: function () { return false; }, isQuadCreep: function () { return false; }},
    'pathMatrix': {skInShot: function () { return false; }, skStepOut: function () { return false; }},
    'remoteMining': {civilianSkSpook: function () { return null; }, coreBlocksRoom: function () { return {block: false}; }},
    'skThreat': {skRoomThreat: function () { return {isSk: false}; }, nearestArmed: function () { return null; }},
    'spawnFlow': {
        roomCanBurnSurplus: function () { return false; }, usableEnergyState: function () { return 0; },
        roomCanAffordNukerEnergy: function () { return false; }, nukerEnergySpare: function () { return 0; },
        ENERGY_ACCRUAL_FLOOR: 0, noteNukerEnergyDeposit: function () {},
        roomHasPositiveFlow: function () { return false; }, RCL8_CONTROLLER_LINK_MIN: 600000,
        towerFillFloor: function () { return 0; }, closestTowerUnder: function () { return null; },
        lowestTowerUnder: function () { return null; }, shouldPreferControllerPad: function () { return false; },
        resolveColonyWarehouse: function () { return null; }, colonyControllerPadDump: function () { return null; },
        controllerPadNeedsHaulerFill: function () { return false; }, barrierHitsTarget: function () { return 0; }
    },
    'bodySiegeBoosts': {isOptionalSiegeBoost: function () { return false; }},
    'spawnHub': {hasLiveHubManager: function () { return false; }, stepExtensionFill: function () { return {target: null, queue: []}; }, haulerFillTargets: function () { return []; }},
    'idleReuse': {noteIdle: function () {}, expireIdle: function () {}, clearIdle: function () {}, noteRecycling: function () {}},
    'milCpu': {tickBag: function () { return {}; }, memoTick: function (bag, key, tick, fn) { return fn(); }, parkGoalKey: function () { return 'k'; }, parkEarlyExit: function () { return true; }},
    'prototype.creep.movement': {}, 'prototype.creep.work': {}, 'prototype.creep.combat': {},
    'siegeSquad': {
        squadOwnsBody: function () { return false; }, boostsPending: function () { return false; },
        squadCommitted: function () { return false; }, creepBlocksStand: function () { return false; },
        siteBlocksStand: function () { return false; }, labStand: function () { return null; },
        labPad: function () { return null; }, labClearTile: function () { return null; },
        labTechNeedsStand: function () { return false; }, boostParkRange: function () { return 2; },
        claimBudget: function () { return {amount: 0}; }, waveBoostOpen: function () { return false; },
        engineIssueBlocked: function () { return false; }, retreatLatch: function () { return false; }
    }
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (request.startsWith('.') || request.startsWith('/') || Module.builtinModules.includes(request)) {
        return origLoad.apply(this, arguments);
    }
    return {};
};

const RoleUpgrader = require('../default/roles/role.upgrader.js');
require('../default/prototypes/prototype.creep.js');

function makeRoom(name, opts) {
    opts = opts || {};
    return {
        name: name, controller: opts.controller || null,
        myCreeps: opts.myCreeps || [], creeps: [], spawns: [], extensions: [],
        constructionSites: [], sources: [], memory: {}, level: 5,
        energyAvailable: 0, energyCapacityAvailable: 0, rawEnergy: 0,
        _link: opts.link || null, _container: opts.container || null,
        _pickedContainerStand: opts.pickedContainerStand || null,
        _pickedLinkStand: opts.pickedLinkStand || null,
        _bootstrap: !!opts.bootstrap, _planNeed: opts.planNeed || null, _pickCount: 0,
        find: function () { return []; },
        lookAtArea: function () { return []; },
        getTerrain: function () { return {get: function () { return 0; }}; }
    };
}
function makeCreep(name, opts) {
    opts = opts || {};
    const creep = new CreepMock();
    creep.name = name; creep.id = 'id-' + name;
    creep.memory = opts.memory || {role: 'upgrader', other: {}};
    if (!creep.memory.other) creep.memory.other = {};
    creep.pos = opts.pos || makePos(20, 25, opts.room ? opts.room.name : 'W1N1');
    creep.room = opts.room || null;
    creep.body = opts.body || [{type: 'work', hits: 100}, {type: 'work', hits: 100}, {type: 'carry', hits: 100}];
    creep.hits = opts.hits !== undefined ? opts.hits : 1000;
    creep.hitsMax = 1000;
    creep.ticksToLive = opts.ttl !== undefined ? opts.ttl : 1000;
    creep.fatigue = 0; creep.spawning = false;
    const en = opts.energy || 0;
    creep.store = {energy: en, getFreeCapacity: function () { return 100; }, getUsedCapacity: function () { return en; }, getCapacity: function () { return 100; }};
    creep.say = function () {};
    creep.move = function () { return 0; };
    creep.upgradeController = function () { return 0; };
    creep.withdraw = function () { return 0; };
    creep.build = function () { return 0; };
    creep.harvest = function () { return 0; };
    creep.shibMove = function () { return true; };
    creep._locateCalled = 0;
    creep.locateEnergy = function () { creep._locateCalled++; return false; };
    creep.withdrawResource = function () { creep._withdrawResourceCalled = true; return false; };
    creep.tryToBoost = function () { return false; };
    creep._recycled = false; creep._suicided = false;
    creep.recycleCreep = function () { creep._recycled = true; return true; };
    creep.suicide = function () { creep._suicided = true; };
    return creep;
}
function makeRole(creep, room, link, container) {
    const role = Object.create(RoleUpgrader.prototype);
    role.creep = creep; role.room = room; role.link = link || null; role.container = container || null;
    creep.room = room;
    if (room.myCreeps.indexOf(creep) === -1) room.myCreeps.push(creep);
    return role;
}
function makeContainer(pos, energy, id) {
    return {structureType: 'container', id: id || 'cont1', pos: pos, store: {energy: energy, getFreeCapacity: function () { return 1000; }}};
}
function makeController(pos) { return {pos: pos, x: pos.x, y: pos.y, level: 5, my: true}; }

let failures = 0, passes = 0;
function assert(name, cond, detail) {
    if (cond) { passes++; console.log('PASS ' + name); }
    else { failures++; console.log('FAIL ' + name + (detail ? ' - ' + detail : '')); }
}
function test(name, fn) {
    try { fn(); } catch (e) { failures++; console.log('FAIL (exception) ' + name + ': ' + (e && e.stack || e)); }
}

test('idle holds for 0-MOVE upgrader', function () {
    Game.time = 2000;
    const room = makeRoom('W1N1', {});
    const creep = makeCreep('upgIdle1', {pos: makePos(20, 25, 'W1N1'), room: room});
    creep.memory.role = 'upgrader';
    creep.idleFor(5);
    Game.time = 2001;
    const v = creep.idle;
    assert('idle holds for 0-MOVE upgrader', v === 2005, 'got ' + v);
});
test('idle still clears for non-upgrader 0-MOVE', function () {
    Game.time = 2100;
    const room = makeRoom('W2N1', {});
    const creep = makeCreep('rhaIdle1', {pos: makePos(20, 25, 'W2N1'), room: room});
    creep.memory.role = 'remoteHarvester';
    creep.memory.destination = 'W9N9';
    creep.idleFor(5);
    Game.time = 2101;
    const v = creep.idle;
    assert('idle clears for non-upgrader', v === 0, 'got ' + v);
});
test('tow goes to picked stand not pad tile', function () {
    Game.time = 2200;
    const container = makeContainer(makePos(24, 25, 'W3N1'), 1000, 'contB');
    const picked = makePos(24, 26, 'W3N1');
    const room = makeRoom('W3N1', {controller: makeController(makePos(25, 25, 'W3N1')), pickedContainerStand: picked});
    const creep = makeCreep('upgTow1', {pos: makePos(20, 25, 'W3N1'), room: room});
    room.myCreeps = [creep];
    const role = makeRole(creep, room, null, container);
    const waiting = role.requestTowIfImmobile();
    assert('tow waiting', waiting === true);
    const dest = creep.memory.towDestination;
    assert('tow dest is picked stand', !!dest && dest.x === 24 && dest.y === 26, JSON.stringify(dest));
    assert('tow dest is not pad tile', !dest || !(dest.x === 24 && dest.y === 25));
    const picks1 = room._pickCount || 0;
    role.requestTowIfImmobile();
    Game.time = 2201;
    role.requestTowIfImmobile();
    assert('stand pick cached (no rescan per tick)', picks1 === 1 && (room._pickCount || 0) === 1, 'picks=' + room._pickCount);
});
test('atWorkStand predicate', function () {
    Game.time = 2300;
    const container = makeContainer(makePos(24, 25, 'W4N1'), 1000, 'contC');
    const room = makeRoom('W4N1', {controller: makeController(makePos(25, 25, 'W4N1'))});
    const creep1 = makeCreep('upgWork1', {pos: makePos(24, 26, 'W4N1'), room: room});
    creep1.memory.upgradeStandPos = {x: 24, y: 26, roomName: 'W4N1'};
    creep1.memory.towDestination = {x: 20, y: 20, roomName: 'W4N1'};
    const role1 = makeRole(creep1, room, null, container);
    assert('atWorkStand on remembered stand', typeof role1.atWorkStand === 'function' && role1.atWorkStand() === true);
    const w1 = role1.requestTowIfImmobile();
    assert('requestTow false at work stand', w1 === false && !creep1.memory.towDestination);
    Game.time = 2310;
    const counter = {wall: 0};
    const creep2 = makeCreep('upgWork2', {pos: makePos(24, 26, 'W4N1', {wall: true, counter: counter}), room: room});
    room._pickedContainerStand = makePos(25, 26, 'W4N1');
    const role2 = makeRole(creep2, room, null, container);
    assert('atWorkStand false on wall tile', typeof role2.atWorkStand === 'function' && role2.atWorkStand() === false);
    const w2 = role2.requestTowIfImmobile();
    assert('requestTow true on invalid tile', w2 === true);
    assert('tow to valid picked stand', !!creep2.memory.towDestination && creep2.memory.towDestination.x === 25 && creep2.memory.towDestination.y === 26, JSON.stringify(creep2.memory.towDestination));
    Game.time = 2320;
    const counter3 = {wall: 0};
    const creep3 = makeCreep('upgWork3', {pos: makePos(24, 26, 'W4N1', {counter: counter3}), room: room});
    const role3 = makeRole(creep3, room, null, container);
    if (typeof role3.atWorkStand === 'function') {
        role3.atWorkStand(); role3.atWorkStand();
        assert('atWorkStand cached within tick', counter3.wall === 1, 'wallChecks=' + counter3.wall);
        Game.time = 2321; role3.atWorkStand();
        assert('atWorkStand revalidates next tick', counter3.wall === 2, 'wallChecks=' + counter3.wall);
    } else {
        assert('atWorkStand cached within tick', false, 'method missing');
    }
});
test('mobile 0-MOVE waiting skips locateEnergy', function () {
    Game.time = 2400;
    const container = makeContainer(makePos(24, 25, 'W5N1'), 0, 'contD');
    const room = makeRoom('W5N1', {controller: makeController(makePos(25, 25, 'W5N1'))});
    const creep = makeCreep('upgMob1', {pos: makePos(24, 26, 'W5N1'), room: room});
    creep.memory.upgradeStandPos = {x: 24, y: 26, roomName: 'W5N1'};
    const role = makeRole(creep, room, null, container);
    role.mobileUpgrading();
    assert('0-MOVE dry at stand does not locateEnergy', creep._locateCalled === 0, 'calls=' + creep._locateCalled);
    assert('0-MOVE dry at stand idles', !!global.creepHeap('upgMob1').idle);
});
test('mobile with MOVE still locates energy', function () {
    Game.time = 2410;
    const room = makeRoom('W6N1', {controller: makeController(makePos(25, 25, 'W6N1'))});
    const body = [{type: 'work', hits: 100}, {type: 'work', hits: 100}, {type: 'carry', hits: 100}, {type: 'move', hits: 100}];
    const creep = makeCreep('upgMob2', {pos: makePos(20, 25, 'W6N1'), room: room, body: body});
    const role = makeRole(creep, room, null, null);
    role.mobileUpgrading();
    assert('mobile creep locates energy', creep._locateCalled >= 1, 'calls=' + creep._locateCalled);
});
test('surplus cull ignores TTL protection', function () {
    Game.time = 2500;
    const room = makeRoom('W7N1', {controller: makeController(makePos(25, 25, 'W7N1')), planNeed: {count: 0, maxWork: 8}});
    const body = [];
    for (let i = 0; i < 15; i++) body.push({type: 'work', hits: 100});
    body.push({type: 'carry', hits: 100});
    const creep = makeCreep('upgCull1', {pos: makePos(24, 26, 'W7N1'), room: room, body: body, ttl: 1000});
    room.myCreeps = [creep];
    const role = makeRole(creep, room, null, null);
    assert('protected definition', role.protectedFromCull() === true);
    const first = role.shouldRetire();
    assert('surplus grace holds first tick', first === false);
    Game.time = 2560;
    const second = role.shouldRetire();
    assert('surplus cull after grace despite protection', second === true);
});
test('pad-rebuild protection kept', function () {
    Game.time = 2600;
    const room = makeRoom('W8N1', {controller: makeController(makePos(25, 25, 'W8N1'))});
    const body = [];
    for (let i = 0; i < 15; i++) body.push({type: 'work', hits: 100});
    body.push({type: 'carry', hits: 100});
    const creep = makeCreep('upgPad1', {pos: makePos(24, 26, 'W8N1'), room: room, body: body, ttl: 1000});
    creep.memory.upgradeStandPos = {x: 24, y: 26, roomName: 'W8N1'};
    const role = makeRole(creep, room, null, null);
    role.retireForPadRebuild();
    assert('protected pad-rebuild does not recycle', !creep._recycled && !creep._suicided);
});

test('temple upgrader is never surplus-culled', function () {
    Game.time = 2700;
    const room = makeRoom('W9N1', {controller: makeController(makePos(25, 25, 'W9N1')), planNeed: {count: 0, maxWork: 8}});
    room.memory.temple = true;
    const body = [];
    for (let i = 0; i < 15; i++) body.push({type: 'work', hits: 100});
    body.push({type: 'carry', hits: 100});
    const creep = makeCreep('upgTemple1', {pos: makePos(24, 26, 'W9N1'), room: room, body: body, ttl: 1000});
    room.myCreeps = [creep];
    const role = makeRole(creep, room, null, null);
    assert('temple first tick not retired', role.shouldRetire() === false);
    Game.time = 2760;
    assert('temple not retired after surplus grace', role.shouldRetire() === false);
});
test('temple level cap holds upgrade spend', function () {
    Game.time = 2800;
    const ctrl = makeController(makePos(25, 25, 'W10N1'));
    ctrl.level = 6; ctrl.progress = 99; ctrl.progressTotal = 100;
    const room = makeRoom('W10N1', {controller: ctrl});
    room.memory.temple = true;
    const body = [];
    for (let i = 0; i < 15; i++) body.push({type: 'work', hits: 100});
    body.push({type: 'carry', hits: 100});
    const creep = makeCreep('upgTemple2', {pos: makePos(24, 26, 'W10N1'), room: room, body: body, energy: 50});
    const role = makeRole(creep, room, null, null);
    assert('temple at cap holds spend', role.spendHeldNow() === true);
    ctrl.progress = 10;
    assert('temple with headroom spends', role.spendHeldNow() === false);
});

test('temple downgrade refresh never lets a spend cross the held level', function () {
    Game.time = 2900;
    const ctrl = makeController(makePos(25, 25, 'W14N1'));
    ctrl.level = 6; ctrl.progress = 90; ctrl.progressTotal = 100;
    ctrl.ticksToDowngrade = 1000;
    const room = makeRoom('W14N1', {controller: ctrl});
    room.memory.temple = true;
    const container = makeContainer(makePos(24, 25, 'W14N1'), 0, 'contTemple3');
    const body = [];
    for (let i = 0; i < 15; i++) body.push({type: 'work', hits: 100});
    body.push({type: 'carry', hits: 100});
    const creep = makeCreep('upgTemple3', {pos: makePos(24, 26, 'W14N1'), room: room, body: body, energy: 50});
    const transfers = [];
    creep.transfer = function (target, res, amt) { transfers.push({target: target, res: res, amt: amt}); return 0; };
    const role = makeRole(creep, room, null, container);
    // 15 WORK with 50 carried would spend 15 against 10 headroom: stays held.
    assert('low downgrade timer still holds a spend at or above the headroom', role.spendHeldNow() === true);
    assert('held upgrader returns the surplus to the pad', transfers.length === 1
        && transfers[0].target === container && transfers[0].amt === 41, JSON.stringify(transfers));
    // After shedding, the carried load keeps the spend below the headroom.
    creep.store.energy = 50 - 41;
    Game.time = 2901;
    const allowed = role.spendHeldNow() === false;
    const spend = Math.min(15, creep.store.energy);
    assert('reduced load is allowed to refresh the downgrade timer', allowed);
    assert('allowed refresh spends less than the headroom', spend < ctrl.progressTotal - ctrl.progress, 'spend=' + spend);
    // Healthy timer: held at the cap and nothing is shed.
    creep.store.energy = 50;
    ctrl.ticksToDowngrade = 20000;
    Game.time = 2902;
    assert('healthy downgrade timer keeps the hold at the cap', role.spendHeldNow() === true);
    assert('healthy downgrade timer sheds nothing', transfers.length === 1, 'transfers=' + transfers.length);
});

test('isTempleRoom requires the temple flag and an owned controller', function () {
    const plain = makeRoom('W11N1', {controller: makeController(makePos(25, 25, 'W11N1'))});
    assert('room without temple flag is not a temple', stubs.temple.isTempleRoom(plain) === false);
    const flagged = makeRoom('W12N1', {controller: makeController(makePos(25, 25, 'W12N1'))});
    flagged.memory.temple = true;
    assert('flagged owned room is a temple', stubs.temple.isTempleRoom(flagged) === true);
    const unowned = makeRoom('W13N1', {controller: {pos: makePos(25, 25, 'W13N1'), level: 5, my: false}});
    unowned.memory.temple = true;
    assert('flagged unowned room is not a temple', stubs.temple.isTempleRoom(unowned) === false);
});

test('temple two upgraders in one tick cannot together cross the held level', function () {
    Game.time = 3000;
    const ctrl = makeController(makePos(25, 25, 'W15N1'));
    ctrl.level = 6; ctrl.progress = 80; ctrl.progressTotal = 100;
    const room = makeRoom('W15N1', {controller: ctrl});
    room.memory.temple = true;
    const body = [];
    for (let i = 0; i < 15; i++) body.push({type: 'work', hits: 100});
    body.push({type: 'carry', hits: 100});
    const c1 = makeCreep('upgTwoA', {pos: makePos(24, 26, 'W15N1'), room: room, body: body, energy: 50});
    const c2 = makeCreep('upgTwoB', {pos: makePos(26, 26, 'W15N1'), room: room, body: body, energy: 50});
    const r1 = makeRole(c1, room, null, null);
    const r2 = makeRole(c2, room, null, null);
    assert('first upgrader fits the headroom', r1.spendHeldNow() === false);
    assert('second upgrader is held by the reservation', r2.spendHeldNow() === true);
    assert('repeat check by the first upgrader is not double counted', r1.spendHeldNow() === false);
    Game.time = 3001;
    assert('reservation resets next tick', r2.spendHeldNow() === false);
});

test('temple upgrader with a controller container has 0 MOVE without a tow truck', function () {
    Game.time = 3100;
    const bodyEconomic = require('../default/modules/bodies/bodyEconomic.js');
    const ctrl = makeController(makePos(25, 25, 'W16N1'));
    const withPad = makeRoom('W16N1', {controller: ctrl, container: makeContainer(makePos(24, 25, 'W16N1'), 0, 'contT')});
    withPad.memory.temple = true;
    const padBody = bodyEconomic.build('upgrader', {room: withPad, energyAmount: 3500, creepInfo: {}});
    assert('temple pad upgrader keeps its WORK block', padBody.work === 20, JSON.stringify(padBody));
    assert('temple pad upgrader has 0 MOVE with no tow truck', padBody.move === 0, JSON.stringify(padBody));
    const noPad = makeRoom('W17N1', {controller: makeController(makePos(25, 25, 'W17N1'))});
    noPad.memory.temple = true;
    const walkBody = bodyEconomic.build('upgrader', {room: noPad, energyAmount: 3500, creepInfo: {}});
    assert('temple upgrader with no pad still walks', walkBody.move > 0, JSON.stringify(walkBody));
});

console.log(passes + ' passed, ' + failures + ' failed');
process.exit(failures ? 1 : 0);
