/*
 * Node checks that getPath() never serves a reverse-key entry.
 * No Screeps VM.
 * Run: node test/path-cache-reverse-harness.js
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
const {getPathKey} = localRequire('pathUtils');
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

function pos(x, y, roomName) {
    return new RoomPosition(x, y, roomName || 'W1N1');
}

function testReverseKeyNotServed() {
    resetCache();
    global.Game.time = 40000;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const A = pos(10, 10, 'W1N1');
    const B = pos(30, 30, 'W2N1');
    const reverseKey = getPathKey(B, A, 3);
    CACHE.PATH_CACHE[reverseKey] = {
        path: '3333',
        key: reverseKey,
        tick: global.Game.time,
        uses: 1,
        fromRoom: 'W2N1',
        rv: {},
    };
    const creep = makeCreep('rev', 10, 10, room);
    const got = pathCache.getPath(creep, A, B, undefined);
    check(got === null, 'a reverse-key entry is not served, got ' + got);
    check(PATH_TICKS.tick === global.Game.time && PATH_TICKS.reverseKeySkips === 1,
        'the reverse-key skip is counted, got ' + PATH_TICKS.reverseKeySkips);
}

function testSameRoomReversedEntry() {
    resetCache();
    global.Game.time = 40010;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const seed = makeCreep('seed', 10, 10, room);
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});
    const c20 = makeCreep('c20', 20, 10, room);
    const back = pathCache.getPath(c20, c20.pos, pos(10, 10), undefined);
    check(back === '7777777777', 'the stored reversed entry is served under its own key, got ' + back);
}

function testSourceHasNoReverseFallback() {
    const file = path.join(ROOT, 'default/modules/pathFinder/pathPathCache.js');
    const src = fs.readFileSync(file, 'utf8');
    check(!src.includes('|| CACHE.PATH_CACHE[getPathKey(to, from, weight)]'),
        'pathPathCache.js has no reverse-key fallback in getPath');
}

function testUnusableReverseEntryReplaced() {
    resetCache();
    global.Game.time = 40020;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const A = pos(10, 10, 'W1N1');
    const B = pos(20, 10, 'W1N1');
    const reverseKey = getPathKey(B, A, 3);
    CACHE.PATH_CACHE[reverseKey] = {
        path: '',
        key: reverseKey,
        tick: global.Game.time,
        uses: 0,
        fromRoom: 'W1N1',
        rv: {},
    };
    const seed = makeCreep('seed2', 10, 10, room);
    pathCache.cachePath(seed, A, B, {path: '3333', pathOptions: {}});
    const entry = CACHE.PATH_CACHE[reverseKey];
    check(!!entry && entry.tick === global.Game.time && entry.path === '7777',
        'a current-tick but empty reverse entry is replaced by the synthesized reverse, got ' +
        JSON.stringify(entry));
    const back = pathCache.getPath(makeCreep('back2', 20, 10, room), B, A, undefined);
    check(back === '7777',
        'the synthesized reverse entry is served, not the unusable empty entry, got ' + back);
}

function testExitTileServedBeforeCrossing() {
    resetCache();
    global.Game.time = 40030;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const from = pos(45, 25, 'W1N1');
    const to = pos(10, 25, 'W2N1');
    const seed = makeCreep('seed3', 45, 25, room);
    pathCache.cachePath(seed, from, to, {path: '3333', pathOptions: {}});
    const expectedSuffixes = ['3333', '333', '33', '3'];
    for (let x = 45; x <= 48; x++) {
        const at = makeCreep('at' + x, x, 25, room);
        const gotAt = pathCache.getPath(at, pos(x, 25, 'W1N1'), to, undefined);
        const expected = expectedSuffixes[x - 45];
        check(gotAt === expected,
            'path position x=' + x + ' serves its exact suffix, expected ' +
            JSON.stringify(expected) + ', got ' + JSON.stringify(gotAt));
    }
    const edge = makeCreep('edge', 49, 25, room);
    const got = pathCache.getPath(edge, pos(49, 25, 'W1N1'), to, undefined);
    check(got === null,
        'the final path position serves no suffix (null, never ""), got ' + JSON.stringify(got));
}

function testUnusableReverseEntryReplacedShortPath() {
    resetCache();
    global.Game.time = 40040;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const A = pos(10, 10, 'W1N1');
    const B = pos(13, 10, 'W1N1');
    const reverseKey = getPathKey(B, A, 3);
    CACHE.PATH_CACHE[reverseKey] = {
        path: '',
        key: reverseKey,
        tick: global.Game.time,
        uses: 0,
        fromRoom: 'W1N1',
        rv: {},
    };
    const seed = makeCreep('seed5', 10, 10, room);
    pathCache.cachePath(seed, A, B, {path: '333', pathOptions: {}});
    const entry = CACHE.PATH_CACHE[reverseKey];
    check(!!entry && entry.path === '777',
        'a short unusable live reverse entry is replaced by the synthesized reverse, got ' + JSON.stringify(entry));
    const back = pathCache.getPath(makeCreep('back3', 13, 10, room), B, A, undefined);
    check(back === '777',
        'the synthesized short reverse entry is served, got ' + back);
}

function testExitTileBeforeCrossingServesSuffix() {
    resetCache();
    global.Game.time = 40050;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const from = pos(48, 25, 'W1N1');
    const to = pos(2, 25, 'W2N1');
    const seed = makeCreep('seed4', 48, 25, room);
    // 48 -> 49 (W1N1) -> 0 -> 1 -> 2 (W2N1)
    pathCache.cachePath(seed, from, to, {path: '3333', pathOptions: {}});
    const edge = makeCreep('edge2', 49, 25, room);
    const got = pathCache.getPath(edge, pos(49, 25, 'W1N1'), to, undefined);
    check(got === '333',
        'the exit tile before a room crossing serves the exact remaining suffix, expected "333", got ' +
        JSON.stringify(got));
}

testReverseKeyNotServed();
testSameRoomReversedEntry();
testSourceHasNoReverseFallback();
testUnusableReverseEntryReplaced();
testExitTileServedBeforeCrossing();
testUnusableReverseEntryReplacedShortPath();
testExitTileBeforeCrossingServesSuffix();
testMidwayEndDoesNotTruncateLongerPath();

function testMidwayEndDoesNotTruncateLongerPath() {
    resetCache();
    global.Game.time = 40060;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const A = pos(10, 10, 'W1N1');
    const B = pos(20, 10, 'W1N1');
    pathCache.cachePath(makeCreep('longSeed', 10, 10, room), A, B, {path: '3333333333', pathOptions: {}});
    pathCache.cachePath(makeCreep('shortSeed', 10, 10, room), A, pos(13, 10, 'W1N1'), {path: '333', pathOptions: {}});
    const mid = makeCreep('mid', 12, 10, room);
    const got = pathCache.getPath(mid, mid.pos, B, undefined);
    check(got === '33333333',
        'a path ending mid-way along a longer cached path leaves its suffix intact, expected "33333333", got ' +
        JSON.stringify(got));
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-cache-reverse-harness ok');
