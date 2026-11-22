/*
 * Node checks for suffix reuse across room boundaries.
 * No Screeps VM.
 * Run: node test/path-cache-multiroom-harness.js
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
// E1N1 right edge leads into E2N1 left edge.
global.Game.map.describeExits = function (r) {
    if (r === 'E1N1') return {3: 'E2N1'};
    if (r === 'E2N1') return {7: 'E1N1'};
    return {};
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

function testMultiRoomSuffix() {
    resetCache();
    global.Game.time = 40000;
    const e1 = makeRoom('E1N1');
    const e2 = makeRoom('E2N1');
    global.Game.rooms.E1N1 = e1;
    global.Game.rooms.E2N1 = e2;

    const from = new RoomPosition(46, 25, 'E1N1');
    const target = new RoomPosition(6, 25, 'E2N1');
    const seed = makeCreep('seed', 46, 25, e1);
    pathCache.cachePath(seed, from, target, {path: '3333333333', pathOptions: {}});

    // 1. A creep in the second room reuses the rest of the path.
    const far = makeCreep('far', 2, 25, e2);
    const hit = pathCache.getPath(far, far.pos, target, undefined);
    check(hit === '3333', 'a creep in the next room reuses the suffix, got ' + hit);
    check(PATH_TICKS.suffixHitsMulti === 1, 'the cross-room suffix hit is counted, got ' + PATH_TICKS.suffixHitsMulti);

    // 2. First-room behaviour is kept.
    const near = makeCreep('near', 47, 25, e1);
    const first = pathCache.getPath(near, near.pos, target, undefined);
    check(first === '333333333', 'a creep in the first room still reuses the suffix, got ' + first);

    // 3. An obstacle added in the second room on a later tick drops the suffix.
    global.Game.time = 40001;
    e2.structures.push({structureType: 'constructedWall', pos: {x: 3, y: 20, roomName: 'E2N1'}, id: 'w1'});
    const far2 = makeCreep('far2', 2, 25, e2);
    const blocked = pathCache.getPath(far2, far2.pos, target, undefined);
    check(blocked === null, 'a changed structure in the next room drops the suffix, got ' + blocked);

    // 4. Source checks.
    const src = fs.readFileSync(path.join(ROOT, 'default/modules/pathFinder/pathPathCache.js'), 'utf8');
    check(src.includes("notePath('suffixHitsMulti')"), 'pathPathCache.js counts multi-room suffix hits');
    check(!src.includes('if (pos.roomName !== from.roomName) break;'),
        'pathPathCache.js no longer stops indexing at the first room');
}

testMultiRoomSuffix();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-cache-multiroom-harness ok');
