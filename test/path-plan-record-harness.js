'use strict';

const Module = require('module');
const path = require('path');

let passed = 0;
let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.log('FAIL ' + msg);
        return;
    }
    passed++;
    console.log('PASS ' + msg);
}

function assertEqual(actual, expected, msg) {
    if (actual !== expected) {
        failed++;
        console.log('FAIL ' + msg + ' (expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual) + ')');
        return;
    }
    passed++;
    console.log('PASS ' + msg);
}

// Full standard Screeps constants (no hand-written partial list).
require('./screeps-globals.js');

global.Memory = {};
global.INTEL = {};
global.MY_ROOMS = [];
global.MY_USERNAME = 'me';
global.COMBAT_ROLES = [];
global.FRIENDLIES = [];
global.FRIENDLIES_SET = new Set();

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isNearTo(pos) {
        const p = pos && pos.pos ? pos.pos : pos;
        return !!p && p.roomName === this.roomName
            && Math.abs(this.x - p.x) <= 1 && Math.abs(this.y - p.y) <= 1;
    }
    getDirectionTo(pos) {
        const p = pos && pos.pos ? pos.pos : pos;
        const dx = Math.sign(p.x - this.x);
        const dy = Math.sign(p.y - this.y);
        const map = {
            '0,-1': TOP, '1,-1': TOP_RIGHT, '1,0': RIGHT, '1,1': BOTTOM_RIGHT,
            '0,1': BOTTOM, '-1,1': BOTTOM_LEFT, '-1,0': LEFT, '-1,-1': TOP_LEFT,
        };
        return map[dx + ',' + dy] || 0;
    }
    checkForBarrierStructure() {
        return this._barrier || null;
    }
}
global.RoomPosition = RoomPosition;

class Creep {}
global.Creep = Creep;

const moveStore = Object.create(null);
const counters = {
    weight: 0,
    portal: 0,
    hop: 0,
    findRoute: 0,
    pf: 0,
};
let portalPlan = null;
let lastHopExitDir = RIGHT;

function resetCounters() {
    counters.weight = 0;
    counters.portal = 0;
    counters.hop = 0;
    counters.findRoute = 0;
    counters.pf = 0;
}

const roomCoords = {W1N1: 1, W2N1: 2, W3N1: 3, W4N1: 4};
global.Game = {
    time: 100,
    rooms: {},
    creeps: {},
    map: {
        getRoomLinearDistance(a, b) {
            return Math.abs((roomCoords[a] || 0) - (roomCoords[b] || 0));
        },
        getRoomTerrain() {
            return {get: () => 0};
        },
    },
};

global.pfSearch = function () {
    counters.pf++;
    return {
        path: [
            new RoomPosition(11, 20, 'W1N1'),
            new RoomPosition(12, 20, 'W1N1'),
            new RoomPosition(13, 20, 'W1N1'),
            new RoomPosition(14, 20, 'W1N1'),
            new RoomPosition(15, 20, 'W1N1'),
        ],
        incomplete: false,
        ops: 10,
        cost: 5,
    };
};

