/*
 * Node checks for the path cache suffix index and cost-matrix paint reuse.
 * No Screeps VM.
 * Run: node test/path-cache-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

function CostMatrix() {
    this._bits = new Uint8Array(2500);
}
CostMatrix.prototype.get = function (x, y) {
    return this._bits[y * 50 + x];
};
CostMatrix.prototype.set = function (x, y, cost) {
    this._bits[y * 50 + x] = cost;
    return this;
};
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._bits = new Uint8Array(this._bits);
    return copy;
};
CostMatrix.prototype.serialize = function () {
    return 'ok';
};

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.OBSTACLE_OBJECT_TYPES = ['constructedWall'];
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_BUSY = -4;
global.COMBAT_ROLES = ['attacker'];
global.CREEP_LIFE_TIME = 1500;

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;
global.PathFinder = {CostMatrix: CostMatrix, search: function () { return {path: [], incomplete: true}; }};
global.RawMemory = {};
global.Memory = {};
global.INTEL = {};
global.MY_ROOMS = [];
[
    'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'Room', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});
global.Room.Terrain = function Terrain() {};
global.Game = {
    time: 20000,
    cpu: {getUsed() { return 1; }, tickLimit: 500, limit: 292, bucket: 10000},
    map: {
        describeExits() { return {}; },
        getRoomTerrain() { return {get() { return 0; }}; },
    },
    rooms: {},
    getObjectById() { return null; },
};
global.CACHE = {PATH_CACHE: {}};

const cache = Object.create(null);
function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}
function localRequire(name) {
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathState = localRequire('pathState');
const pathCache = localRequire('pathPathCache');
const pathMatrix = localRequire('pathMatrix');
const pathTraffic = localRequire('pathTraffic');
const PATH_TICKS = pathState.PATH_TICKS;

function makeRoom(name) {
    return {
        name: name,
        structures: [],
        constructionSites: [],
        impassibleStructures: [],
        creeps: [],
        powerCreeps: [],
        myCreeps: [],
        hostileCreeps: [],
        sources: [],
        memory: {},
    };
}

function makeCreep(name, x, y, room) {
    return {
        name: name,
        id: name,
        pos: new RoomPosition(x, y, room.name),
        room: room,
        memory: {},
    };
}

function resetCache() {
    global.CACHE.PATH_CACHE = {};
    delete global.CACHE.PATH_SUFFIX;
}

function suffixCount() {
    return PATH_TICKS.tick === global.Game.time ? PATH_TICKS.suffixHits : 0;
}

function cloneCount() {
    return PATH_TICKS.tick === global.Game.time ? PATH_TICKS.matrixClones : 0;
}

function pos(x, y) {
    return new RoomPosition(x, y, 'W1N1');
}

function testSuffixCache() {
    resetCache();
    global.Game.time = 20000;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const seed = makeCreep('seed', 10, 10, room);
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});

    // 1. suffix hit from the middle of the path, miss off the path
    global.Game.time = 20001;
    const c13 = makeCreep('c13', 13, 10, room);
    const hit = pathCache.getPath(c13, c13.pos, pos(20, 10), undefined);
    check(hit === '3333333', 'a creep on the cached path reuses the suffix, got ' + hit);
    check(suffixCount() === 1, 'the suffix hit is counted, got ' + suffixCount());
    const off = makeCreep('c13b', 13, 11, room);
    check(pathCache.getPath(off, off.pos, pos(20, 10), undefined) === null,
        'a creep off the cached path misses');

    // 2. exact hit still works
    const exact = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(exact === '3333333333', 'the exact start tile still hits, got ' + exact);

    // 3. reverse entry and its suffix
    const c20 = makeCreep('c20', 20, 10, room);
    const back = pathCache.getPath(c20, c20.pos, pos(10, 10), undefined);
    check(back === '7777777777', 'the reverse entry hits from the far end, got ' + back);
    const c15 = makeCreep('c15', 15, 10, room);
    const backSuffix = pathCache.getPath(c15, c15.pos, pos(10, 10), undefined);
    check(backSuffix === '77777', 'the reverse suffix hits mid-path, got ' + backSuffix);

    // 4. re-caching the key invalidates old suffix refs unless re-indexed
    global.Game.time = 20010;
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '4333333332', pathOptions: {}});
    check(pathCache.getPath(c13, c13.pos, pos(20, 10), undefined) === null,
        'a stale suffix ref is rejected after the key is re-cached');
    const c13b = makeCreep('c13c', 13, 11, room);
    const fresh = pathCache.getPath(c13b, c13b.pos, pos(20, 10), undefined);
    check(fresh === '3333332', 'the re-cached path is re-indexed, got ' + fresh);

    // 5. TTL expiry
    global.Game.time = 20010 + 300;
    check(pathCache.getPath(c13b, c13b.pos, pos(20, 10), undefined) === null, 'an expired suffix misses');
    check(pathCache.getPath(seed, seed.pos, pos(20, 10), undefined) === null, 'an expired exact entry misses');
    check(pathCache.getPath(c15, c15.pos, pos(10, 10), undefined) === null, 'an expired reverse suffix misses');
}

function testIncompleteEntry() {
    resetCache();
    global.Game.time = 40000;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const hauler = makeCreep('ih1', 10, 10, room);
    const military = makeCreep('imil', 10, 10, room);
    military.memory = {military: true};
    const milComplete = makeCreep('imil2', 30, 10, room);
    milComplete.memory = {military: true};

    pathCache.cachePath(hauler, pos(10, 10), pos(20, 10), {path: '333', pathOptions: {}, incomplete: true});
    const reuse = pathCache.getPath(hauler, hauler.pos, pos(20, 10), undefined);
    check(reuse === '333', 'an incomplete entry is reused for the same key, got ' + reuse);
    check(pathCache.getPath(hauler, pos(20, 10), pos(10, 10), undefined) === null,
        'an incomplete entry does not create a reverse entry');
    check(pathCache.getPath(military, military.pos, pos(20, 10), undefined) === null,
        'a military creep never reads an incomplete entry');

    pathCache.cachePath(hauler, pos(30, 10), pos(40, 10), {path: '3333333333', pathOptions: {}});
    const full = pathCache.getPath(milComplete, milComplete.pos, pos(40, 10), undefined);
    check(full === '3333333333', 'a complete entry still serves a military creep, got ' + full);

    global.Game.time = 40030;
    const later = pathCache.getPath(hauler, hauler.pos, pos(20, 10), undefined);
    check(later === '333', 'the incomplete entry still hits 30 ticks later, got ' + later);

    global.Game.time = 40041;
    const expired = pathCache.getPath(hauler, hauler.pos, pos(20, 10), undefined);
    check(expired === null, 'the incomplete entry expires after 40 ticks, got ' + expired);
    const stillFull = pathCache.getPath(milComplete, milComplete.pos, pos(40, 10), undefined);
    check(stillFull === '3333333333', 'the complete entry is still live at 41 ticks, got ' + stillFull);

    global.Game.time = 40100;
    pathCache.cachePath(hauler, pos(10, 10), pos(20, 10), {path: '333', pathOptions: {}, incomplete: true});
    room.structures.push({structureType: 'constructedWall', pos: {x: 12, y: 12}, x: 12, y: 12});
    global.Game.time = 40101;
    const bumped = pathCache.getPath(hauler, hauler.pos, pos(20, 10), undefined);
    check(bumped === null, 'a room version change forces a new search for an incomplete entry, got ' + bumped);

    const before = Object.keys(global.CACHE.PATH_CACHE).length;
    pathCache.cachePath(hauler, pos(10, 11), pos(20, 10), {path: '', pathOptions: {}, incomplete: true});
    check(Object.keys(global.CACHE.PATH_CACHE).length === before, 'an empty incomplete path is never cached');
}

function testMatrixReuse() {
    const room = makeRoom('W5N5');
    global.Game.rooms.W5N5 = room;

    function stampAt(tick, walls) {
        global.Game.time = tick;
        const paint = pathTraffic.getOccupancyPaint(room);
        for (let i = 0; i < walls.length; i++) paint.walls.push(walls[i]);
        return pathMatrix.paintStamp(room);
    }

    const s1 = stampAt(30000, []);
    const s2 = stampAt(30001, []);
    check(s1 !== null && s1 === s2, 'an unchanged room keeps the same paint stamp');
    const s3 = stampAt(30002, [{x: 7, y: 8}]);
    check(s3 !== null && s3 !== s1, 'a new occupancy wall changes the paint stamp');
    room.hostileCreeps = [{pos: {x: 1, y: 1}, hasActiveBodyparts: (t) => t === ATTACK}];
    check(stampAt(30003, []) === null, 'an armed hostile makes the room uncacheable');
    room.hostileCreeps = [];

    // Reuse and the no-mutation guarantee (cow wrapper built over a sealed base).
    const base = new CostMatrix();
    base.set(4, 5, 7);
    pathMatrix.sealSharedMatrix(base);
    let builds = 0;
    function buildCow() {
        builds++;
        const m = pathMatrix.cowMatrix(base);
        m.set(1, 1, 200);
        return m;
    }

    global.Game.time = 30010;
    const m1 = pathMatrix.paintedMatrix('t6|a', base, 'S1', buildCow);
    check(builds === 1 && m1.get(1, 1) === 200 && m1.get(4, 5) === 7, 'the first call builds and paints');

    global.Game.time = 30011;
    const m2 = pathMatrix.paintedMatrix('t6|a', base, 'S1', buildCow);
    check(builds === 1, 'the next tick reuses the painted matrix');
    check(cloneCount() === 0, 'a reused matrix adds no clone, got ' + cloneCount());
    check(m2.get(1, 1) === 200, 'the reused matrix keeps its paint');
    m2.set(1, 1, 9);
    check(m2.get(1, 1) === 9, 'the writer sees its own cost');

    global.Game.time = 30012;
    const m3 = pathMatrix.paintedMatrix('t6|a', base, 'S1', buildCow);
    check(builds === 1 && m3.get(1, 1) === 200, 'a set() on the tick-2 matrix does not reach tick 3');
    check(base.get(1, 1) === 0, 'the shared base is untouched');

    const m4 = pathMatrix.paintedMatrix('t6|a', base, 'S2', buildCow);
    check(builds === 2 && m4.get(1, 1) === 200, 'a changed stamp rebuilds the matrix');

    const base2 = new CostMatrix();
    pathMatrix.sealSharedMatrix(base2);
    const m5 = pathMatrix.paintedMatrix('t6|a', base2, 'S2', buildCow);
    check(builds === 3, 'a changed base rebuilds the matrix');

    // A private terrain clone is sealed before it is cached.
    let privateBuilds = 0;
    function buildPrivate() {
        privateBuilds++;
        const c = base.clone();
        c._terrainClone = 1;
        c.set(2, 2, 50);
        return c;
    }
    global.Game.time = 30020;
    const p1 = pathMatrix.paintedMatrix('t6|b', base, 'P', buildPrivate);
    let threw = false;
    try { p1.set(2, 2, 99); } catch (e) { threw = true; }
    check(!threw && p1.get(2, 2) === 99, 'a caller can write the handed-out private matrix');
    global.Game.time = 30021;
    const p2 = pathMatrix.paintedMatrix('t6|b', base, 'P', buildPrivate);
    check(privateBuilds === 1 && p2.get(2, 2) === 50, 'a write to a private matrix does not reach the cache');

    // Prune drops entries older than 1500 ticks.
    pathMatrix.PAINTED['t6|old'] = {base: base, stamp: 'x', matrix: base, tick: 100};
    pathMatrix.PAINTED['t6|fresh'] = {base: base, stamp: 'x', matrix: base, tick: 99900};
    global.Game.time = 100000;
    pathMatrix.prunePainted();
    check(!pathMatrix.PAINTED['t6|old'], 'an old painted entry is pruned');
    check(!!pathMatrix.PAINTED['t6|fresh'], 'a recent painted entry is kept');
    void m5;
}

testSuffixCache();
testIncompleteEntry();
testMatrixReuse();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path cache harness ok');
