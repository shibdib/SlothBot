/*
 * Node checks for the compact path cache codec (segment 69 form).
 * No Screeps VM.
 * Run: node test/path-codec-harness.js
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
global.PATHING_DEBUG = false;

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
    time: 40000,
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
// Stubbed profiler: registerFN/wrap return the function unchanged.
cache['tools.profiler'] = {
    exports: {registerFN(fn) { return fn; }, registerClass() {}, wrap(fn) { return fn; }},
};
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

const pathCache = localRequire('pathPathCache');
const {getPathKey} = localRequire('pathUtils');
const {packDirs, unpackDirs, exportPathCache, importPathCache, PATH_CACHE_MAX} = pathCache;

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

function pos(x, y, roomName) {
    return new RoomPosition(x, y, roomName || 'W1N1');
}

// Small deterministic PRNG so failures reproduce.
let seed = 12345;
function rnd(n) {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return seed % n;
}
function randDirs(len) {
    let s = '';
    for (let i = 0; i < len; i++) s += String(1 + rnd(8));
    return s;
}

// 1. Pack / unpack round trip and wire safety
const samples = ['', '1', '8', '12345678', '87654321', '1234567', '7654321', randDirs(200)];
for (const s of samples) {
    const p = packDirs(s);
    check(unpackDirs(p) === s, 'round trip for length ' + s.length);
    check(p !== null && p.length === Math.ceil(s.length / 2),
        'packed length is ceil(len/2) for length ' + s.length);
    check(p !== null && !/[\\",]/.test(p) && JSON.stringify(p).length === p.length + 2,
        'packed string is JSON-safe for length ' + s.length);
}

// 2. Invalid input fails fast
check(packDirs('129') === null, 'packDirs rejects a digit outside 1..8');
check(unpackDirs('/') === null, 'unpackDirs rejects a char below "0"');

// 3. Edge and exit paths survive export -> JSON -> import
resetCache();
global.Game.time = 40000;
const room = makeRoom('W1N1');
global.Game.rooms.W1N1 = room;
const east = makeCreep('east', 1, 25, room);
const eastPath = '3'.repeat(47);
pathCache.cachePath(east, pos(1, 25), pos(48, 25), {path: eastPath, pathOptions: {}});

const exitFrom = pos(46, 25);
const exitTo = pos(5, 25, 'W2N1');
const exitPath = '33333';
pathCache.cachePath(makeCreep('exit', 46, 25, room), exitFrom, exitTo, {path: exitPath, pathOptions: {}});

const eastKey = getPathKey(pos(1, 25), pos(48, 25), 3);
const reverseKey = getPathKey(pos(48, 25), pos(1, 25), 3);
const exitKey = getPathKey(exitFrom, exitTo, 3);

const snapshot = {};
for (const k in global.CACHE.PATH_CACHE) snapshot[k] = Object.assign({}, global.CACHE.PATH_CACHE[k]);

const wire = JSON.parse(JSON.stringify(exportPathCache(global.CACHE.PATH_CACHE)));
const back = importPathCache(wire);

check(!!snapshot[eastKey] && !!snapshot[exitKey], 'edge and exit entries were cached');
for (const k of Object.keys(snapshot)) {
    const a = snapshot[k];
    const b = back[k];
    check(!!b && b.path === a.path, 'path survives round trip for ' + k);
    check(!!b && b.tick === a.tick && b.structuresHash === a.structuresHash,
        'tick and hash survive round trip for ' + k);
    check(!!b && b.uses === Math.min(999, a.uses) && b.key === a.key && b.fromRoom === a.fromRoom,
        'uses, key and fromRoom survive round trip for ' + k);
}
check(Object.keys(back).length === Object.keys(snapshot).length, 'no entries lost or added on round trip');

// 4. Imported entries serve exact hits, reverse hits and suffix hits
global.CACHE.PATH_CACHE = back;
delete global.CACHE.PATH_SUFFIX;

const exact = pathCache.getPath(east, pos(1, 25), pos(48, 25), undefined);
check(exact === eastPath, 'exact hit works after import, got ' + exact);

const westCreep = makeCreep('west', 48, 25, room);
const reverse = pathCache.getPath(westCreep, westCreep.pos, pos(1, 25), undefined);
check(reverse === '7'.repeat(47), 'reverse entry round trips, got ' + reverse);

// Re-cache the imported path so the suffix index is rebuilt.
global.Game.time = 40001;
pathCache.cachePath(east, pos(1, 25), pos(48, 25), {path: back[eastKey].path, pathOptions: {}});
const mid = makeCreep('mid', 10, 25, room);
const suffix = pathCache.getPath(mid, mid.pos, pos(48, 25), undefined);
check(suffix === '3'.repeat(38), 'suffix lookup works after re-indexing, got ' + suffix);

// 5. Garbage and old-format input
check(Object.keys(importPathCache('x')).length === 0, 'string input returns {}');
check(Object.keys(importPathCache(null)).length === 0, 'null input returns {}');
check(Object.keys(importPathCache({v: 2, e: {a: '1,2'}})).length === 0,
    'malformed compact row is skipped');

const oldFormat = {k: {path: '33', key: 'k', tick: 5, structuresHash: 'h', uses: 1, fromRoom: 'W1N1'}};
const oldBack = importPathCache(oldFormat);
check(!!oldBack.k && oldBack.k.path === '33', 'old-format entry with matching key is kept');
check(Object.keys(importPathCache({k: {path: '33', key: 'other'}})).length === 0,
    'old-format entry with mismatched key is dropped');

// 6. Size against live-shaped data
const liveOld = {};
for (let i = 0; i < 600; i++) {
    const key = (i % 50) + ',' + Math.floor(i / 50) + ',E31S16_22,8,E31S16_3';
    liveOld[key] = {
        path: randDirs(14),
        key: key,
        tick: 8394839,
        structuresHash: ('h' + i.toString(36)).padEnd(7, '0').slice(0, 7),
        uses: 1,
    };
}
const oldLen = JSON.stringify(liveOld).length;
const newLen = JSON.stringify(exportPathCache(liveOld)).length;
console.log('segment 69 size: old=' + oldLen + ' new=' + newLen);
check(newLen < 0.5 * oldLen, 'compact form is under half the old size');
check(Object.keys(importPathCache(JSON.parse(JSON.stringify(exportPathCache(liveOld))))).length === 600,
    'all 600 live-shaped entries import back');

// 7. Path cache size sample (instrumentation)
{
    const sizeKeys = ['a,1,W1N1', 'bb,2,W1N1', 'ccc,3,W1N1'];
    const sizePaths = ['1234', '12', '123456'];
    global.CACHE.PATH_CACHE = {};
    for (let i = 0; i < sizeKeys.length; i++) {
        global.CACHE.PATH_CACHE[sizeKeys[i]] = {path: sizePaths[i], key: sizeKeys[i], tick: 40100};
    }
    let expectBytes = 0;
    for (let i = 0; i < sizeKeys.length; i++) expectBytes += sizeKeys[i].length + sizePaths[i].length + 24;
    global.Game.time = 40100;
    pathCache.prunePathCache();
    check(!!global._pathCacheSize && global._pathCacheSize.entries === 3,
        'size sample counts 3 entries, got ' + (global._pathCacheSize && global._pathCacheSize.entries));
    check(!!global._pathCacheSize && global._pathCacheSize.bytes === expectBytes,
        'size sample bytes match formula, got ' + (global._pathCacheSize && global._pathCacheSize.bytes));
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path codec harness ok');
