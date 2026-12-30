'use strict';
/*
 * Regression for inv-bug-20261227-110103736: two tryFixedHaul hits in the
 * same tick on an unchanged room rescanned every structure in
 * routeStructureHash (via liveRouteHash) on every hit.
 *
 * tryFixedHaul -> liveRouteHash -> routeStructureHash(room) per room.
 * Old code: liveRouteHash had no memo, and routeStructureHash walked
 * room.structures to recount road/rampart/wall before checking its cache.
 * Fix: liveRouteHash is memoized per tick, and routeStructureHash gates
 * on roomObstacleVersion + raw structure/site counts before recounting.
 * Adding a wall on the next tick must invalidate and fall through.
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

global.OK = 0;
global.ERR_TIRED = -4;
global.ERR_BUSY = -4;
global.INTEL = {};
global.CACHE = { PATH_CACHE: {}, PATH_SUFFIX: {} };
global.Memory = {};
global.OBSTACLE_OBJECT_TYPES = ['spawn', 'extension', 'constructedWall', 'rampart'];
global.EVENT_OBJECT_DESTROYED = 2;

let hashCalls = 0;
let structIndexGets = 0;

function hashStructures(list) {
    hashCalls++;
    if (!list || !list.length) return '0';
    const parts = [];
    for (let i = 0; i < list.length; i++) {
        const s = list[i];
        parts.push(s.structureType + '@' + (s.pos ? s.pos.x + ',' + s.pos.y : '?'));
    }
    return parts.join(';');
}

const DIR_DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DIR_DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];

const stubs = {
    'tools.profiler': { registerFN: function (fn) { return fn; } },
    'pathState': { MATRIX_CACHE: {}, ROOM_BASE_MATRIX_CACHE: {}, notePath: function () {}, STATE_STUCK: 999 },
    'pathUtils': {
        hashStructures: hashStructures,
        applyLookObstaclesToMatrix: function () {},
        lookObstacleHash: function () { return ''; },
        creepTravelRoom: function () { return null; },
        getPathKey: function (from, to, w) { return from.roomName + ':' + from.x + ',' + from.y + '>' + to.roomName + ':' + to.x + ',' + to.y + '_' + w; },
        reverseDirection: function (d) { return ((d + 3) % 8) + 1; },
        getShibMove: function () { return null; },
    },
    'pathTraffic': {
        isHomeRoomYieldingSquad: function () { return false; },
        getOccupancyPaint: function () { return { walls: [], all: [] }; },
    },
    'skThreat': { skRoomThreat: function () { return null; }, inShot: function () { return false; }, tileIsSafe: function () { return true; } },
    'pathFormation': {
        directionBetween: function () { return 0; },
        exitDirectionTo: function () { return 0; },
        posAfterMove: function (pos, dir) {
            if (!pos || !DIR_DX[dir]) return null;
            return { x: pos.x + DIR_DX[dir], y: pos.y + DIR_DY[dir], roomName: pos.roomName };
        },
        onExitTile: function () { return false; },
    },
    'module.energyTracker': {},
    'remoteMining': {},
};

let pathMatrixExports = null;
let pathPathCacheExports = null;
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'pathMatrix' && pathMatrixExports) return pathMatrixExports;
    if (request === 'pathPathCache' && pathPathCacheExports) return pathPathCacheExports;
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const underlying = [];
for (let i = 0; i < 20; i++) underlying.push({ structureType: 'road', pos: { x: 1 + i, y: 1 } });
underlying.push({ structureType: 'rampart', pos: { x: 30, y: 30 } });
const structures = new Proxy(underlying, {
    get: function (target, prop, receiver) {
        if (typeof prop === 'string' && /^\d+$/.test(prop)) structIndexGets++;
        return Reflect.get(target, prop, receiver);
    },
});
const room = {
    name: 'W1N1',
    structures: structures,
    constructionSites: [],
    impassibleStructures: [],
    hostileCreeps: [],
    creeps: [],
};
global.Game = {
    time: 1000,
    cpu: { getUsed: function () { return 0; }, tickLimit: 500 },
    rooms: { W1N1: room },
    creeps: {},
};

const base = path.join(__dirname, '..', 'default', 'modules', 'pathFinder');
const pathMatrix = require(path.join(base, 'pathMatrix.js'));
pathMatrixExports = pathMatrix;
const pathPathCache = require(path.join(base, 'pathPathCache.js'));
pathPathCacheExports = pathPathCache;

// Direct routeStructureHash: second call same tick must not rescan.
const stamp1 = pathMatrix.routeStructureHash(room);
assert.ok(stamp1 && stamp1 !== '0', 'expected a route stamp');
const getsAfterFirst = structIndexGets;
assert.ok(getsAfterFirst > 0, 'first call should scan structures');
const hashAfterFirst = hashCalls;
const stamp2 = pathMatrix.routeStructureHash(room);
assert.strictEqual(stamp2, stamp1, 'unchanged room must keep stamp');
assert.strictEqual(structIndexGets, getsAfterFirst, 'second routeStructureHash in same tick rescanned structures');
assert.strictEqual(hashCalls, hashAfterFirst, 'second routeStructureHash in same tick re-hashed');

// Saved haul whose hash matches the current room.
const haulKey = 'W1N1|src1';
pathPathCache.saveHaul(haulKey, {
    path: '3',
    origin: { x: 10, y: 10, roomName: 'W1N1' },
    rooms: ['W1N1'],
    hash: 'W1N1=' + stamp1 + ';',
});

function makeCreep(name) {
    return {
        name: name,
        memory: { role: 'remoteHauler', colony: 'W1N1', other: { source: 'src1', remoteRoom: 'W2N1' } },
        pos: { x: 10, y: 10, roomName: 'W1N1' },
        spawning: false,
        fatigue: 0,
        move: function () { return global.OK; },
    };
}
const creep1 = makeCreep('hauler1');
const creep2 = makeCreep('hauler2');
global.Game.creeps = { hauler1: creep1, hauler2: creep2 };

// Count routeStructureHash calls made through liveRouteHash. Wrap before
// the first liveRouteHash call so its lazy resolver captures the wrapper.
let routeHashCalls = 0;
const origRouteStructureHash = pathMatrix.routeStructureHash;
pathMatrix.routeStructureHash = function (r) { routeHashCalls++; return origRouteStructureHash(r); };

global.Game.time = 1001;
assert.strictEqual(pathPathCache.tryFixedHaul(creep1, 'out'), true, 'first haul hit should follow saved path');
assert.strictEqual(pathPathCache.tryFixedHaul(creep2, 'out'), true, 'second haul hit should follow saved path');
assert.strictEqual(routeHashCalls, 1, 'two tryFixedHaul hits in one tick should run routeStructureHash once per room');

// Adding a wall next tick invalidates the saved haul and falls through.
const wall = { structureType: 'constructedWall', pos: { x: 5, y: 5 } };
underlying.push(wall);
room.impassibleStructures.push(wall);
global.Game.time = 1002;
assert.strictEqual(pathPathCache.tryFixedHaul(creep1, 'out'), false, 'added wall should invalidate saved haul');
assert.strictEqual(pathPathCache.loadHaul(haulKey), null, 'invalidated haul should be dropped');
assert.strictEqual(routeHashCalls, 2, 'route hash should recompute after wall added');

console.log('PASS pathMatrix-routeHash-harness');