// Real pathUtils (no top-level requires), so new exports are never missing
// from the mock. Only the counting/behavior overrides below replace it.
const realPathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn},
    pathState: {
        DEFAULT_MAXOPS: 1500,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath() {},
        pathFlagOn: () => false,
    },
    pathUtils: {
        ...realPathUtils,
        normalizePos(p) {
            if (!p) return null;
            const pos = p.pos ? p.pos : p;
            return new RoomPosition(pos.x, pos.y, pos.roomName);
        },
        clearTrailerTowState() {},
        tryPullSwapThrough: () => false,
        isPullSwapBlocker: () => false,
        isImmobileBlocker: () => false,
        isParkedWorkTile: () => false,
        getShibMove: (c) => moveStore[c.name],
        setShibMove: (c, v) => { moveStore[c.name] = v; return v; },
        ensureShibMove: (c) => {
            if (!moveStore[c.name]) moveStore[c.name] = {};
            return moveStore[c.name];
        },
        clearShibMove: (c) => { delete moveStore[c.name]; },
        roomNeedsMazeOps: () => false,
        getMoveWeight: () => { counters.weight++; },
        inRangeSameRoom(a, b, r) {
            return a.roomName === b.roomName
                && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (r ?? 1);
        },
    },
    pathTow: {
        requestTow: () => false,
        needsTow: () => false,
    },
    pathRoute: {
        findRoute(from, to) {
            counters.findRoute++;
            if (from === 'W1N1' && to === 'W3N1') return ['W1N1', 'W2N1', 'W3N1'];
            if (from === 'W2N1' && to === 'W3N1') return ['W2N1', 'W3N1'];
            if (from === 'W2N1' && to === 'W4N1') return ['W2N1', 'W3N1', 'W4N1'];
            return [from, to];
        },
        findSectorCenterRoute: () => [],
        greedyExitRooms: (a, b) => [a, b],
        deleteRoute() {},
        estimateClaimRouteTicks: () => 50,
        exitHopTarget(fromRoom, nextRoom) {
            counters.hop++;
            const pos = new RoomPosition(49, 25, fromRoom);
            return {
                pos,
                goals: [{pos, range: 0}],
                exitDir: lastHopExitDir,
            };
        },
        onExitToward(pos, dir) {
            return (dir === RIGHT && pos.x === 49)
                || (dir === LEFT && pos.x === 0)
                || (dir === TOP && pos.y === 0)
                || (dir === BOTTOM && pos.y === 49);
        },
        attachStagingAvoid() {},
        attachRemoteDenialAvoid() {},
        filterAvoidedRooms: (rooms) => rooms,
        applySameRoomDetour: (_o, _t, res) => res,
        allowSameRoomDetour: () => false,
        sameRoomDetourRooms: (r) => [r],
        sameRoomSearchNeedsDetour: () => false,
        SAME_ROOM_DETOUR_OPS: 4000,
        considerPortalShortcut() {
            counters.portal++;
            return portalPlan;
        },
    },
    pathFormation: {
        isSquadCreep: () => false,
        wouldEnterDest: () => false,
        posAfterMove(pos, dir) {
            if (dir === RIGHT && pos.x === 49) return new RoomPosition(0, pos.y, 'W2N1');
            return null;
        },
        stepInlandOffExit: () => false,
        onExitTile: (pos) => pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49,
    },
    pathPathCache: {
        getPath: () => null,
        cachePath() {},
        serializePath(origin, pfPath) {
            let out = '';
            let cur = origin;
            for (const p of pfPath) {
                const d = cur.getDirectionTo(p);
                if (d) out += String(d);
                cur = p;
            }
            return out;
        },
    },
    pathMatrix: {
        getMatrix: () => ({}),
        skAdviseStep: () => null,
        skStepOut() {},
        roomIsSkName: () => false,
    },
    pathTraffic: {
        creepWinsTraffic: () => true,
        findOccupyingCreep: () => null,
        findYieldDirection: () => 0,
        yieldOccupant: () => false,
        isBumperCandidate: () => false,
        isHomeRoomYieldingSquad: () => false,
        isIdleWaiting: () => false,
        markMoveBlocked() {},
        tryTrafficSwap: () => false,
        tryIdleSwap: () => false,
        tryStepAround: () => false,
        occupantIsLeaving: () => false,
        occupantWantsPos: () => false,
        vacatePos: () => false,
        isVacateProtected: () => false,
        workAnchor: () => null,
    },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const pathMove = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js'));

Module._load = origLoad;

// The stub layers overrides over the real pathUtils, so every export
// (including mazeOpsCapForSearch) reaches pathMove.js.
assert(typeof stubs.pathUtils.mazeOpsCapForSearch === 'function'
    && stubs.pathUtils.mazeOpsCapForSearch === realPathUtils.mazeOpsCapForSearch,
    'pathUtils stub exposes real mazeOpsCapForSearch');
assertEqual(stubs.pathUtils.HOP_MAXOPS, 2000, 'pathUtils stub exposes real HOP_MAXOPS');
assertEqual(stubs.pathUtils.ECON_MAZE_MAXOPS, 3000, 'pathUtils stub exposes real ECON_MAZE_MAXOPS');
assertEqual(realPathUtils.mazeOpsCapForSearch(true, true, false, 12000), 3000,
    'economy main search in an obstacles room is capped at 3000');
assertEqual(realPathUtils.mazeOpsCapForSearch(true, true, true, 12000), 0,
    'economy hop search in an obstacles room is not raised');

function makeCreep(name, roomName, x, y) {
    const c = Object.create(Creep.prototype);
    c.id = name;
    c.name = name;
    c.my = true;
    c.spawning = false;
    c.fatigue = 0;
    c.memory = {role: 'remoteHauler', destination: 'W3N1'};
    c.pos = new RoomPosition(x, y, roomName);
    c.room = {name: roomName, portals: [], hostileCreeps: []};
    c.moves = [];
    c.move = function (dir) { c.moves.push(dir); return OK; };
    c.idleFor = function () {};
    c.hasActiveBodyparts = function (part) { return part === MOVE || part === CARRY; };
    c.getActiveBodyparts = function () { return 1; };
    c.say = function () {};
    Game.creeps[name] = c;
    Game.rooms[roomName] = c.room;
    return c;
}

