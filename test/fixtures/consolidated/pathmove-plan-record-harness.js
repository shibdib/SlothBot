'use strict';
// Regression: a cross-room shibMove on a live heap path replays its plan record
// (no hop or weight recompute) on the next tick. The first tick, a destination
// change, and pathPosTime >= 2 must all recompute.
const assert = require('assert');
const path = require('path');
const Module = require('module');

// Full standard Screeps constants (no hand-written partial list).
// run-as-test.js sets __dirname to test/, so this resolves test/screeps-globals.js.
require(path.join(__dirname, 'screeps-globals.js'));
assert.strictEqual(global.MOVE, 'move', 'full Screeps constants are preloaded (MOVE)');
assert.strictEqual(global.CARRY, 'carry', 'full Screeps constants are preloaded (CARRY)');
assert.strictEqual(global.RIGHT, 3, 'full Screeps constants are preloaded (RIGHT)');
assert.strictEqual(global.ERR_TIRED, -11, 'full Screeps constants are preloaded (ERR_TIRED)');

const counts = {findRoute: 0, weight: 0, pfSearch: 0};

// Real pathUtils (no top-level requires), so new exports are never missing
// from the mock. Only the counting/behavior overrides below replace it.
const realPathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

function stub(overrides) {
    return new Proxy(overrides, {
        get(target, key) {
            if (key in target) return target[key];
            return () => false;
        },
    });
}

const stubs = {
    'tools.profiler': stub({registerFN: (fn) => fn}),
    pathState: stub({
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath: () => {},
        pathFlagOn: () => false,
    }),
    pathUtils: {
        ...realPathUtils,
        clearTrailerTowState: () => {},
        tryPullSwapThrough: () => false,
        isPullSwapBlocker: () => false,
        isImmobileBlocker: () => false,
        isParkedWorkTile: () => false,
        normalizePos: (p) => {
            const q = p && p.pos ? p.pos : p;
            return q ? {x: q.x, y: q.y, roomName: q.roomName} : null;
        },
        getShibMove: (c) => c._shibMove,
        setShibMove: (c, s) => {
            c._shibMove = s;
            return s;
        },
        ensureShibMove: (c) => (c._shibMove = c._shibMove || {}),
        clearShibMove: (c) => {
            c._shibMove = undefined;
        },
        roomNeedsMazeOps: () => false,
        getMoveWeight: () => {
            counts.weight++;
        },
        inRangeSameRoom: (a, b, r) => a.roomName === b.roomName &&
            Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (r == null ? 1 : r),
    },
    pathRoute: stub({
        findRoute: () => {
            counts.findRoute++;
            return ['W1N1', 'W2N1', 'W3N1'];
        },
        filterAvoidedRooms: (rooms) => rooms,
        applySameRoomDetour: (o, t, r) => r,
        allowSameRoomDetour: () => false,
        considerPortalShortcut: () => null,
        exitHopTarget: () => null,
        estimateClaimRouteTicks: () => 0,
        sameRoomDetourRooms: () => [],
        sameRoomSearchNeedsDetour: () => false,
        SAME_ROOM_DETOUR_OPS: 100,
    }),
    pathFormation: stub({
        isSquadCreep: () => false,
        onExitTile: (p) => p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49,
    }),
    pathPathCache: stub({
        getPath: () => null,
        cachePath: () => {},
        serializePath: () => '3',
    }),
    pathMatrix: stub({roomIsSkName: () => false, getMatrix: () => null}),
    pathTow: stub({requestTow: () => false, needsTow: () => false}),
    pathTraffic: stub({findOccupyingCreep: () => null, workAnchor: () => null}),
};

function roomXY(name) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(name);
    const x = m[1] === 'W' ? -parseInt(m[2], 10) - 1 : parseInt(m[2], 10);
    const y = m[3] === 'N' ? -parseInt(m[4], 10) - 1 : parseInt(m[4], 10);
    return {x, y};
}

