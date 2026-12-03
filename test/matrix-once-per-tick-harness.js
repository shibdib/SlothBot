'use strict';
/*
 * Creep-aware live matrix is built once for N ordinary creeps in a room
 * per tick, reused for the rest, dropped on the next tick, and rebuilt
 * when pathing marks it dirty.
 * Run: node test/matrix-once-per-tick-harness.js
 */
const path = require('path');
const Module = require('module');

let failed = 0;
let passed = 0;
function assert(cond, msg) {
    if (cond) {
        passed++;
        return;
    }
    failed++;
    console.error('FAIL ' + msg);
}

const ROOM = 'W1N1';
const OTHER = 'W2N2';
const SHARED = {ignoreCreeps: false};
const counts = Object.create(null);

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn, registerClass() {}},
    pathState: {
        MATRIX_CACHE: Object.create(null),
        ROOM_BASE_MATRIX_CACHE: Object.create(null),
        notePath(field, n) {
            counts[field] = (counts[field] || 0) + (typeof n === 'number' ? n : 1);
        },
    },
    pathUtils: {
        hashStructures: () => '',
        applyLookObstaclesToMatrix() {},
        lookObstacleHash: () => '',
        creepTravelRoom: () => null,
    },
    pathTraffic: {
        isHomeRoomYieldingSquad: () => false,
        getOccupancyPaint(room) {
            return {
                walls: [],
                all: (room.allCreeps || []).map((c) => ({x: c.pos.x, y: c.pos.y, id: c.id})),
            };
        },
    },
    skThreat: {
        skRoomThreat() {
            return {isSk: false, keepers: [], lairs: [], stamp: '', guardOnSite: false};
        },
        inShot() { return false; },
        tileIsSafe() { return true; },
    },
};

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

class FakeCostMatrix {
    constructor() {
        this._bits = new Uint8Array(2500);
    }
    get(x, y) {
        return this._bits[x * 50 + y];
    }
    set(x, y, cost) {
        this._bits[x * 50 + y] = cost;
    }
    clone() {
        const c = new FakeCostMatrix();
        c._bits.set(this._bits);
        return c;
    }
    serialize() {
        return Array.from(this._bits);
    }
}

global.PathFinder = {CostMatrix: FakeCostMatrix};
global.Creep = class Creep {
    hasActiveBodyparts(type) {
        return this.body.some((p) => p.type === type && p.hits > 0);
    }
};
global.RoomPosition = class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    checkForObstacleStructure() {
        return null;
    }
    isInBunker() {
        return true;
    }
};
global.Game = {
    time: 100,
    rooms: {},
    cpu: {tickLimit: 500, getUsed: () => 0},
    map: {getRoomTerrain: () => ({get: () => 0}), describeExits: () => ({})},
    getObjectById: () => null,
};
Object.assign(global, {
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', WORK: 'work', MOVE: 'move', CARRY: 'carry',
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_RAMPART: 'rampart', STRUCTURE_ROAD: 'road',
    STRUCTURE_PORTAL: 'portal', STRUCTURE_CONTAINER: 'container',
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'constructedWall'],
    FRIENDLIES: [],
    INTEL: {},
    MY_USERNAME: 'bob',
    MY_ROOMS: [ROOM],
});

const pm = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMatrix.js'));

function resetCounts() {
    for (const k in counts) delete counts[k];
}

function makeCreep(id, x, y, roomName) {
    const c = Object.create(Creep.prototype);
    c.id = id;
    c.pos = {x: x, y: y, roomName: roomName || ROOM};
    c.memory = {};
    c.body = [{type: MOVE, hits: 100}, {type: CARRY, hits: 100}];
    c.fatigue = 0;
    c.store = {getCapacity: () => 50, getUsedCapacity: () => 0};
    return c;
}

function freshRoom(name, creeps) {
    const room = {
        name: name,
        impassibleStructures: [],
        constructionSites: [],
        structures: [],
        sources: [],
        mineral: null,
        hostileCreeps: [],
        myCreeps: [],
        allCreeps: creeps,
        controller: null,
    };
    Game.rooms[name] = room;
    return room;
}