// 1) First tick computes hop/portal/weight; second tick on live path skips all three.
(function testReuseSkipsRecomputation() {
    portalPlan = null;
    lastHopExitDir = RIGHT;
    global._shibPlan = Object.create(null);
    const creep = makeCreep('rh1', 'W1N1', 10, 20);
    const dest = new RoomPosition(25, 25, 'W3N1');

    Game.time = 100;
    resetCounters();
    pathMove.shibMove(creep, dest, {range: 1});
    assertEqual(counters.weight, 1, 'tick1 computes weight');
    assertEqual(counters.portal, 1, 'tick1 checks portal shortcut');
    assertEqual(counters.hop, 1, 'tick1 computes exit hop');
    assertEqual(counters.pf, 1, 'tick1 runs PathFinder');
    assert(!!global._shibPlan[creep.name], 'tick1 stores plan record');
    const pathAfterTick1 = moveStore[creep.name].path;
    assertEqual(pathAfterTick1, '33333', 'tick1 serialized path');

    // Advance one tile along the live path.
    Game.time = 101;
    creep.pos = new RoomPosition(11, 20, 'W1N1');
    creep.moves = [];
    resetCounters();
    pathMove.shibMove(creep, dest, {range: 1});
    assertEqual(counters.weight, 0, 'tick2 skips weight');
    assertEqual(counters.portal, 0, 'tick2 skips portal shortcut');
    assertEqual(counters.hop, 0, 'tick2 skips exit hop');
    assertEqual(counters.findRoute, 0, 'tick2 skips findRoute');
    assertEqual(counters.pf, 0, 'tick2 skips PathFinder');
    assertEqual(moveStore[creep.name].path, '3333', 'tick2 keeps live path (advanced 1 step)');
    assertEqual(creep.moves[0], RIGHT, 'tick2 moves RIGHT');

    // 2) Room change recomputes.
    Game.time = 102;
    creep.pos = new RoomPosition(1, 25, 'W2N1');
    creep.room = {name: 'W2N1', portals: [], hostileCreeps: []};
    Game.rooms.W2N1 = creep.room;
    resetCounters();
    pathMove.shibMove(creep, dest, {range: 1});
    assertEqual(counters.weight, 1, 'room change recomputes weight');
    assertEqual(counters.portal, 1, 'room change recomputes portal');
    assertEqual(counters.hop, 1, 'room change recomputes hop');

    // 3) Destination change recomputes.
    Game.time = 103;
    const dest2 = new RoomPosition(25, 25, 'W4N1');
    resetCounters();
    pathMove.shibMove(creep, dest2, {range: 1});
    assertEqual(counters.weight, 1, 'dest change recomputes weight');
    assertEqual(counters.portal, 1, 'dest change recomputes portal');
    assertEqual(counters.hop, 1, 'dest change recomputes hop');

    // 4) pathPosTime >= 2 recomputes.
    Game.time = 104;
    moveStore[creep.name].pathPosTime = 2;
    resetCounters();
    pathMove.shibMove(creep, dest2, {range: 1});
    assertEqual(counters.weight, 1, 'stuck pathPosTime>=2 recomputes weight');
    assertEqual(counters.portal, 1, 'stuck pathPosTime>=2 recomputes portal');
    assertEqual(counters.hop, 1, 'stuck pathPosTime>=2 recomputes hop');
})();

// 5) Exit tile still steps across and clears plan.
(function testExitStepAcross() {
    portalPlan = null;
    lastHopExitDir = RIGHT;
    global._shibPlan = Object.create(null);
    const creep = makeCreep('rh2', 'W1N1', 10, 20);
    const dest = new RoomPosition(25, 25, 'W3N1');

    Game.time = 200;
    pathMove.shibMove(creep, dest, {range: 1});
    assert(!!global._shibPlan[creep.name], 'exit test tick1 stored plan');

    Game.time = 201;
    creep.pos = new RoomPosition(49, 25, 'W1N1');
    creep.moves = [];
    resetCounters();
    const res = pathMove.shibMove(creep, dest, {range: 1});
    assertEqual(res, true, 'exit step returned true');
    assertEqual(counters.weight, 0, 'exit step reused plan (no weight)');
    assertEqual(counters.portal, 0, 'exit step reused plan (no portal)');
    assertEqual(counters.hop, 0, 'exit step reused plan (no hop)');
    assertEqual(creep.moves[0], RIGHT, 'exit step moved RIGHT across border');
    assert(!moveStore[creep.name], 'exit step cleared shibMove state');
    assert(!global._shibPlan[creep.name], 'exit step cleared plan record');
})();