global.Game = {
    time: 100,
    creeps: {},
    rooms: {},
    map: {
        getRoomLinearDistance: (a, b) => {
            const p = roomXY(a);
            const q = roomXY(b);
            return Math.max(Math.abs(p.x - q.x), Math.abs(p.y - q.y));
        },
    },
};
global.INTEL = {};
global._cpuWatchHooks = true;
global.RoomPosition = class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isNearTo(o) {
        const p = o.pos || o;
        return p.roomName === this.roomName &&
            Math.max(Math.abs(p.x - this.x), Math.abs(p.y - this.y)) <= 1;
    }
};
global.Creep = class Creep {};
global.pfSearch = () => {
    counts.pfSearch++;
    return {path: [3], incomplete: false, ops: 1, cost: 1};
};

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const {shibMove} = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js'));

// The stub layers overrides over the real pathUtils, so every export
// (including mazeOpsCapForSearch) reaches pathMove.js.
assert.strictEqual(typeof stubs.pathUtils.mazeOpsCapForSearch, 'function',
    'pathUtils stub exposes real mazeOpsCapForSearch');
assert.strictEqual(stubs.pathUtils.mazeOpsCapForSearch, realPathUtils.mazeOpsCapForSearch,
    'pathUtils stub uses the real mazeOpsCapForSearch');
assert.strictEqual(stubs.pathUtils.HOP_MAXOPS, 2000, 'pathUtils stub exposes real HOP_MAXOPS');
assert.strictEqual(stubs.pathUtils.ECON_MAZE_MAXOPS, 3000, 'pathUtils stub exposes real ECON_MAZE_MAXOPS');
assert.strictEqual(stubs.pathUtils.mazeOpsCapForSearch(true, true, false, 12000), 3000,
    'stubbed economy main search in an obstacles room is capped at 3000');
assert.strictEqual(stubs.pathUtils.mazeOpsCapForSearch(true, true, true, 12000), 0,
    'stubbed economy hop search in an obstacles room is not raised');
for (const key of Object.keys(realPathUtils)) {
    assert.ok(key in stubs.pathUtils, 'pathUtils stub is missing real export ' + key);
}

function makeCreep() {
    const creep = new global.Creep();
    creep.name = 'hauler1';
    creep.id = 'id1';
    creep.memory = {role: 'hauler'};
    creep.pos = new global.RoomPosition(10, 10, 'W1N1');
    creep.room = {name: 'W1N1', portals: []};
    creep.fatigue = 0;
    creep.spawning = false;
    creep.moves = [];
    creep.getActiveBodyparts = () => [];
    creep.hasActiveBodyparts = () => false;
    creep.idleFor = () => {};
    creep.move = (dir) => {
        creep.moves.push(dir);
        return global.OK;
    };
    return creep;
}

const opts = () => ({range: 23});
const dest = () => new global.RoomPosition(25, 25, 'W3N1');

function run(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        process.exitCode = 1;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

run('live path replays plan; first tick, dest change and pathPosTime>=2 recompute', () => {
    const creep = makeCreep();
    Game.creeps = {[creep.name]: creep};

    // Tick 1: first tick runs hop and weight.
    Game.time = 100;
    shibMove(creep, dest(), opts());
    assert.strictEqual(counts.findRoute, 1, 'first tick runs hop');
    assert.strictEqual(counts.weight, 1, 'first tick computes weight');
    assert.strictEqual(creep.moves.length, 1, 'first tick moves');

    // Tick 2: same live path and destination. Plan replays.
    Game.time = 101;
    shibMove(creep, dest(), opts());
    assert.strictEqual(counts.findRoute, 1, 'live path does not re-hop');
    assert.strictEqual(counts.weight, 1, 'live path does not recompute weight');
    assert.strictEqual(creep.moves.length, 2, 'live path keeps moving');
    assert.strictEqual(creep.moves[1], 3, 'live path keeps the same step');

    // Tick 3: destination change recomputes.
    Game.time = 102;
    shibMove(creep, new global.RoomPosition(30, 30, 'W3N1'), opts());
    assert.strictEqual(counts.findRoute, 2, 'destination change re-hops');
    assert.strictEqual(counts.weight, 2, 'destination change recomputes weight');

    // Tick 4: stuck counter at 2 disables replay.
    Game.time = 103;
    creep._shibMove.pathPosTime = 2;
    shibMove(creep, new global.RoomPosition(30, 30, 'W3N1'), opts());
    assert.strictEqual(counts.weight, 3, 'stuck path recomputes weight');
    assert.strictEqual(counts.findRoute, 3, 'stuck path re-hops');
});
