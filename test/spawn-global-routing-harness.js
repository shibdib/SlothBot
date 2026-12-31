/*
 * Global spawn routing regression: across 26 rooms, destination entries are
 * considered once per tick by their assigned room only (not 26*N), shared
 * (no-destination) entries are considered per room, unassigned diagnostics
 * are recorded once, mid-tick deletions are not served stale copies, and
 * spawn-queue visuals make zero room.visual calls when disabled.
 * Uses the real spawnOperations module. considerGlobalEntry calls are
 * counted via its first step, bodyHelpers.roomInSpawnRecovery.
 * Run: node test/spawn-global-routing-harness.js
 */
'use strict';

const path = require('path');
const Module = require('module');
const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const HOME = 'E10S10';
const DEST = 'E20S20';
const DEST2 = 'E21S20';
const counters = {recoveryCalls: 0};

const bodyHelpersStub = {
    roomInSpawnRecovery: (room) => {
        counters.recoveryCalls++;
        return !!(room && room._recovering);
    },
    roomSpawnStarved: () => false,
    roomStorageCanFillSpawns: () => false,
    isRecoverySpawnRole: () => false,
    roomHasStableWorkingSet: () => true,
    supportOriginOk: () => true,
    eachLiveCreep: (fn) => {
        for (const k in global.Game.creeps) fn(global.Game.creeps[k]);
    },
};

