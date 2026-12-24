/*
 * G3 pathing cache correctness. No Screeps VM.
 * Run: node test/g3-pathing-harness.js
 * SB-220: loads the real pathRoute / pathMatrix modules and runs them on fixtures.
 * A CPU-budget abort must not be cached as "no route", and immobile creeps must be
 * painted on the live matrix, not baked into the cached base matrix.
 */

'use strict';

const path = require('path');
const ROOT = path.resolve(__dirname, '..');
require(path.join(__dirname, 'screeps-resolve.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

class CostMatrix {
    constructor() { this._d = new Uint8Array(2500); }
    set(x, y, v) { this._d[y * 50 + x] = v; }
    get(x, y) { return this._d[y * 50 + x]; }
    clone() { const c = new CostMatrix(); c._d = this._d.slice(); return c; }
}

Object.assign(global, {
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2, STRUCTURE_WALL: 'constructedWall', MOVE: 'move', OK: 0, ATTACK: 'attack', WORK: 'work', CARRY: 'carry', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal', CLAIM: 'claim', TOUGH: 'tough', CREEP_LIFE_TIME: 1500,
    FIND_STRUCTURES: 107, FIND_MY_CREEPS: 108, FIND_HOSTILE_CREEPS: 110, FIND_CREEPS: 101,
    LOOK_STRUCTURES: 'structure', LOOK_CREEPS: 'creep',
});
['ConstructionSite', 'Structure', 'Room', 'Creep', 'StructureSpawn', 'StructureTower', 'OwnedStructure',
    'Deposit', 'Flag', 'Mineral', 'Nuke', 'PowerCreep', 'Resource', 'RoomObject', 'RoomVisual', 'Ruin',
    'Source', 'Store', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad', 'StructureStorage',
    'StructureTerminal', 'StructureWall', 'Tombstone'].forEach((n) => { if (global[n] == null) global[n] = function () {}; });
global.Room.Terrain = function () {};
global.RoomPosition = function (x, y, r) { this.x = x; this.y = y; this.roomName = r; };
global.PathFinder = {CostMatrix, search: () => ({path: [], incomplete: false}), use() {}};
global.RawMemory = {get: () => '{}', set() {}};
global.Memory = {};
global.log = {a() {}}; global.CACHE = {ROUTE_CACHE: {}}; global.INTEL = {}; global.FRIENDLIES = []; global.roomStatus = () => 'normal';

let cpuUsed = 0;
let findRouteCalls = 0;
let abortMode = false;
global.Game = {
    time: 1000,
    creeps: {},
    rooms: {},
    cpu: {getUsed() { return cpuUsed; }, tickLimit: 500, bucket: 10000},
    map: {
        describeExits() { return {}; },
        getRoomLinearDistance() { return 3; },
        getRoomTerrain() { return {get: () => 0}; },
        getRoomStatus() { return {status: 'normal'}; },
        findRoute(from, to, opts) {
            findRouteCalls++;
            // Visit a few rooms through the callback; in abort mode each visit burns CPU.
            for (const rn of ['W1N1', 'W2N1', 'W3N1']) {
                if (abortMode) cpuUsed += 10;
                const c = opts && opts.routeCallback ? opts.routeCallback(rn, from) : 1;
                if (c === Infinity && abortMode) return -2;
            }
            if (abortMode) return -2;
            return [{exit: 3, room: 'W1N1'}, {exit: 3, room: to}];
        },
    },
};
global.INTEL = global.INTEL || {};

const route = require(path.join(ROOT, 'default/modules/pathFinder/pathRoute.js'));
const matrix = require(path.join(ROOT, 'default/modules/pathFinder/pathMatrix.js'));

// 1) Budget abort is not cached as a failed route.
abortMode = true;
cpuUsed = 0;
findRouteCalls = 0;
const aborted = route.findRoute('W0N1', 'W4N1', {useCache: true});
assert(Array.isArray(aborted) && aborted.length === 0, 'an aborted findRoute answers no route this tick');
const afterAbort = findRouteCalls;
abortMode = false;
const retried = route.findRoute('W0N1', 'W4N1', {useCache: true});
assert(findRouteCalls > afterAbort, 'after a budget abort the next findRoute searches again (abort was not cached)');
assert(Array.isArray(retried) && retried.length > 0, 'the retry finds the route');
const cachedCalls = findRouteCalls;
route.findRoute('W0N1', 'W4N1', {useCache: true});
assert(findRouteCalls === cachedCalls, 'a successful route is cached');

// routeDistance on abort answers the linear distance and writes nothing long-lived.
abortMode = true;
cpuUsed = 0;
const dAbort = route.routeDistance('W5N1', 'W8N1', {});
assert(dAbort === 3, 'routeDistance on a budget abort answers the linear distance, got ' + dAbort);
abortMode = false;
findRouteCalls = 0;
const dNext = route.routeDistance('W5N1', 'W8N1', {});
assert(findRouteCalls > 0, 'routeDistance after an abort searches again (abort was not written to the distance table)');
assert(dNext === 2, 'routeDistance after the abort returns the real route length, got ' + dNext);

// 2) Immobile creeps are painted live, not baked into the cached base matrix.
function mkCreep(id, x, y, stationary) {
    const c = new global.Creep();
    Object.assign(c, {
        id, my: true, pos: {x, y, roomName: 'W0N1'},
        memory: stationary ? {other: {stationary: true}} : {},
        store: {getCapacity: () => 0},
        hasActiveBodyparts: () => true,
    });
    return c;
}
const still = mkCreep('still', 10, 10, true);
const mover = mkCreep('mover', 20, 20, false);
const room = {
    name: 'W0N1',
    myCreeps: [still, mover], constructionSites: [], sources: [], minerals: [], structures: [], hostiles: [], creeps: [still, mover], powerCreeps: [],
    find() { return []; },
    lookForAt() { return []; },
    lookFor() { return []; },
};
global.Game.rooms.W0N1 = room;
global.Game.creeps = {still, mover};

try {
    const base = matrix.getBaseMatrix('W0N1', mover, {});
    assert(base && typeof base.get === 'function', 'getBaseMatrix returns a matrix');
    if (base && typeof base.get === 'function') {
        assert(base.get(10, 10) !== 200, 'the cached base matrix does not bake in the immobile creep, got ' + base.get(10, 10));
        const cm = base.clone ? base.clone() : base;
        matrix.addCreepsToMatrix(room, cm, mover, {ignoreCreeps: true}, false);
        assert(cm.get(10, 10) === 200, 'addCreepsToMatrix paints the immobile creep at cost 200, got ' + cm.get(10, 10));
        const stamp = matrix.paintStamp(room);
        // With no moving creeps the occupancy walls are empty, so the stamp shows the immobile paint only.\r\n        room.myCreeps = [mover]; room.creeps = [mover];\r\n        global.Game.time++;\r\n        const stampMoving = String(matrix.paintStamp(room) || '');\r\n        room.myCreeps = [still, mover]; room.creeps = [still, mover];\r\n        global.Game.time++;\r\n        const painted = stamp && (stamp.immobile || stamp.creeps || stamp);\r\n        assert(stampMoving.indexOf('10,10') < 0, 'paintStamp without the immobile creep does not list 10,10: ' + stampMoving);
        assert(String(stamp || '').indexOf('10,10') >= 0, 'paintStamp lists the immobile creep at 10,10, got ' + stamp);
    }
} catch (e) {
    assert(false, 'matrix check threw: ' + (e && e.stack));
}

if (failed) {
    console.error(failed + ' failed');
    console.error('g3-pathing-harness: FAIL');
    process.exit(1);
}
console.log('g3-pathing-harness: PASS');
process.exit(0);
