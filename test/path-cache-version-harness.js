/*
 * Node checks for per-room obstacle versions on cached paths.
 * No Screeps VM.
 * Run: node test/path-cache-version-harness.js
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
global.OBSTACLE_OBJECT_TYPES = ['constructedWall', 'spawn'];
global.EVENT_OBJECT_DESTROYED = 2;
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
const roomObstacleVersion = pathCache.roomObstacleVersion;

function makeRoom(name) {
    const room = {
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
    room.getEventLog = function () { return room._log || []; };
    return room;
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

function pos(x, y) {
    return new RoomPosition(x, y, 'W1N1');
}

function testObstacleVersions() {
    resetCache();
    global.Game.time = 20000;
    const room = makeRoom('W1N1');
    global.Game.rooms.W1N1 = room;
    const seed = makeCreep('seed', 10, 10, room);
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});

    // 1. Exact hit and suffix hit before any change.
    global.Game.time = 20001;
    const exact = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(exact === '3333333333', 'the start tile hits before any change, got ' + exact);
    const c13 = makeCreep('c13', 13, 10, room);
    const suffix = pathCache.getPath(c13, c13.pos, pos(20, 10), undefined);
    check(suffix === '3333333', 'a creep on the path gets the suffix, got ' + suffix);

    // 2. A structure count change bumps the room version and misses.
    global.Game.time = 20002;
    room.structures.push({structureType: 'road', pos: {x: 30, y: 30, roomName: 'W1N1'}, id: 'r1'});
    const missRoad = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(missRoad === null, 'a new structure changes the version and misses, got ' + missRoad);
    check(PATH_TICKS.cacheVerInvalidations >= 1,
        'the version invalidation is counted, got ' + PATH_TICKS.cacheVerInvalidations);
    check(PATH_TICKS.obstacleVerBumps === 1,
        'one version bump at 20002, got ' + PATH_TICKS.obstacleVerBumps);

    // 3. Re-cache, then an unchanged room keeps hitting.
    global.Game.time = 20003;
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});
    global.Game.time = 20004;
    const stable = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(stable === '3333333333', 'a re-cached path hits while nothing changes, got ' + stable);
    const v1 = roomObstacleVersion(room);
    const v2 = roomObstacleVersion(room);
    check(v1 === v2, 'roomObstacleVersion is stable within one tick, got ' + v1 + ' and ' + v2);

    // 4. A destroyed obstacle in the event log bumps the version.
    global.Game.time = 20005;
    room._log = [{event: 2, objectId: 'x', data: {type: 'constructedWall'}}];
    const missDestroy = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(missDestroy === null, 'a destroyed obstacle event misses, got ' + missDestroy);

    global.Game.time = 20006;
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});
    room._log = [];
    global.Game.time = 20007;
    room._log = [{event: 2, objectId: 'c', data: {type: 'creep'}}];
    const hitCreep = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(hitCreep === '3333333333', 'a destroyed creep event still hits, got ' + hitCreep);

    // 5. Obstacle construction sites bump the version; road sites do not.
    global.Game.time = 20010;
    room.constructionSites.push({structureType: 'constructedWall', pos: {x: 5, y: 5, roomName: 'W1N1'}, id: 's1'});
    const missSite = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(missSite === null, 'an obstacle site misses, got ' + missSite);

    global.Game.time = 20011;
    pathCache.cachePath(seed, pos(10, 10), pos(20, 10), {path: '3333333333', pathOptions: {}});
    global.Game.time = 20012;
    room.constructionSites.push({structureType: 'road', pos: {x: 6, y: 6, roomName: 'W1N1'}, id: 's2'});
    const hitRoadSite = pathCache.getPath(seed, seed.pos, pos(20, 10), undefined);
    check(hitRoadSite === '3333333333', 'a road site does not miss, got ' + hitRoadSite);

    // 6. Source checks.
    const src = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathPathCache.js'), 'utf8');
    check(src.includes('versionOk(cached, creep.room)'), 'pathPathCache.js uses versionOk in getPath');
    check(!src.includes('hashRoomStructures(creep.room)'),
        'pathPathCache.js no longer hashes structures per tick');
}

testObstacleVersions();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-cache-version-harness ok');
