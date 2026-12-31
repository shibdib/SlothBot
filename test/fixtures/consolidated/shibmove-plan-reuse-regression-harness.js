const path = require('path');
const Module = require('module');

// Full standard Screeps constants (no hand-written partial list).
require(path.join(__dirname, 'screeps-globals.js'));
require('assert').strictEqual(global.MOVE, 'move', 'full Screeps constants are preloaded (MOVE)');
require('assert').strictEqual(global.RIGHT, 3, 'full Screeps constants are preloaded (RIGHT)');

// Real pathUtils (no top-level requires), so new exports are never missing
// from the mock. Only the counting/behavior overrides below replace it.
const realPathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

const counters = {findRoute: 0, exitHopTarget: 0, considerPortalShortcut: 0, getMoveWeight: 0, pfSearch: 0, getPath: 0};
function resetCounters() { for (const k in counters) counters[k] = 0; }
const heap = new Map();

class RoomPosition {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    isNearTo(other) {
        const o = other && other.pos ? other.pos : other;
        return !!o && this.roomName === o.roomName && Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y)) <= 1;
    }
    getDirectionTo(other) {
        const o = other && other.pos ? other.pos : other;
        if (!o || this.roomName !== o.roomName) return 0;
        const dx = Math.sign(o.x - this.x);
        const dy = Math.sign(o.y - this.y);
        const table = [[0,-1],[1,-1],[1,0],[1,1],[0,1],[-1,1],[-1,0],[-1,-1]];
        for (let i = 0; i < 8; i++) {
            if (table[i][0] === dx && table[i][1] === dy) return i + 1;
        }
        return 0;
    }
}
class Creep {}

global.RoomPosition = RoomPosition;
global.Creep = Creep;
global.ICONS = {};
global.MY_USERNAME = 'me';
global.MY_ROOMS = [];
global.COMBAT_ROLES = [];
global.FRIENDLIES = [];
global.FRIENDLIES_SET = new Set();
global.INTEL = {};
global.Memory = {};
global.log = {d: function () {}, a: function () {}, e: function () {}, w: function () {}};
global.roomLink = function (r) { return r; };
global.isSectorCenterRoomName = function () { return false; };

global.Game = {
    time: 1000,
    creeps: {},
    rooms: {},
    map: {
        getRoomLinearDistance: function (a, b) {
            if (a === b) return 0;
            if ((a === 'W1N1' && b === 'W3N1') || (a === 'W3N1' && b === 'W1N1')) return 2;
            return 1;
        },
        getRoomTerrain: function () { return null; }
    },
    cpu: {getUsed: function () { return 0; }}
};
function makeRoom(name) {
    const room = {name: name, controller: {my: true, level: 5}, hostileCreeps: [], creeps: [], portals: [], structures: [], constructionSites: []};
    global.Game.rooms[name] = room;
    return room;
}
makeRoom('W1N1');
makeRoom('W2N1');
makeRoom('W3N1');

global.pfSearch = function (origin, goals, opts) {
    counters.pfSearch++;
    return {
        incomplete: false,
        path: [new RoomPosition(11, 10, origin.roomName), new RoomPosition(12, 10, origin.roomName), new RoomPosition(13, 10, origin.roomName)],
        cost: 3,
        ops: 10
    };
};