// 6) Clearing shibMove via settleWaiter / executePath / handleBarrier clears the plan record.
(function testClearPlanOnClearShibMove() {
    global._shibPlan = Object.create(null);
    const creep = makeCreep('rh3', 'W1N1', 10, 20);
    const dest = new RoomPosition(25, 25, 'W3N1');

    Game.time = 300;
    pathMove.shibMove(creep, dest, {range: 1});
    assert(!!global._shibPlan[creep.name], 'settleWaiter setup has plan');
    pathMove.settleWaiter(creep);
    assert(!global._shibPlan[creep.name], 'settleWaiter cleared plan record');

    Game.time = 301;
    pathMove.shibMove(creep, dest, {range: 1});
    assert(!!global._shibPlan[creep.name], 'executePath setup has plan');
    pathMove.executePath(creep, moveStore[creep.name], {range: 1}, creep.pos, creep.pos, creep.pos);
    assert(!global._shibPlan[creep.name], 'executePath arrival cleared plan record');

    Game.time = 302;
    pathMove.shibMove(creep, dest, {range: 1});
    assert(!!global._shibPlan[creep.name], 'handleBarrier setup has plan');
    const barrierPos = new RoomPosition(11, 20, 'W1N1');
    barrierPos._barrier = {id: 'wall1'};
    pathMove.handleBarrier(creep, barrierPos, {});
    assert(!global._shibPlan[creep.name], 'handleBarrier cleared plan record');
})();

// 7) Pending portalShortcut does not store a reusable plan record.
(function testPortalShortcutDoesNotStorePlan() {
    portalPlan = {room: 'W2N1', destRoom: 'W3N1', shard: null};
    global._shibPlan = Object.create(null);
    const creep = makeCreep('rh4', 'W1N1', 10, 20);
    const dest = new RoomPosition(25, 25, 'W3N1');

    Game.time = 400;
    pathMove.shibMove(creep, dest, {range: 1});
    assert(!!(moveStore[creep.name] && moveStore[creep.name].portalShortcut), 'portal shortcut set');
    assert(!global._shibPlan[creep.name], 'pending portal shortcut does not store plan record');
    portalPlan = null;
})();

console.log(`path-plan-record-harness: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

// ---------------------------------------------------------------------------
// Consolidated duplicate harnesses (SB-300 audit). Each original file is kept
// verbatim under test/fixtures/consolidated/ (not a gate entry itself) and run
// here as its own node process from test/, exactly as the gate ran it before,
// so every original assertion still gates.
// ---------------------------------------------------------------------------
(function runConsolidatedHarnesses() {
    const __cPath = require('path');
    const __cSpawn = require('child_process').spawnSync;
    const __cNames = ["pathmove-plan-record-harness.js","pathmove-plan-reuse-hardening-harness.js","shibmove-plan-record-harness.js","pathmove-plan-reuse-console-error-harness.js","shibmove-plan-reuse-regression-harness.js"];
    const __cPreload = __cPath.join(__dirname, 'screeps-resolve.js');
    const __cArgs = require('fs').existsSync(__cPreload) ? ['-r', __cPreload] : [];
    let __cFailed = 0;
    for (const __cName of __cNames) {
        const __cFile = __cPath.join(__dirname, 'fixtures', 'consolidated', __cName);
        const __cRunner = __cPath.join(__dirname, 'fixtures', 'consolidated', 'run-as-test.js');
        const __cRes = __cSpawn(process.execPath, __cArgs.concat([__cRunner, __cFile, __cName]), {
            cwd: __cPath.join(__dirname, '..'), encoding: 'utf8', timeout: 55000,
        });
        const __cOut = String(__cRes.stdout || '') + String(__cRes.stderr || '');
        if (__cOut.trim()) console.log(__cOut.replace(/\s+$/, ''));
        if (__cRes.status === 0 && !__cRes.error) {
            console.log('PASS consolidated ' + __cName);
        } else {
            __cFailed++;
            console.log('FAIL consolidated ' + __cName + ' (status ' + __cRes.status + (__cRes.error ? ', ' + __cRes.error.message : '') + ')');
        }
    }
    if (__cFailed) process.exitCode = 1;
    else console.log('consolidated harnesses ok (' + __cNames.length + ')');
})();
