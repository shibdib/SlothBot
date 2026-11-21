/*
 * Node checks for the path cache cap, heap-based shrink, miss reasons,
 * and capped export.
 * No Screeps VM.
 * Run: node test/path-cache-cap-harness.js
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

const heap = {used_heap_size: 100e6, externally_allocated_size: 0, heap_size_limit: 776e6};
global.Game = {
    time: 20000,
    cpu: {
        getUsed() { return 1; },
        getHeapStatistics() { return heap; },
        tickLimit: 500,
        limit: 292,
        bucket: 10000,
    },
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
const PATH_TICKS = pathState.PATH_TICKS;
const PATH_CACHE_MAX = pathCache.PATH_CACHE_MAX;
const PATH_CACHE_TTL = pathCache.PATH_CACHE_TTL;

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

function pos(x, y) {
    return new RoomPosition(x, y, 'W1N1');
}

function resetCache() {
    global.CACHE.PATH_CACHE = {};
    delete global.CACHE.PATH_SUFFIX;
}

function fillEntries(prefix, count, tick) {
    const c = global.CACHE.PATH_CACHE;
    for (let i = 0; i < count; i++) {
        const key = prefix + i;
        c[key] = {path: '3', key: key, tick: tick, uses: 1};
    }
    return c;
}

function testCap() {
    resetCache();
    heap.used_heap_size = 100e6;
    heap.externally_allocated_size = 0;
    check(PATH_CACHE_MAX === 4000, 'the cap is 4000, got ' + PATH_CACHE_MAX);

    global.Game.time = 20000;
    fillEntries('k', 4005, 20000);
    pathCache.prunePathCache();
    const n1 = Object.keys(global.CACHE.PATH_CACHE).length;
    check(n1 === 4000, 'a healthy heap keeps 4000 entries, got ' + n1);

    heap.used_heap_size = 700e6;
    global.Game.time = 20110;
    resetCache();
    global.CACHE.PATH_CACHE = {};
    fillEntries('j', 4005, 20110);
    pathCache.prunePathCache();
    const n2 = Object.keys(global.CACHE.PATH_CACHE).length;
    check(n2 === 2000, 'a heap over 70% falls back to 2000 entries, got ' + n2);
    check(PATH_TICKS.tick === 20110 && PATH_TICKS.cacheHeapShrink === 1,
        'the heap shrink is counted once, got ' + PATH_TICKS.cacheHeapShrink);
    heap.used_heap_size = 100e6;
}

function testMissReasons() {
    resetCache();
    heap.used_heap_size = 100e6;
    global.Game.time = 20200;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const seed = makeCreep('mseed', 10, 10, room);

    // Never cached.
    const none = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(none === null && PATH_TICKS.missNoEntry === 1,
        'a never-cached key counts as missNoEntry, got ' + PATH_TICKS.missNoEntry);

    // Cached, then evicted by LRU when newer entries fill the cache.
    global.Game.time = 20300;
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});
    global.Game.time = 20310;
    fillEntries('n', PATH_CACHE_MAX, 20310);
    pathCache.prunePathCache();
    global.Game.time = 20311;
    const ev = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(ev === null && PATH_TICKS.missEvicted === 1,
        'an LRU-evicted key counts as missEvicted, got ' + PATH_TICKS.missEvicted);

    // Cached, then older than the TTL.
    resetCache();
    global.Game.time = 20400;
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});
    const c = global.CACHE.PATH_CACHE;
    for (const k of Object.keys(c)) {
        c[k].tick = 20000;
        c[k].lastUsed = 20000;
    }
    global.Game.time = 20000 + PATH_CACHE_TTL + 450;
    const exp = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(exp === null && PATH_TICKS.missExpired === 1,
        'an expired entry counts as missExpired, got ' + PATH_TICKS.missExpired);
}

function testExportLimit() {
    const c = {};
    const uses = [10, 50, 30, 90, 70];
    for (let i = 0; i < 5; i++) {
        c['e' + i] = {path: '3', key: 'e' + i, tick: 1, lastUsed: uses[i], uses: 1};
    }
    const out = pathCache.exportPathCache(c, 2);
    const keys = Object.keys(out.e).sort();
    check(keys.length === 2 && keys[0] === 'e3' && keys[1] === 'e4',
        'a capped export keeps the 2 most recently used keys, got ' + keys.join(','));
    check(Object.keys(c).length === 5, 'a capped export leaves the cache intact');
}

function testSources() {
    const moveSrc = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathMove.js'), 'utf8');
    check(moveSrc.includes("notePath('missIncompleteNotCached')"),
        'pathMove.js counts incomplete searches that are not cached');

    const segSrc = fs.readFileSync(path.join(ROOT, 'default/modules/module.segmentManager.js'), 'utf8');
    check(segSrc.includes('pc.exportPathCache(CACHE.PATH_CACHE, limit)'),
        'module.segmentManager.js exports a capped subset');
    const storeStart = segSrc.indexOf('module.exports.storePathing');
    const storeEnd = segSrc.indexOf('function cleanStore');
    const storeBody = storeStart >= 0 && storeEnd > storeStart ? segSrc.slice(storeStart, storeEnd) : '';
    check(storeBody.length > 0 && !storeBody.includes('cleanStore(CACHE.PATH_CACHE)'),
        'storePathing no longer cleans the heap cache');
}

testCap();
testMissReasons();
testExportLimit();
testSources();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-cache-cap-harness ok');