const stubs = {
    'tools.profiler': {registerFN: function (fn) { return fn; }, registerClass: function () {}},
    pathState: {
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath: function () {},
        pathFlagOn: function () { return false; }
    },
    pathUtils: {
        ...realPathUtils,
        normalizePos: function (p) {
            if (!p) return null;
            if (p.pos) return p.pos;
            if (typeof p.x === 'number' && typeof p.y === 'number') return p;
            return null;
        },
        clearTrailerTowState: function () {},
        tryPullSwapThrough: function () { return false; },
        isPullSwapBlocker: function () { return false; },
        isImmobileBlocker: function () { return false; },
        isParkedWorkTile: function () { return false; },
        getShibMove: function (creep) { return heap.get(creep.name); },
        setShibMove: function (creep, obj) { heap.set(creep.name, obj); return obj; },
        ensureShibMove: function (creep) {
            let s = heap.get(creep.name);
            if (!s) { s = {}; heap.set(creep.name, s); }
            return s;
        },
        clearShibMove: function (creep) { heap.delete(creep.name); },
        roomNeedsMazeOps: function () { return false; },
        getMoveWeight: function () { counters.getMoveWeight++; return 1; },
        inRangeSameRoom: function (origin, target, range) {
            if (!origin || !target) return false;
            const t = target.pos ? target.pos : target;
            if (origin.roomName !== t.roomName) return false;
            const r = range == null ? 1 : range;
            return Math.max(Math.abs(origin.x - t.x), Math.abs(origin.y - t.y)) <= r;
        }
    },
    pathTow: {
        requestTow: function () { return false; },
        needsTow: function () { return false; }
    },
    pathRoute: {
        findRoute: function (from, to) { counters.findRoute++; return from === to ? [from] : [from, to]; },
        findSectorCenterRoute: function (from, to) { counters.findRoute++; return from === to ? [from] : [from, to]; },
        greedyExitRooms: function (from, to) { return from === to ? [from] : [from, to]; },
        deleteRoute: function () {},
        estimateClaimRouteTicks: function (hops) { return hops * 50; },
        exitHopTarget: function (fromRoom) {
            counters.exitHopTarget++;
            const pos = new RoomPosition(49, 10, fromRoom);
            return {pos: pos, goals: [{pos: pos, range: 0}], exitDir: 3};
        },
        onExitToward: function (origin, dir) {
            return (origin.x === 49 && dir === 3) || (origin.x === 0 && dir === 7) || (origin.y === 49 && dir === 5) || (origin.y === 0 && dir === 1);
        },
        attachStagingAvoid: function () {},
        attachRemoteDenialAvoid: function () {},
        filterAvoidedRooms: function (rooms) { return rooms; },
        applySameRoomDetour: function (origin, target, result) { return result; },
        allowSameRoomDetour: function () { return false; },
        sameRoomDetourRooms: function () { return []; },
        sameRoomSearchNeedsDetour: function () { return false; },
        SAME_ROOM_DETOUR_OPS: 4000,
        considerPortalShortcut: function () { counters.considerPortalShortcut++; return null; }
    },
    pathFormation: {
        isSquadCreep: function () { return false; },
        wouldEnterDest: function () { return false; },
        posAfterMove: function (pos, dir) {
            const dx = [0,0,1,1,1,0,-1,-1,-1][dir] || 0;
            const dy = [0,-1,-1,0,1,1,1,0,-1][dir] || 0;
            const x = pos.x + dx;
            const y = pos.y + dy;
            if (x < 0 || x > 49 || y < 0 || y > 49) {
                return {x: Math.max(0, Math.min(49, x)), y: Math.max(0, Math.min(49, y)), roomName: pos.roomName};
            }
            return new RoomPosition(x, y, pos.roomName);
        },
        stepInlandOffExit: function () { return false; },
        onExitTile: function (pos) { return !!pos && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49); }
    },
    pathPathCache: {
        getPath: function () { counters.getPath++; return null; },
        cachePath: function () {},
        serializePath: function (pos, p) {
            if (!p || !p.length) return '';
            return p.map(function () { return '3'; }).join('');
        }
    },
    pathMatrix: {
        getMatrix: function () { return null; },
        skAdviseStep: function () { return null; },
        skStepOut: function () {},
        roomIsSkName: function () { return false; }
    },
    pathTraffic: {
        creepWinsTraffic: function () { return false; },
        findOccupyingCreep: function () { return null; },
        findYieldDirection: function () { return 0; },
        yieldOccupant: function () { return false; },
        isBumperCandidate: function () { return false; },
        isHomeRoomYieldingSquad: function () { return false; },
        isIdleWaiting: function () { return false; },
        markMoveBlocked: function (creep) { if (creep && creep.memory) creep.memory.moveBlocked = global.Game.time; },
        tryTrafficSwap: function () { return false; },
        tryIdleSwap: function () { return false; },
        tryStepAround: function () { return false; },
        occupantIsLeaving: function () { return false; },
        occupantWantsPos: function () { return false; },
        vacatePos: function () { return false; },
        isVacateProtected: function () { return false; },
        workAnchor: function () { return null; }
    }
};

