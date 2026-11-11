/*
 * Local checks for the pathing helpers that do not need the Screeps VM.
 * Run: node test/pathing-harness.js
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

const TOP = 1;
const TOP_RIGHT = 2;
const RIGHT = 3;
const BOTTOM_RIGHT = 4;
const BOTTOM = 5;
const BOTTOM_LEFT = 6;
const LEFT = 7;
const TOP_LEFT = 8;
const TERRAIN_MASK_WALL = 1;
const STRUCTURE_WALL = 'constructedWall';
const OBSTACLE_OBJECT_TYPES = ['constructedWall', 'spawn', 'extension', 'link', 'storage', 'tower', 'observer', 'powerSpawn', 'lab', 'terminal', 'nuker', 'factory'];

const findExitCalls = [];
const terrain = {
    get() {
        return 0;
    },
};

global.TOP = TOP;
global.TOP_RIGHT = TOP_RIGHT;
global.RIGHT = RIGHT;
global.BOTTOM_RIGHT = BOTTOM_RIGHT;
global.BOTTOM = BOTTOM;
global.BOTTOM_LEFT = BOTTOM_LEFT;
global.LEFT = LEFT;
global.TOP_LEFT = TOP_LEFT;
global.TERRAIN_MASK_WALL = TERRAIN_MASK_WALL;
global.STRUCTURE_WALL = STRUCTURE_WALL;
global.OBSTACLE_OBJECT_TYPES = OBSTACLE_OBJECT_TYPES;
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.COMBAT_ROLES = ['attacker', 'defender', 'longbow'];
global.CREEP_LIFE_TIME = 1500;
global.FIND_EXIT_TOP = 1;
global.FIND_EXIT_RIGHT = 3;
global.FIND_EXIT_BOTTOM = 5;
global.FIND_EXIT_LEFT = 7;

function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
global.RoomPosition = RoomPosition;
global.PathFinder = {CostMatrix: function CostMatrix() {}};
global.RawMemory = {};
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
    time: 1000,
    market: {},
    cpu: {getUsed() { return 0; }, tickLimit: 500},
    map: {
        describeExits(roomName) {
            const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
            if (!m) return null;
            let x = parseInt(m[2], 10);
            let y = parseInt(m[4], 10);
            if (m[1] === 'W') x = -x - 1;
            if (m[3] === 'S') y = -y - 1;
            const name = (nx, ny) => (nx < 0 ? 'W' + (-nx - 1) : 'E' + nx) + (ny < 0 ? 'S' + (-ny - 1) : 'N' + ny);
            return {
                1: name(x, y + 1),
                3: name(x + 1, y),
                5: name(x, y - 1),
                7: name(x - 1, y),
            };
        },
        findExit() {
            findExitCalls.push(Array.from(arguments));
            throw new Error('findExit should not run on the hop path');
        },
        getRoomTerrain() {
            return terrain;
        },
        getRoomLinearDistance() {
            return 1;
        },
    },
    rooms: {},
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

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathUtils = localRequire('pathUtils');
const pathRoute = localRequire('pathRoute');
const pathState = localRequire('pathState');
const pathMove = localRequire('pathMove');
const cpuWatch = localRequire('module.cpuWatch');

assert(pathRoute.exitDirToNeighbor('E1N1', 'E2N1') === RIGHT, 'east neighbor is RIGHT');
assert(pathRoute.exitDirToNeighbor('E1N1', 'E1N2') === TOP, 'north neighbor is TOP');
assert(pathRoute.exitDirToNeighbor('E1N1', 'E5N1') === 0, 'non-adjacent is not a shared edge');
assert(findExitCalls.length === 0, 'describeExits path did not call findExit');

assert(pathRoute.cardinalToward('E1N1', 'E5N1') === RIGHT, 'far east is RIGHT');
assert(pathRoute.cardinalToward('E1N1', 'E1N5') === TOP, 'far north is TOP');
assert(pathRoute.cardinalToward('E35S17', 'E37S16') === RIGHT, 'E37S16 is east of E35S17 on the larger axis');

assert(pathRoute.preferredExitAlong(RIGHT, 'E2N1', 'E2N2') === 8, 'north look-ahead prefers the top of an east exit');
assert(pathRoute.preferredExitAlong(RIGHT, 'E2N1', 'E9N9') === 25, 'non-adjacent look-ahead stays centered');
assert(findExitCalls.length === 0, 'preferred exit did not call findExit');

const creep = {
    body: [
        {type: 'work'}, {type: 'work'}, {type: 'carry'}, {type: 'move'},
    ],
};
assert(pathUtils.bodyMoveWeight(creep) === 2, 'body weight counts work only');
creep.body.push({type: 'attack'});
assert(pathUtils.bodyMoveWeight(creep) === 2, 'body weight stays cached for the creep');

assert(pathMove.searchHeuristic({memory: {role: 'hauler'}}, {roomName: 'E1N1'}, {roomName: 'E1N1'}, {}) === 1.2,
    'economy search uses 1.2');
assert(pathMove.searchHeuristic({memory: {role: 'attacker'}}, {roomName: 'E1N1'}, {roomName: 'E1N1'}, {}) === 1,
    'combat role stays optimal');
assert(pathMove.searchHeuristic({memory: {role: 'hauler', operation: 'remoteDenial'}}, {roomName: 'E1N1'}, {roomName: 'E1N1'}, {}) === 1,
    'operation travel stays optimal');
assert(pathMove.searchHeuristic({memory: {role: 'hauler'}}, {roomName: 'E1N1'}, {roomName: 'E1N1'}, {flee: true}) === 1,
    'flee stays optimal');
assert(pathMove.searchHeuristic({memory: {role: 'hauler'}}, {roomName: 'E1N1'}, {roomName: 'E1N1'}, {heuristicWeight: 1}) === 1,
    'caller weight wins');
global.isSourceKeeperRoomName = (name) => name === 'E6S6';
assert(pathMove.searchHeuristic({memory: {role: 'remoteHauler'}}, {roomName: 'E6S6'}, {roomName: 'E6S5'}, {}) === 1,
    'source keeper room stays optimal');

const blocked = [];
for (let y = 1; y < 49; y++) {
    if (y === 10) continue;
    blocked.push({pos: {x: 49, y: y}});
}
global.Game.rooms.E1N1 = {
    name: 'E1N1',
    impassibleStructures: blocked,
    constructionSites: [],
};
const hop = pathRoute.exitHopTarget('E1N1', 'E2N1', {x: 10, y: 10, roomName: 'E1N1'}, 'E2N2');
assert(hop && hop.exitDir === RIGHT, 'hop exit is the shared edge');
assert(hop.goals.length === 1 && hop.goals[0].pos.x === 49 && hop.goals[0].pos.y === 10, 'blocked exits leave the open tile');
assert(hop.onExit === false, 'interior creep is not on the exit');
const again = pathRoute.exitHopTarget('E1N1', 'E2N1', {x: 49, y: 10, roomName: 'E1N1'}, 'E2N2');
assert(again.goals[0].pos === hop.goals[0].pos, 'same-tick hop reuses the goal');
assert(again.onExit === true, 'edge creep is on the exit');
assert(findExitCalls.length === 0, 'exit hop did not call findExit');

global.Game.rooms.E1N1.constructionSites = [{structureType: STRUCTURE_WALL, pos: {x: 49, y: 10}}];
global.Game.rooms.E1N1._walkExitTick = 0;
global.Game.time = 1001;
const sealed = pathRoute.exitHopTarget('E1N1', 'E2N1', {x: 10, y: 10, roomName: 'E1N1'}, 'E2N2');
assert(sealed && sealed.goals.length > 1, 'a fully sealed edge falls back to terrain exits');

pathState.notePath('cacheHits');
pathState.notePath('cacheHits');
pathState.notePath('routeFinds');
assert(pathState.PATH_TICKS.cacheHits === 2 && pathState.PATH_TICKS.routeFinds === 1, 'counters add on the same tick');
global.Game.time = 1002;
pathState.notePath('arrived');
assert(pathState.PATH_TICKS.arrived === 1 && pathState.PATH_TICKS.cacheHits === 0, 'counters reset on the next tick');

const snap = cpuWatch.pathingSnapshot();
assert(snap.arrived === 1 && snap.searches === 0 && snap.cpu === 0, 'snapshot reads the tick bag without a search');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('pathing harness ok');
