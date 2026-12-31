'use strict';
// Regression: an economy hauler in an INTEL.obstacles room must not run a
// PathFinder search with MAZE_MAXOPS for a one-room exit hop or the main search.
const assert = require('assert');
const Module = require('module');
const path = require('path');

const PATH_DIR = path.join(__dirname, '..', 'default', 'modules', 'pathFinder');
const searchedMaxOps = [];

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
    'tools.profiler': anyStub,
    pathState: {
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath() {},
        pathFlagOn() { return false; },
    },
    pathRoute: withDefaults({
        findRoute: () => ['W1N1', 'W2N1', 'W3N1'],
        exitHopTarget: (originRoom) => ({
            pos: new RoomPosition(49, 25, originRoom),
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
    map: {getRoomLinearDistance: () => 2, describeExits: () => ({})},
    getObjectById: () => null,
};
global.PathFinder = {
    search(origin, goals, opts) {
        searchedMaxOps.push(opts.maxOps);
        return {path: [], incomplete: true, ops: 0, cost: 0};
    },
};

const {shibMove} = require(path.join(PATH_DIR, 'pathMove.js'));

const creep = {
    name: 'hauler1',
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

shibMove(creep, new FakeRoomPosition(25, 25, 'W3N1'), {range: 1});

assert.ok(searchedMaxOps.length > 0, 'expected at least one PathFinder search');
for (const maxOps of searchedMaxOps) {
    assert.ok(maxOps <= 3000, `economy hauler search used maxOps ${maxOps}, expected <= 3000`);
}
console.log('pathMoveMazeOpsCap: ok', searchedMaxOps);
