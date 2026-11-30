/*
 * Per-tick getMoveWeight memo. No Screeps VM.
 * Run: node test/move-weight-memo-harness.js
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

const objects = Object.create(null);
global.Game = {
    time: 30000,
    cpu: {getUsed() { return 1; }, tickLimit: 500, limit: 292, bucket: 10000},
    map: {
        describeExits() { return {}; },
        getRoomTerrain() { return {get() { return 0; }}; },
    },
    rooms: {},
    getObjectById(id) { return objects[id] || null; },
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

const getMoveWeight = localRequire('pathUtils').getMoveWeight;

function parts(type, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({type: type, hits: 100});
    return out;
}

function makeCreep(id, body, carry, role) {
    const c = {
        id: id,
        name: id,
        body: body,
        memory: {role: role || 'hauler'},
        carry: carry || 0,
        store: {getUsedCapacity() { return c.carry; }},
        getActiveBodyparts(type) {
            return c.body.filter((p) => p.type === type && p.hits > 0).length;
        },
    };
    return c;
}

function hauler(id, carry) {
    // 4 MOVE, 2 WORK: weight 2, so move >= weight and ignoreRoads applies at no carry.
    return makeCreep(id, parts(MOVE, 4).concat(parts(WORK, 2)), carry, 'hauler');
}

// 1. Same tick, same key: the second call is a memo hit.
Game.time = 30000;
const h1 = hauler('h1', 0);
const first = getMoveWeight(h1, {});
check(first.ignoreRoads === true && first.offRoad === undefined, 'a light hauler is ignoreRoads');
const second = getMoveWeight(h1, {});
check(second.ignoreRoads === true && second.offRoad === undefined,
    'a second call in the same tick gives the same flags');
check(h1._moveWeightMemo && h1._moveWeightMemo.tick === 30000, 'the decision is stored for this tick');
h1._moveWeightMemo.offRoad = 'memo';
const hit = getMoveWeight(h1, {});
check(hit.offRoad === 'memo', 'a same-tick, same-key call reuses the stored decision (memo hit)');
h1._moveWeightMemo.offRoad = undefined;

// 2. Carry increase in the same tick recomputes.
Game.time = 30010;
const h2 = hauler('h2', 0);
check(getMoveWeight(h2, {}).ignoreRoads === true, 'empty hauler starts ignoreRoads');
h2.carry = 200;
const loaded = getMoveWeight(h2, {});
check(loaded.ignoreRoads === undefined && loaded.offRoad === undefined,
    'carry picked up in the same tick recomputes and drops ignoreRoads');

// 3. Trailer attached and detached in the same tick recomputes.
Game.time = 30020;
const h3 = hauler('h3', 0);
check(getMoveWeight(h3, {}).ignoreRoads === true, 'hauler without a trailer is ignoreRoads');
objects.tr3 = makeCreep('tr3', parts(WORK, 3), 0, 'hauler');
h3.memory.trailer = 'tr3';
const towing = getMoveWeight(h3, {});
check(towing.ignoreRoads === undefined && towing.offRoad === undefined,
    'trailer attached in the same tick recomputes (weight 5 > move 4)');
h3.memory.trailer = undefined;
const detached = getMoveWeight(h3, {});
check(detached.ignoreRoads === true, 'trailer detached in the same tick recomputes back to ignoreRoads');

// 4. A new tick recomputes even when nothing changed.
Game.time = 30030;
const h4 = hauler('h4', 0);
getMoveWeight(h4, {});
h4._moveWeightMemo.offRoad = 'memo';
Game.time = 30031;
const nextTick = getMoveWeight(h4, {});
check(nextTick.offRoad !== 'memo' && nextTick.ignoreRoads === true,
    'a new tick recomputes the decision with unchanged carry');

// 5. Caller-set flags still short-circuit.
Game.time = 30040;
const h5 = hauler('h5', 0);
const callerOff = getMoveWeight(h5, {offRoad: true});
check(callerOff.offRoad === true && callerOff.ignoreRoads === undefined,
    'a caller-set offRoad is returned unchanged');
const callerIgnore = getMoveWeight(h5, {ignoreRoads: true});
check(callerIgnore.ignoreRoads === true && callerIgnore.offRoad === undefined,
    'a caller-set ignoreRoads is returned unchanged');
const heavy = makeCreep('heavy', parts(MOVE, 1).concat(parts(WORK, 5)), 0, 'hauler');
const heavyCaller = getMoveWeight(heavy, {ignoreRoads: true});
check(heavyCaller.ignoreRoads === true && heavyCaller.offRoad === undefined,
    'a caller ignoreRoads wins over the computed slow-creep decision');

// 6. Power creeps (className) are offRoad.
Game.time = 30050;
const pc = makeCreep('pc', parts(MOVE, 2).concat(parts(WORK, 2)), 0, 'powerCreep');
pc.className = 'PowerCreep';
const pcFlags = getMoveWeight(pc, {});
check(pcFlags.offRoad === true && pcFlags.ignoreRoads === undefined, 'a power creep (className) is offRoad');

// 7. move >= weight * 5 is offRoad.
Game.time = 30060;
const fast = makeCreep('fast', parts(MOVE, 10).concat(parts(WORK, 1)), 0, 'hauler');
const fastFlags = getMoveWeight(fast, {});
check(fastFlags.offRoad === true && fastFlags.ignoreRoads === undefined,
    'move >= weight * 5 is offRoad only');

// 8. move >= weight is ignoreRoads; combat role with move === weight too.
Game.time = 30070;
const combat = makeCreep('combat', parts(MOVE, 2).concat(parts(WORK, 2)), 0, 'attacker');
const combatFlags = getMoveWeight(combat, {});
check(combatFlags.ignoreRoads === true && combatFlags.offRoad === undefined,
    'a combat role with move === weight is ignoreRoads');
const civil = makeCreep('civil', parts(MOVE, 2).concat(parts(WORK, 2)), 0, 'hauler');
const civilFlags = getMoveWeight(civil, {});
check(civilFlags.ignoreRoads === true && civilFlags.offRoad === undefined,
    'a civilian with move >= weight is ignoreRoads');

// 9. move < weight clears both flags.
Game.time = 30080;
const slow = makeCreep('slow', parts(MOVE, 2).concat(parts(WORK, 5)), 0, 'hauler');
const slowFlags = getMoveWeight(slow, {});
check(slowFlags.offRoad === undefined && slowFlags.ignoreRoads === undefined,
    'move < weight leaves both flags cleared');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('move-weight-memo-harness ok');