function testNCreepsOneBuild() {
    Game.time += 1;
    resetCounts();
    const n = 8;
    const creeps = [];
    for (let i = 0; i < n; i++) creeps.push(makeCreep('c' + i, 2 + i, 2 + i));
    freshRoom(ROOM, creeps);
    for (let i = 0; i < n; i++) pm.getMatrix(ROOM, creeps[i], SHARED);
    assert(counts.matrixBuilds === 1, 'N ordinary creeps in one room build the live matrix once (got ' + counts.matrixBuilds + ')');
    assert(counts.matrixReuses === n - 1, 'the other N-1 callers reuse it (got ' + counts.matrixReuses + ')');
}

function testNextTickRebuilds() {
    Game.time += 1;
    resetCounts();
    const a = makeCreep('a', 1, 1);
    const b = makeCreep('b', 10, 10);
    freshRoom(ROOM, [a, b]);
    pm.getMatrix(ROOM, a, SHARED);
    pm.getMatrix(ROOM, b, SHARED);
    assert(counts.matrixBuilds === 1 && counts.matrixReuses === 1, 'first tick is one build plus one reuse');
    Game.time += 1;
    resetCounts();
    pm.getMatrix(ROOM, a, SHARED);
    pm.getMatrix(ROOM, b, SHARED);
    assert(counts.matrixBuilds === 1, 'the next tick rebuilds once (got ' + counts.matrixBuilds + ')');
    assert(counts.matrixReuses === 1, 'the next tick still reuses for the second creep (got ' + counts.matrixReuses + ')');
}

function testDirtyInvalidation() {
    Game.time += 1;
    resetCounts();
    const a = makeCreep('a', 1, 1);
    const b = makeCreep('b', 10, 10);
    const c = makeCreep('c', 20, 20);
    freshRoom(ROOM, [a, b, c]);
    pm.getMatrix(ROOM, a, SHARED);
    pm.getMatrix(ROOM, b, SHARED);
    assert(counts.matrixBuilds === 1, 'pre-dirty: one build');
    pm.invalidateLiveMatrix(ROOM);
    pm.getMatrix(ROOM, c, SHARED);
    pm.getMatrix(ROOM, a, SHARED);
    assert(counts.matrixBuilds === 2, 'invalidateLiveMatrix rebuilds in the same tick (got ' + counts.matrixBuilds + ')');
    assert(counts.matrixReuses === 2, 'after dirty, the second caller reuses the new matrix (got ' + counts.matrixReuses + ')');
}

function testOtherRoomSeparate() {
    Game.time += 1;
    resetCounts();
    const a = makeCreep('a', 1, 1, ROOM);
    const b = makeCreep('b', 10, 10, OTHER);
    freshRoom(ROOM, [a]);
    freshRoom(OTHER, [b]);
    pm.getMatrix(ROOM, a, SHARED);
    pm.getMatrix(OTHER, b, SHARED);
    assert(counts.matrixBuilds === 2, 'two rooms each build once (got ' + counts.matrixBuilds + ')');
    pm.invalidateLiveMatrix(ROOM);
    resetCounts();
    pm.getMatrix(ROOM, a, SHARED);
    pm.getMatrix(OTHER, b, SHARED);
    assert(counts.matrixBuilds === 1, 'dirtying one room does not rebuild the other (got ' + counts.matrixBuilds + ')');
    assert(counts.matrixReuses === 1, 'the untouched room still reuses (got ' + counts.matrixReuses + ')');
}

const tests = [
    testNCreepsOneBuild,
    testNextTickRebuilds,
    testDirtyInvalidation,
    testOtherRoomSeparate,
];
for (const t of tests) {
    try {
        t();
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ' threw: ' + ((e && e.stack) || e));
    }
}
console.log('matrix-once-per-tick: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
