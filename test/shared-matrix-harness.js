/*
 * Shared cost matrices must reject set() after they are cached.
 * A structure base is built from a terrain clone, so it used to keep
 * _terrainClone, and getMatrix then handed that sealed matrix to
 * addCreepsToMatrix. Run: node test/shared-matrix-harness.js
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

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_PORTAL = 'portal';
global.OBSTACLE_OBJECT_TYPES = ['constructedWall'];
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.OK = 0;
global.FRIENDLIES = [];
global.INTEL = {};
global.MY_ROOMS = [];

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;
global.PathFinder = {CostMatrix: CostMatrix};
global.RawMemory = {};
global.Memory = {};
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

let cpuUsed = 1;
global.Game = {
    time: 8000,
    cpu: {
        getUsed() { return cpuUsed; },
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
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathMatrix = localRequire('pathMatrix');
const pathState = localRequire('pathState');

const ROOM = 'W7N7';
const PARKED = {x: 20, y: 20};

function roomWithParkedCreep() {
    const parked = {
        id: 'parked',
        my: true,
        pos: {x: PARKED.x, y: PARKED.y, roomName: ROOM},
        memory: {other: {stationary: true}},
    };
    return {
        name: ROOM,
        structures: [],
        constructionSites: [],
        sources: [],
        impassibleStructures: [],
        hostileCreeps: [],
        myCreeps: [parked],
        creeps: [parked],
        powerCreeps: [],
    };
}

function callGetMatrix(tick) {
    global.Game.time = tick;
    try {
        return {matrix: pathMatrix.getMatrix(ROOM, {id: 'mover', memory: {}}, {}), error: null};
    } catch (e) {
        return {matrix: null, error: e};
    }
}

function testSharedBase() {
    cpuUsed = 1;
    global.Game.rooms[ROOM] = roomWithParkedCreep();
    global.Game.time = 8000;

    const base = pathMatrix.getBaseMatrix(ROOM, {id: 'mover', memory: {}}, {});
    let sealedThrew = false;
    try { base.set(PARKED.x, PARKED.y, 1); } catch (e) { sealedThrew = e && e.message === 'shared CostMatrix'; }
    assert(sealedThrew, 'a cached structure base rejects set()');
    assert(base._sealed && !base._terrainClone, 'sealing a terrain clone drops _terrainClone');
    // Immobile creeps are painted on the live matrix, never baked into the
    // cached structure base (G3). Capture the terrain/structure cost so later
    // paints cannot be mistaken for a base stamp.
    const parkedBase = base.get(PARKED.x, PARKED.y);
    assert(parkedBase !== 200 && parkedBase !== 255, 'the parked tile is not stamped on the structure base');

    const first = callGetMatrix(8000);
    assert(!first.error, 'getMatrix on the build tick does not throw'
        + (first.error ? ' (' + first.error.message + ')' : ''));
    assert(first.matrix && first.matrix.get(PARKED.x, PARKED.y) === 255,
        'the live matrix paints the parked creep');
    assert(base.get(PARKED.x, PARKED.y) === parkedBase, 'painting the live matrix leaves the shared base');

    const sameTick = callGetMatrix(8000);
    assert(!sameTick.error, 'a second getMatrix the same tick does not throw'
        + (sameTick.error ? ' (' + sameTick.error.message + ')' : ''));

    const next = callGetMatrix(8001);
    assert(!next.error, 'getMatrix on the next tick does not throw'
        + (next.error ? ' (' + next.error.message + ')' : ''));
    const cached = pathMatrix.getBaseMatrix(ROOM, {id: 'mover', memory: {}}, {});
    assert(cached === base, 'the next tick reuses the sealed structure base');
    let cachedEntry = false;
    for (const key in pathState.MATRIX_CACHE) {
        if (key.indexOf(ROOM + '_base_') === 0 && pathState.MATRIX_CACHE[key].matrix === base) cachedEntry = true;
    }
    assert(cachedEntry, 'MATRIX_CACHE holds that same sealed base');
    assert(next.matrix && next.matrix.get(PARKED.x, PARKED.y) === 255,
        'the cached base still paints the parked creep');
    assert(base.get(PARKED.x, PARKED.y) === parkedBase, 'the cached base is not written on the next tick');

    // A base sealed before this guard (flag still set) must copy on write.
    base._terrainClone = 1;
    const stale = callGetMatrix(8002);
    assert(!stale.error, 'a sealed base that still has _terrainClone does not throw'
        + (stale.error ? ' (' + stale.error.message + ')' : ''));
    assert(base.get(PARKED.x, PARKED.y) === parkedBase, 'the stale flag does not let a write through');
    assert(stale.matrix && stale.matrix.get(PARKED.x, PARKED.y) === 255,
        'the stale sealed base still paints onto a private matrix');
    delete base._terrainClone;
}

function testSealAndCow() {
    const sealed = new CostMatrix();
    sealed.set(4, 4, 6);
    sealed._terrainClone = 1;
    pathMatrix.sealSharedMatrix(sealed);
    assert(sealed._sealed && !sealed._terrainClone, 'sealSharedMatrix deletes _terrainClone');
    let threw = false;
    try { sealed.set(4, 4, 9); } catch (e) { threw = true; }
    assert(threw && sealed.get(4, 4) === 6, 'the sealed matrix keeps its cost');

    const wrapped = pathMatrix.cowMatrix(sealed);
    sealed._terrainClone = 1;
    const guarded = pathMatrix.cowMatrix(sealed);
    let cowThrew = null;
    try { guarded.set(4, 4, 8); } catch (e) { cowThrew = e; }
    assert(!cowThrew && sealed.get(4, 4) === 6 && guarded.get(4, 4) === 8,
        'cowMatrix copies a sealed matrix even when _terrainClone is set'
        + (cowThrew ? ' (' + cowThrew.message + ')' : ''));
    assert(wrapped !== sealed, 'cowMatrix does not return a sealed base');

    const terrain = new CostMatrix();
    terrain._terrainClone = 1;
    terrain.set(2, 2, 3);
    const same = pathMatrix.cowMatrix(terrain);
    assert(same === terrain, 'an unsealed terrain clone stays private');
    same.set(2, 2, 5);
    assert(terrain.get(2, 2) === 5, 'the private terrain clone accepts set()');
}

function testCpuFallback() {
    const name = 'W7N6';
    const parked = {
        id: 'parked-low',
        my: true,
        pos: {x: 8, y: 8, roomName: name},
        memory: {other: {stationary: true}},
    };
    global.Game.rooms[name] = {
        name: name,
        structures: [],
        constructionSites: [],
        sources: [],
        impassibleStructures: [],
        hostileCreeps: [],
        myCreeps: [parked],
        creeps: [parked],
        powerCreeps: [],
    };
    cpuUsed = 490;
    global.Game.time = 8100;
    const mover = {id: 'mover-low', memory: {}};
    let error = null;
    let matrix = null;
    try {
        matrix = pathMatrix.getMatrix(name, mover, {});
    } catch (e) {
        error = e;
    }
    assert(!error, 'a low-cpu terrain matrix accepts the creep paint'
        + (error ? ' (' + error.message + ')' : ''));
    assert(matrix && matrix.get(8, 8) === 255, 'the fallback matrix paints the parked creep');
    const again = pathMatrix.getBaseMatrix(name, mover, {});
    assert(again && again._terrainClone && !again._sealed, 'the cpu fallback is an unsealed clone');
    assert(again.get(8, 8) !== 255, 'the next fallback is not the painted matrix');
    cpuUsed = 1;
}

testSharedBase();
testSealAndCow();
testCpuFallback();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('shared matrix harness ok');
