'use strict';
/*
 * Live-matrix share harness.
 * Ordinary creeps in one room with ignoreCreeps false share one painted LIVE
 * matrix per room/tick. Each requester still starts on a walkable tile and sees
 * the other creeps as obstacles. Fast fillers, SKAttackers, carry buckets and
 * tick changes keep their own matrices.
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
const SHARED = {ignoreCreeps: false};
let paintCalls = 0;
let cloneNotes = 0;

const stubs = {
    'tools.profiler': {registerFN: (fn) => fn, registerClass() {}},
    pathState: {
        MATRIX_CACHE: Object.create(null),
        ROOM_BASE_MATRIX_CACHE: Object.create(null),
        notePath(field) {
            if (field === 'matrixClones') cloneNotes++;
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
            paintCalls++;
            return {
                walls: [],
                all: room.allCreeps.map((c) => ({x: c.pos.x, y: c.pos.y, id: c.id})),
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

function nextTick() {
    Game.time += 1;
}

function makeCreep(id, x, y, opts) {
    const o = opts || {};
    const cap = o.cap == null ? 50 : o.cap;
    const c = Object.create(Creep.prototype);
    c.id = id;
    c.pos = {x: x, y: y, roomName: ROOM};
    c.memory = o.memory || {};
    c.body = [{type: MOVE, hits: 100}, {type: CARRY, hits: 100}];
    c.fatigue = 0;
    c.store = {getCapacity: () => cap, getUsedCapacity: () => 0};
    return c;
}

function freshRoom(creeps) {
    const room = {
        name: ROOM,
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
    Game.rooms[ROOM] = room;
    return room;
}

function testSharedPaintOncePerTick() {
    nextTick();
    const a = makeCreep('a', 1, 1);
    const b = makeCreep('b', 10, 10);
    const c = makeCreep('c', 20, 20);
    freshRoom([a, b, c]);
    paintCalls = 0;
    const ma = pm.getMatrix(ROOM, a, SHARED);
    const mb = pm.getMatrix(ROOM, b, SHARED);
    const mc = pm.getMatrix(ROOM, c, SHARED);
    assert(paintCalls === 1, 'three ordinary creeps in one tick paint the creep walk once (got ' + paintCalls + ')');
    assert(ma.get(1, 1) === 1, 'creep a starts on a walkable tile');
    assert(mb.get(10, 10) === 1, 'creep b starts on a walkable tile');
    assert(mc.get(20, 20) === 1, 'creep c starts on a walkable tile');
    assert(ma.get(10, 10) === 255 && ma.get(20, 20) === 255, 'creep a sees b and c as obstacles');
    assert(mb.get(1, 1) === 255 && mb.get(20, 20) === 255, 'creep b sees a and c as obstacles');
    assert(mc.get(1, 1) === 255 && mc.get(10, 10) === 255, 'creep c sees a and b as obstacles');
    assert(pm.getMatrix(ROOM, c, SHARED).get(1, 1) === 255, 'a later requester is not affected by earlier relief copies');
}

function testTickAdvanceRepaints() {
    nextTick();
    const a = makeCreep('a', 1, 1);
    const b = makeCreep('b', 10, 10);
    freshRoom([a, b]);
    paintCalls = 0;
    pm.getMatrix(ROOM, a, SHARED);
    nextTick();
    pm.getMatrix(ROOM, a, SHARED);
    assert(paintCalls === 2, 'advancing Game.time invalidates the tick cache (got ' + paintCalls + ' paints)');
}

function testCarryBucketRepaints() {
    nextTick();
    const small = makeCreep('small', 2, 2, {cap: 50});
    const big = makeCreep('big', 30, 30, {cap: 1000});
    freshRoom([small, big]);
    paintCalls = 0;
    pm.getMatrix(ROOM, small, SHARED);
    pm.getMatrix(ROOM, big, SHARED);
    assert(paintCalls === 2, 'a different carry bucket does not reuse the wrong matrix (got ' + paintCalls + ' paints)');
}

function testSkAttackerHasOwnKey() {
    nextTick();
    const a = makeCreep('a', 1, 1);
    const sk = makeCreep('sk', 5, 5, {memory: {role: 'SKAttacker'}});
    freshRoom([a, sk]);
    paintCalls = 0;
    pm.getMatrix(ROOM, a, SHARED);
    const msk = pm.getMatrix(ROOM, sk, SHARED);
    assert(paintCalls === 2, 'SKAttacker skSelf key paints its own matrix (got ' + paintCalls + ' paints)');
    assert(msk.get(1, 1) === 8, 'SKAttacker sees an ordinary creep at skSelf cost');
    assert(msk.get(5, 5) === 1, 'SKAttacker start tile stays walkable');
}

function testFastFillerKeepsOwnKey() {
    nextTick();
    const f1 = makeCreep('f1', 3, 3, {memory: {role: 'fastFiller'}});
    const f2 = makeCreep('f2', 4, 4, {memory: {role: 'fastFiller'}});
    freshRoom([f1, f2]);
    paintCalls = 0;
    const m1 = pm.getMatrix(ROOM, f1, SHARED);
    const m2 = pm.getMatrix(ROOM, f2, SHARED);
    assert(paintCalls === 2, 'fast fillers do not share one creep paint (got ' + paintCalls + ' paints)');
    assert(m1.get(3, 3) < 255, 'fast filler own tile is not blocked by its own requester');
    assert(m1.get(4, 4) === 255, 'fast filler sees the other filler as an obstacle');
    assert(m2.get(4, 4) < 255, 'second fast filler own tile is walkable');
    assert(m2.get(3, 3) === 255, 'second fast filler sees the first as an obstacle');
}

function testIgnoreCreepsUnchanged() {
    nextTick();
    const a = makeCreep('a', 1, 1);
    const b = makeCreep('b', 10, 10);
    freshRoom([a, b]);
    const ig = pm.getMatrix(ROOM, a, {ignoreCreeps: true});
    assert(ig.get(10, 10) < 255, 'ignoreCreeps true keeps other creeps unpainted');
    assert(cloneNotes >= 0, 'matrixClones counter is readable');
}

const tests = [
    testSharedPaintOncePerTick,
    testTickAdvanceRepaints,
    testCarryBucketRepaints,
    testSkAttackerHasOwnKey,
    testFastFillerKeepsOwnKey,
    testIgnoreCreepsUnchanged,
];
for (const t of tests) {
    try {
        t();
    } catch (e) {
        failed++;
        console.error('FAIL ' + t.name + ' threw: ' + ((e && e.stack) || e));
    }
}
console.log('live-matrix-share: ' + passed + ' passed, ' + failed + ' failed');
if (failed) process.exitCode = 1;
