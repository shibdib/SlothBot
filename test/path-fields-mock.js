/*
 * Shared Screeps-less loader for pathField tests. Not uploaded.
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

const TOP = 1, TOP_RIGHT = 2, RIGHT = 3, BOTTOM_RIGHT = 4;
const BOTTOM = 5, BOTTOM_LEFT = 6, LEFT = 7, TOP_LEFT = 8;
const DIR_DELTA = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};

Object.assign(global, {
    TOP, TOP_RIGHT, RIGHT, BOTTOM_RIGHT, BOTTOM, BOTTOM_LEFT, LEFT, TOP_LEFT,
    OK: 0, ERR_BUSY: -4, ERR_TIRED: -11,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    STRUCTURE_ROAD: 'road', STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_CONTAINER: 'container',
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_FACTORY: 'factory', STRUCTURE_TOWER: 'tower',
    STRUCTURE_LAB: 'lab', STRUCTURE_EXTRACTOR: 'extractor',
    OBSTACLE_OBJECT_TYPES: ['constructedWall', 'spawn', 'extension', 'link', 'storage', 'tower',
        'observer', 'powerSpawn', 'lab', 'terminal', 'nuker', 'factory'],
    MOVE: 'move', CARRY: 'carry', WORK: 'work',
    ATTACK: 'attack', RANGED_ATTACK: 'ranged_attack', HEAL: 'heal',
    COMBAT_ROLES: ['attacker', 'defender', 'longbow'],
    CREEP_LIFE_TIME: 1500, FRIENDLIES: [], MY_USERNAME: 'Sloth', MY_ROOMS: [],
    INTEL: {}, Memory: {}, CACHE: {PATH_CACHE: {}, ROUTE_CACHE: {}},
});
global.log = {d() {}, a() {}, e() {}};
global.roomLink = (name) => name;

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
RoomPosition.prototype.getRangeTo = function (target) {
    const p = target.pos || target;
    return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
};
RoomPosition.prototype.isNearTo = function (target) {
    return this.getRangeTo(target) <= 1;
};
RoomPosition.prototype.getDirectionTo = function (target) {
    const p = target.pos || target;
    const dx = Math.sign(p.x - this.x);
    const dy = Math.sign(p.y - this.y);
    for (const d of Object.keys(DIR_DELTA)) {
        if (DIR_DELTA[d][0] === dx && DIR_DELTA[d][1] === dy) return +d;
    }
    return 0;
};
RoomPosition.prototype.isExit = function () {
    return this.x <= 0 || this.x >= 49 || this.y <= 0 || this.y >= 49;
};
global.RoomPosition = RoomPosition;

function CostMatrix() { this._bits = new Uint8Array(2500); }
CostMatrix.prototype.get = function (x, y) { return this._bits[y * 50 + x]; };
CostMatrix.prototype.set = function (x, y, cost) { this._bits[y * 50 + x] = cost; return this; };
CostMatrix.prototype.clone = function () {
    const copy = new CostMatrix();
    copy._bits = new Uint8Array(this._bits);
    return copy;
};
CostMatrix.prototype.serialize = function () { return 'ok'; };

let pathFinderSearchCalls = 0;
global.PathFinder = {
    CostMatrix: CostMatrix,
    search: function () {
        pathFinderSearchCalls++;
        return {path: [], incomplete: true};
    },
};
global.RawMemory = {};
global.Creep = function Creep() {};
global.PowerCreep = function PowerCreep() {};
global.Room = function Room() {};
global.Room.Terrain = function Terrain() {};
[
    'ConstructionSite', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'Resource', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});

const terrainMap = Object.create(null);
function terrainGet(roomName, x, y) {
    const t = terrainMap[roomName];
    return t ? (t[y * 50 + x] || 0) : 0;
}
function wallBox(roomName) {
    if (!terrainMap[roomName]) terrainMap[roomName] = new Uint8Array(2500);
    const t = terrainMap[roomName];
    for (let i = 0; i < 50; i++) {
        t[i] = 1;
        t[49 * 50 + i] = 1;
        t[i * 50] = 1;
        t[i * 50 + 49] = 1;
    }
}

global.Game = {
    time: 8000,
    cpu: {getUsed() { return 0; }, tickLimit: 500, limit: 20, bucket: 10000},
    map: {
        describeExits() { return {1: 'N', 3: 'E', 5: 'S', 7: 'W'}; },
        getRoomTerrain(roomName) { return {get: (x, y) => terrainGet(roomName, x, y)}; },
        getRoomLinearDistance() { return 1; },
        findRoute() { return []; },
        findExit() { throw new Error('findExit should not run'); },
    },
    rooms: {},
    creeps: {},
    getObjectById() { return null; },
};
global.roomExits = global.Game.map.describeExits;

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
        controller: {my: true, pos: {x: 25, y: 25, roomName: name}},
        spawns: [],
        extensions: [],
        towers: [],
        labs: [],
        containers: [],
    };
    room.getEventLog = function () { return []; };
    Game.rooms[name] = room;
    return room;
}

function makeCreep(name, x, y, room, extra) {
    const moves = [];
    const creep = Object.assign({
        name: name,
        id: name,
        pos: new RoomPosition(x, y, room.name),
        room: room,
        my: true,
        fatigue: 0,
        spawning: false,
        memory: {role: 'hauler'},
        body: [{type: 'move', hits: 100}, {type: 'carry', hits: 100}],
        hasActiveBodyparts(part) { return this.body.some((p) => p.type === part && p.hits); },
        move(dir) { moves.push(dir); return OK; },
    }, extra || {});
    creep._moves = moves;
    room.creeps.push(creep);
    Game.creeps[name] = creep;
    return creep;
}

function struct(type, x, y, roomName) {
    return {structureType: type, pos: {x: x, y: y, roomName: roomName}, my: true};
}

module.exports = {
    ROOT, DIR_DELTA, localRequire, makeRoom, makeCreep, struct, wallBox,
    pathFinderSearchCalls: () => pathFinderSearchCalls,
    resetSearchCalls() { pathFinderSearchCalls = 0; },
};