// The stub must expose every real pathUtils export (including
// mazeOpsCapForSearch), so exports added later are never missing.
{
    const assert = require('assert');
    assert.strictEqual(stubs.pathUtils.mazeOpsCapForSearch, realPathUtils.mazeOpsCapForSearch,
        'pathUtils stub uses the real mazeOpsCapForSearch');
    assert.strictEqual(typeof stubs.pathUtils.mazeOpsCapForSearch, 'function',
        'pathUtils stub exposes mazeOpsCapForSearch as a function');
    assert.strictEqual(stubs.pathUtils.HOP_MAXOPS, realPathUtils.HOP_MAXOPS,
        'pathUtils stub uses the real HOP_MAXOPS');
    assert.strictEqual(stubs.pathUtils.ECON_MAZE_MAXOPS, realPathUtils.ECON_MAZE_MAXOPS,
        'pathUtils stub uses the real ECON_MAZE_MAXOPS');
    for (const key of Object.keys(realPathUtils)) {
        assert.ok(key in stubs.pathUtils, 'pathUtils stub is missing real export ' + key);
    }
}

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

const pathMovePath = require.resolve(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js'));
delete require.cache[pathMovePath];
const pathMove = require(pathMovePath);
const shibMove = pathMove.shibMove;

let failures = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failures++;
        console.error('FAIL ' + msg);
    }
}
function hopCalls() { return counters.findRoute + counters.exitHopTarget; }
function resetWorld() {
    resetCounters();
    heap.clear();
    global._shibPlan = Object.create(null);
    global._pfFail = Object.create(null);
    global._pfSkipWork = Object.create(null);
    global.Game.creeps = {};
    global.Game.time = 1000;
    global.INTEL = {};
    for (const name in global.Game.rooms) {
        global.Game.rooms[name].controller = {my: true, level: 5};
    }
}
let creepSeq = 0;
function makeCreep(roomName, x, y) {
    creepSeq++;
    const name = 'testHauler' + creepSeq;
    const creep = new Creep();
    creep.name = name;
    creep.id = name + '_id';
    creep.room = global.Game.rooms[roomName];
    creep.pos = new RoomPosition(x, y, roomName);
    creep.memory = {role: 'hauler'};
    creep.fatigue = 0;
    creep.spawning = false;
    creep.moves = [];
    creep.move = function (dir) { this.moves.push(dir); return global.OK; };
    creep.hasActiveBodyparts = function (type) { return type === global.MOVE; };
    creep.getActiveBodyparts = function (type) { return type === global.MOVE ? 2 : 0; };
    creep.idleFor = function (n) { this.idled = n; };
    creep.say = function () {};
    global.Game.creeps[name] = creep;
    return creep;
}
function moveCreepTo(creep, roomName, x, y) {
    creep.room = global.Game.rooms[roomName];
    creep.pos = new RoomPosition(x, y, roomName);
}

