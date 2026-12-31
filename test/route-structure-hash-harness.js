/*
 * Regression: routeStructureHash re-hashed every road/rampart/wall on every
 * tryFixedHaul hit. Two hits on an unchanged room must run the hash body once;
 * adding a wall must invalidate the cached stamp.
 */
'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

// Globals the path modules read at load / call time.
global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.OK = 0;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_PORTAL = 'portal';
global.STRUCTURE_INVADER_CORE = 'invaderCore';
global.OBSTACLE_OBJECT_TYPES = [
    'spawn', 'extension', 'link', 'constructedWall', 'storage', 'tower', 'observer',
    'powerSpawn', 'powerBank', 'lab', 'terminal', 'nuker', 'factory', 'invaderCore',
];
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.INTEL = {};
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';
global.CACHE = {PATH_CACHE: {}, PATH_SUFFIX: {}};

let hashCalls = 0;
const fakes = {
    'tools.profiler': {registerFN: (fn) => fn, registerClass: () => {}},
    'pathState': {MATRIX_CACHE: {}, ROOM_BASE_MATRIX_CACHE: {}, notePath: () => {}, STATE_STUCK: 10},
    'pathUtils': {
        hashStructures: (list) => { hashCalls++; return 'H' + (list ? list.length : 0); },
        applyLookObstaclesToMatrix: () => {},
        lookObstacleHash: () => '',
        creepTravelRoom: () => null,
        getPathKey: () => 'k',
        reverseDirection: (d) => d,
        getShibMove: () => null,
    },
    'pathFormation': {
        directionBetween: () => 0,
        exitDirectionTo: () => 0,
        posAfterMove: () => null,
        onExitTile: () => false,
    },
    'pathTraffic': {
        isHomeRoomYieldingSquad: () => false,
        getOccupancyPaint: () => ({walls: [], all: []}),
    },
    'skThreat': {
        skRoomThreat: () => null,
        inShot: () => false,
        tileIsSafe: () => true,
    },
    'module.energyTracker': {roomEventLog: () => []},
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(fakes, request)) return fakes[request];
    return origLoad.apply(this, arguments);
};

const pathMatrix = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMatrix.js'));
require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathPathCache.js'));

function makeRoom(name) {
    return {
        name: name,
        structures: [
            {structureType: 'road', pos: {x: 10, y: 10}},
            {structureType: 'rampart', pos: {x: 11, y: 10}},
            {structureType: 'constructedWall', pos: {x: 12, y: 10}},
        ],
        constructionSites: [],
        impassibleStructures: [],
        getEventLog: () => [],
    };
}

const room = makeRoom('W1N1');
global.Game = {
    time: 100,
    cpu: {getUsed: () => 0, limit: 20, tickLimit: 500, bucket: 10000},
    rooms: {W1N1: room},
    creeps: {},
    map: {getRoomTerrain: () => ({get: () => 0})},
};

// First call builds the stamp.
const first = pathMatrix.routeStructureHash(room);
const afterFirst = hashCalls;
assert.ok(afterFirst > 0, 'first call must hash the room');

// Second call in the same tick on an unchanged room must not re-hash.
const second = pathMatrix.routeStructureHash(room);
assert.strictEqual(second, first, 'stamp must be stable');
assert.strictEqual(hashCalls, afterFirst, 'same-tick repeat must not re-hash');

// Next tick, still unchanged: the cached stamp is reused (no per-tick rescan).
global.Game.time = 101;
const third = pathMatrix.routeStructureHash(room);
assert.strictEqual(third, first, 'stamp must be stable across ticks');
assert.strictEqual(hashCalls, afterFirst, 'unchanged room must not re-hash on the next tick');

// Adding a wall invalidates the cached stamp and falls through to a rebuild.
room.structures.push({structureType: 'constructedWall', pos: {x: 13, y: 10}});
global.Game.time = 102;
const fourth = pathMatrix.routeStructureHash(room);
assert.notStrictEqual(fourth, first, 'adding a wall must change the stamp');
assert.ok(hashCalls > afterFirst, 'adding a wall must re-hash');

Module._load = origLoad;
console.log('route-structure-hash-harness: ok');