const stubs = {
    'module.bodyGenerator': class {
        generateBody() { return {body: ['move'], info: {}}; }
    },
    pathRoute: {estimateClaimRouteTicks: () => 0},
    hcReadiness: {
        isLiveAuxReady: () => true,
        isRoomReadyForTier: () => true,
        getOpTier: () => 0,
        OP_TIER: {HARASS: 1, DENIAL: 2},
        roomMilitaryFlowSpare: () => 10,
        roomStockpileRatio: () => 1,
    },
    spawnFlow: {usableEnergyState: () => 3},
    bodySiegeBoosts: {isOptionalSiegeBoost: () => false},
    bodyHelpers: bodyHelpersStub,
    hcUtils: {
        scoreOriginMinLevel: () => 1,
        empireDistance: () => 1,
        empirePriority: () => 1,
    },
    'module.colonyProfile': {getColonyRole: () => 'core'},
    termKeep: {warehouseAmount: () => 999999},
    offensiveGate: {
        isShortOpRequest: () => false,
        committedAttackOrigin: () => false,
        recordShortOpWait: () => false,
        isOffensiveRequest: () => false,
        roomBlocked: () => false,
        offensiveSpawnBusy: () => 0,
        SPREAD_PENALTY: 5,
    },
    opSourceHysteresis: {
        betterSourceHoldReady: () => false,
        isMeaningfullyBetterSource: () => false,
    },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global._ = {
    defaults(obj, defs) {
        for (const k in defs) if (obj[k] === undefined) obj[k] = defs[k];
        return obj;
    },
    size(o) {
        if (!o) return 0;
        return Array.isArray(o) ? o.length : Object.keys(o).length;
    },
    capitalize(s) {
        s = String(s);
        return s.charAt(0).toUpperCase() + s.slice(1);
    },
};
global.PRIORITIES = {priority: 1, hauler: 2, secondary: 4};
global.COMBAT_ROLES = [];
global.MAX_LEVEL = 8;
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.LAB_BOOST_MINERAL = 30;
global.BOOST_USE = {};
global.TOUGH = 'tough';
global.MOVE = 'move';
global.ATTACK = 'attack';
global.HEAL = 'heal';
global.BODYPART_COST = {move: 50};
global.CONTROLLER_STRUCTURES = {spawn: [0, 1, 1, 1, 1, 1, 1, 1, 1]};
global.STRUCTURE_SPAWN = 'spawn';
global.UNIT_COST = (body) => (body || []).length * 50;
global.log = {a() {}, d() {}, e() {}};
global.roomLink = (r) => r;
global.findClosestOwnedRoom = () => HOME;
global.Memory = {
    targetRooms: {
        [DEST]: {type: 'roomDenial', assignedRoom: HOME, assignedAt: 90},
        [DEST2]: {type: 'roomDenial', assignedAt: 90},
    },
    auxiliaryTargets: {},
    _spawnWhy: {},
};
global.INTEL = {[DEST]: {towers: 0, level: 8}};
global.CREEP_QUEUES = {global: {}};
global.Game = {time: 200, creeps: {}, rooms: {}, cpu: {getUsed: () => 0}};

function makeRoom(name) {
    return {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        spawns: [],
        energyAvailable: 1000,
        energyCapacityAvailable: 10000,
        visual: {rect() {}, text() {}},
    };
}

const rooms = [];
for (let i = 0; i < 26; i++) {
    const room = makeRoom('E' + (10 + i) + 'S10');
    rooms.push(room);
    Game.rooms[room.name] = room;
}
global.MY_ROOMS = rooms.map((r) => r.name);

const spawnOps = require(path.join(ROOT, 'default/modules/spawning/spawnOperations.js'));
stubs.spawnOperations = spawnOps;
stubs.spawnCounts = {
    getCreepCount: () => 0,
    creepExpiringSoon: () => false,
    invalidateCreepCountCache: () => {},
};
stubs['prototype.creep'] = {roleNamePrefix: (role) => role};
const spawnQueue = require(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}
function keysOf(obj) {
    return Object.keys(obj || {}).sort().join(',');
}

// (A) 26 rooms, 5 assigned + 1 unassigned + 2 shared entries.
{
    Game.time = 200;
    Memory._spawnWhy = {};
    CREEP_QUEUES.global = {};
    for (let i = 0; i < 5; i++) {
        CREEP_QUEUES.global['a' + i] = {role: 'longbow', destination: DEST, operation: 'roomDenial', misc: {}};
    }
    CREEP_QUEUES.global.u0 = {role: 'longbow', destination: DEST2, operation: 'roomDenial', misc: {}};
    CREEP_QUEUES.global.s0 = {role: 'longbow', misc: {}};
    CREEP_QUEUES.global.s1 = {role: 'longbow', misc: {}};
    counters.recoveryCalls = 0;
    const results = {};
    for (const room of rooms) results[room.name] = spawnOps.collectGlobalOperations(room);
    assert(keysOf(results[HOME]) === 'a0,a1,a2,a3,a4,s0,s1',
        'assigned room gets assigned + shared entries, got ' + keysOf(results[HOME]));
    for (const room of rooms) {
        if (room.name === HOME) continue;
        assert(keysOf(results[room.name]) === 's0,s1',
            'non-assigned room ' + room.name + ' gets only shared entries, got ' + keysOf(results[room.name]));
    }
    assert(counters.recoveryCalls === 5 + 2 * 26,
        'considerGlobalEntry once per destination entry + shared per room (57), got ' + counters.recoveryCalls);
    assert(Memory._spawnWhy[DEST2] === 'assign room=none',
        'unassigned diagnostic recorded, got ' + Memory._spawnWhy[DEST2]);
    assert(Memory._spawnWhy[DEST] === undefined,
        'non-assigned rooms do not overwrite assigned diagnostic, got ' + Memory._spawnWhy[DEST]);
}

// (B) Mid-tick deletion: no stale accepted copy is served.
{
    Game.time = 210;
    Memory._spawnWhy = {};
    CREEP_QUEUES.global = {b0: {role: 'longbow', destination: DEST, operation: 'roomDenial', misc: {}}};
    counters.recoveryCalls = 0;
    const other = rooms[1];
    assert(keysOf(spawnOps.collectGlobalOperations(other)) === '', 'non-assigned room builds index, gets nothing');
    delete CREEP_QUEUES.global.b0;
    assert(keysOf(spawnOps.collectGlobalOperations(Game.rooms[HOME])) === '',
        'deleted entry is not served to assigned room from a stale index');
    assert(counters.recoveryCalls === 0, 'deleted entry is not considered, got ' + counters.recoveryCalls);
}

// (C) Mid-tick addition after the index was built is picked up.
{
    Game.time = 220;
    CREEP_QUEUES.global = {};
    counters.recoveryCalls = 0;
    spawnOps.collectGlobalOperations(rooms[1]);
    CREEP_QUEUES.global.c0 = {role: 'longbow', destination: DEST, operation: 'roomDenial', misc: {}};
    const got = spawnOps.collectGlobalOperations(Game.rooms[HOME]);
    assert(keysOf(got) === 'c0', 'mid-tick added assigned entry is considered, got ' + keysOf(got));
    assert(counters.recoveryCalls === 1, 'mid-tick entry considered once, got ' + counters.recoveryCalls);
}

// (D) Assigned room in recovery: diagnostic from that room only, once.
{
    Game.time = 230;
    Memory._spawnWhy = {};
    CREEP_QUEUES.global = {d0: {role: 'longbow', destination: DEST, operation: 'roomDenial', misc: {}}};
    counters.recoveryCalls = 0;
    Game.rooms[HOME]._recovering = true;
    const got = spawnOps.collectGlobalOperations(Game.rooms[HOME]);
    assert(keysOf(got) === '', 'recovering assigned room accepts nothing');
    assert(Memory._spawnWhy[DEST] === 'assign recovery',
        'recovery diagnostic recorded by assigned room, got ' + Memory._spawnWhy[DEST]);
    spawnOps.collectGlobalOperations(rooms[1]);
    assert(counters.recoveryCalls === 1, 'recovery entry considered once total, got ' + counters.recoveryCalls);
    assert(Memory._spawnWhy[DEST] === 'assign recovery', 'diagnostic not overwritten by other rooms');
    Game.rooms[HOME]._recovering = false;
}

// (E) Visual gating: zero room.visual calls when showSpawnQueue is off.
{
    let visualCalls = 0;
    const vizRoom = makeRoom(HOME);
    vizRoom.visual = {rect() { visualCalls++; }, text() { visualCalls++; }};
    if (typeof spawnQueue.displayQueue === 'function') {
        const queue = [{body: ['move'], role: 'longbow', remaining: 1, sortPriority: 1, operation: 'roomDenial'}];
        Memory.showSpawnQueue = false;
        spawnQueue.displayQueue(vizRoom, queue);
        assert(visualCalls === 0, 'zero visual calls when showSpawnQueue is off, got ' + visualCalls);
        Memory.showSpawnQueue = true;
        spawnQueue.displayQueue(vizRoom, queue);
        assert(visualCalls > 0, 'visuals draw when showSpawnQueue is on');
        Memory.showSpawnQueue = false;
    } else {
        console.log('SKIP visual gating: displayQueue not exported');
    }
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn-global-routing-harness ok');