function scenarioSecondTickReusesPlan() {
    resetWorld();
    const creep = makeCreep('W1N1', 10, 10);
    global.Game.time = 1000;
    shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    check(hopCalls() > 0, 'first tick runs hop logic');
    check(counters.considerPortalShortcut > 0, 'first tick runs portal logic');
    check(counters.getMoveWeight > 0, 'first tick runs getMoveWeight');
    const state1 = heap.get(creep.name);
    check(!!(state1 && state1.path && state1.path.length), 'first tick creates a live heap path');
    check(creep.moves.length > 0, 'first tick issues a move along the path');
    resetCounters();
    global.Game.time = 1001;
    moveCreepTo(creep, 'W1N1', 11, 10);
    delete creep._shibMovedTick;
    shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    check(hopCalls() === 0, 'second tick on live path skips hop recomputation');
    check(counters.considerPortalShortcut === 0, 'second tick on live path skips portal recomputation');
    check(counters.getMoveWeight === 0, 'second tick on live path skips getMoveWeight');
    const state2 = heap.get(creep.name);
    check(!!(state2 && state2.path && state2.path.length), 'second tick keeps the same live path');
}

function scenarioDestinationChangeRecomputes() {
    resetWorld();
    const creep = makeCreep('W1N1', 10, 10);
    global.Game.time = 2000;
    shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    resetCounters();
    global.Game.time = 2001;
    moveCreepTo(creep, 'W1N1', 11, 10);
    delete creep._shibMovedTick;
    shibMove(creep, new RoomPosition(30, 25, 'W2N1'), {range: 1});
    check(hopCalls() > 0 || counters.getMoveWeight > 0, 'destination change recomputes hop/weight');
}

function scenarioRoomChangeRecomputes() {
    resetWorld();
    const creep = makeCreep('W1N1', 10, 10);
    global.Game.time = 3000;
    shibMove(creep, new RoomPosition(25, 25, 'W3N1'), {range: 1});
    resetCounters();
    global.Game.time = 3001;
    moveCreepTo(creep, 'W2N1', 11, 10);
    delete creep._shibMovedTick;
    shibMove(creep, new RoomPosition(25, 25, 'W3N1'), {range: 1});
    check(hopCalls() > 0 || counters.getMoveWeight > 0, 'room change recomputes hop/weight');
}

function scenarioStuckRecomputes() {
    resetWorld();
    const creep = makeCreep('W1N1', 10, 10);
    global.Game.time = 4000;
    shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    const state = heap.get(creep.name);
    check(!!state, 'stuck scenario has heap state after first tick');
    if (state) state.pathPosTime = 2;
    resetCounters();
    global.Game.time = 4001;
    moveCreepTo(creep, 'W1N1', 11, 10);
    delete creep._shibMovedTick;
    shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    check(hopCalls() > 0 || counters.getMoveWeight > 0, 'pathPosTime >= 2 recomputes hop/weight');
}

function scenarioExitTileStepsAcross() {
    resetWorld();
    const creep = makeCreep('W1N1', 10, 10);
    global.Game.time = 5000;
    shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    resetCounters();
    creep.moves.length = 0;
    global.Game.time = 5001;
    moveCreepTo(creep, 'W1N1', 49, 10);
    delete creep._shibMovedTick;
    const r = shibMove(creep, new RoomPosition(25, 25, 'W2N1'), {range: 1});
    check(hopCalls() === 0 && counters.considerPortalShortcut === 0 && counters.getMoveWeight === 0, 'exit tile tick reuses plan (no hop/portal/weight)');
    check(r === true && creep.moves.length > 0 && creep.moves[creep.moves.length - 1] === 3, 'creep on exit tile still steps across');
}

const scenarios = [
    scenarioSecondTickReusesPlan,
    scenarioDestinationChangeRecomputes,
    scenarioRoomChangeRecomputes,
    scenarioStuckRecomputes,
    scenarioExitTileStepsAcross
];
for (const fn of scenarios) {
    try {
        fn();
    } catch (e) {
        failures++;
        console.error('FAIL ' + fn.name + ' threw: ' + (e && e.stack ? e.stack : e));
    }
}
if (failures) {
    console.error(failures + ' FAILURES');
    process.exit(1);
}
console.log('ALL PASS');
