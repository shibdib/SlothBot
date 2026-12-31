'use strict';
// Regression: an economy hauler in an INTEL.obstacles room must not run a
// PathFinder search with MAZE_MAXOPS for a one-room exit hop or the main search.
const assert = require('assert');
const Module = require('module');
const path = require('path');

const PATH_DIR = path.join(__dirname, '..', 'default', 'modules', 'pathFinder');
const searchedMaxOps = [];
let hopCalls = 0;

// Full standard Screeps constants (no-op when already preloaded with -r).
require('./screeps-globals.js');

// Any export this test does not care about: destructuring works, calls return undefined.
const anyStub = new Proxy({}, {get: () => () => undefined});

// Explicit overrides win; every other export is a no-op function.
function withDefaults(overrides) {
    return new Proxy(overrides, {
        get: (target, prop) => (prop in target ? target[prop] : () => undefined),
    });
}

const STUBS = {
    // shibPath is wrapped with registerFN, so it must return the function it is given.
    'tools.profiler': {registerFN: (fn) => fn},
    pathState: {
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath() {},
        pathFlagOn() { return false; },
    },
    pathRoute: withDefaults({
        findRoute: (from, to) => (from === to ? [from] : ['W1N1', 'W2N1', 'W3N1']),
        exitHopTarget: (originRoom) => ({
            pos: (hopCalls++, new RoomPosition(49, 25, originRoom)),
            goals: {pos: new RoomPosition(49, 25, originRoom), range: 0},
            exitDir: 3,
        }),
        considerPortalShortcut: () => null,
        filterAvoidedRooms: (rooms) => rooms,
        allowSameRoomDetour: () => false,
        sameRoomSearchNeedsDetour: () => false,
        sameRoomDetourRooms: () => [],
    }),
    pathFormation: {
        isSquadCreep: () => false,
        wouldEnterDest: () => false,
        posAfterMove: () => null,
        stepInlandOffExit: () => false,
        onExitTile: () => false,
    },
    pathTow: {requestTow: () => false, needsTow: () => false},
    pathTraffic: anyStub,
    pathPathCache: withDefaults({
        getPath: () => null,
        cachePath() {},
        serializePath: () => '',
    }),
    pathMatrix: withDefaults({
        getMatrix: () => null,
        roomIsSkName: () => false,
    }),
    pathField: anyStub,
    remoteMining: anyStub,
    dojoDebug: anyStub,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    if (request === 'pathUtils' || request === 'pathMove') {
        return originalLoad.call(this, path.join(PATH_DIR, request + '.js'), parent, isMain);
    }
    return originalLoad.apply(this, arguments);
};

class FakeRoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(other) {
        return Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y));
    }
    isNearTo(other) {
        return this.getRangeTo(other) <= 1;
    }
}

global.RoomPosition = FakeRoomPosition;
global.Creep = class Creep {};
global.COMBAT_ROLES = [];
global.FRIENDLIES = [];
global.INTEL = {W1N1: {obstacles: true}};
global.Memory = {creeps: {}, targetRooms: {}, auxiliaryTargets: {}};
global.Game = {
    time: 1000,
    creeps: {},
    powerCreeps: {},
    rooms: {},
    map: {
        getRoomLinearDistance: (a, b) => (a === b ? 0 : 2),
        describeExits: () => ({}),
    },
    getObjectById: () => null,
};
global.PathFinder = {
    search(origin, goals, opts) {
        searchedMaxOps.push(opts.maxOps);
        return {path: [], incomplete: true, ops: 0, cost: 0};
    },
};
// shibPath searches through the pfSearch global; route it to the recording stub.
if (typeof global.pfSearch !== 'function') {
    global.pfSearch = (...args) => global.PathFinder.search(...args);
}

const {shibMove} = require(path.join(PATH_DIR, 'pathMove.js'));

let creepSeq = 0;
function makeHauler() {
    creepSeq++;
    const creep = {
        name: 'hauler' + creepSeq,
        my: true,
        className: undefined,
        spawning: false,
        fatigue: 0,
        memory: {role: 'hauler'},
        room: {name: 'W1N1', controller: undefined, myCreeps: []},
        pos: new FakeRoomPosition(25, 25, 'W1N1'),
        store: {getUsedCapacity: () => 0},
        body: [{type: MOVE, hits: 100}],
        hasActiveBodyparts: () => true,
        getActiveBodyparts: () => 1,
        move: () => 0,
    };
    Game.creeps[creep.name] = creep;
    return creep;
}

// Run one shibMove tick for a fresh economy hauler in the obstacles room W1N1
// and return every maxOps handed to PathFinder.search.
function searchMaxOpsFor(dest) {
    Game.time += 10;
    searchedMaxOps.length = 0;
    hopCalls = 0;
    shibMove(makeHauler(), dest, {range: 1});
    return searchedMaxOps.slice();
}

// pathMove.js loads the real pathUtils; the scope-aware cap helper must be present.
const realPathUtils = require(path.join(PATH_DIR, 'pathUtils.js'));
assert.strictEqual(typeof realPathUtils.mazeOpsCapForSearch, 'function',
    'real pathUtils must export mazeOpsCapForSearch');

function checkHopSearch() {
    // The destination is two rooms away, so the creep searches to the exit tile.
    const ops = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W3N1'));
    assert.ok(hopCalls > 0, 'cross-room move must use the exit hop');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search for the hop');
    for (const maxOps of ops) {
        assert.ok(maxOps <= realPathUtils.ECON_MAZE_MAXOPS,
            `economy hauler hop search used maxOps ${maxOps}, expected <= ${realPathUtils.ECON_MAZE_MAXOPS}`);
    }
    return ops;
}

function checkMainSearch() {
    // A same-room destination in the obstacles room, no exit hop.
    const ops = searchMaxOpsFor(new FakeRoomPosition(40, 40, 'W1N1'));
    assert.strictEqual(hopCalls, 0, 'same-room move must not use the exit hop');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search for the main search');
    for (const maxOps of ops) {
        assert.ok(maxOps <= realPathUtils.ECON_MAZE_MAXOPS,
            `economy hauler main search used maxOps ${maxOps}, expected <= ${realPathUtils.ECON_MAZE_MAXOPS}`);
    }
    return ops;
}

const hopOps = checkHopSearch();
const mainOps = checkMainSearch();

console.log('pathMoveMazeOpsCap: ok', {hop: hopOps, main: mainOps});
