/*
 * Node checks for path cache refresh-on-hit and LRU/TTL pruning.
 * No Screeps VM.
 * Run: node test/path-cache-lru-harness.js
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

// Fills the cache with PATH_CACHE_MAX + 5 entries; tickFor(i) gives entry i's tick.
function fill(tickFor) {
    resetCache();
    const c = global.CACHE.PATH_CACHE;
    for (let i = 0; i < PATH_CACHE_MAX + 5; i++) {
        const key = 'k' + i;
        c[key] = {path: '3', key: key, tick: tickFor(i), uses: 1};
    }
    return c;
}

function testRefreshOnHit() {
    resetCache();
    global.Game.time = 20000;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const seed = makeCreep('seed', 10, 10, room);
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});

    global.Game.time = 20200;
    const h1 = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(h1 === '3333333333', 'the entry hits at 20200, got ' + h1);

    global.Game.time = 20400;
    const h2 = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(h2 === '3333333333', 'the refreshed entry still hits at 20400, got ' + h2);
    check(PATH_TICKS.cacheRefreshSaves === 1, 'one refresh save at 20400, got ' + PATH_TICKS.cacheRefreshSaves);

    global.Game.time = 20700;
    const miss = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(miss === null, 'the entry misses at 20700 with no hits since 20400, got ' + miss);
}

function testLru() {
    const c = fill(() => 30000);
    for (let i = 0; i < 5; i++) c['k' + i].lastUsed = 30005;
    global.Game.time = 30010;
    pathCache.prunePathCache();
    const left = Object.keys(c);
    check(left.length === PATH_CACHE_MAX, 'LRU prunes down to PATH_CACHE_MAX, got ' + left.length);
    let hotKept = true;
    for (let i = 0; i < 5; i++) if (!c['k' + i]) hotKept = false;
    check(hotKept, 'the recently used entries k0..k4 survive');
    let coldGone = true;
    for (let i = 5; i < 10; i++) if (c['k' + i]) coldGone = false;
    check(coldGone, 'the least recently used entries k5..k9 are evicted');
    check(PATH_TICKS.cacheLruEvictions === 5, 'five LRU evictions, got ' + PATH_TICKS.cacheLruEvictions);
}

function testTtl() {
    const c = fill((i) => (i < 10 ? 1000 : 30000));
    global.Game.time = 30020;
    pathCache.prunePathCache();
    let expiredGone = true;
    for (let i = 0; i < 10; i++) if (c['k' + i]) expiredGone = false;
    check(expiredGone, 'the expired entries k0..k9 are evicted');
    check(PATH_TICKS.cacheTtlEvictions === 10, 'ten TTL evictions, got ' + PATH_TICKS.cacheTtlEvictions);
    check(PATH_CACHE_TTL === 250, 'the TTL constant is 250');
}

testRefreshOnHit();
testLru();
testTtl();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-cache-lru-harness ok');
