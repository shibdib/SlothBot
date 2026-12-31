'use strict';
/*
 * Regression test: maze-ops cap must depend on search scope, not merely
 * on the origin room being flagged INTEL.obstacles.
 *
 * Run: node test/pathfinder-maze-ops.test.js
 * Fails on dev (no scope-aware cap; a hop / economy main search in an
 * obstacles room was raised above 3000 maxOps) and passes after the fix.
 * The cap helper tested here is the production decision shibPath applies
 * to PathFinder.search maxOps.
 */
const assert = require('assert');

// Preload the full standard Screeps constants list used by pathUtils.
global.OK = 0;
global.ERR_NOT_OWNER = -1;
global.ERR_NO_PATH = -2;
global.ERR_BUSY = -4;
global.ERR_NOT_FOUND = -5;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.ERR_TIRED = -11;
global.MOVE = 'move';
global.WORK = 'work';
global.CARRY = 'carry';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.CLAIM = 'claim';
global.TOUGH = 'tough';
global.RESOURCE_ENERGY = 'energy';
global.LOOK_STRUCTURES = 'structure';
global.LOOK_TERRAIN = 'terrain';
global.LOOK_CREEPS = 'creep';
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.CONTAINER_CAPACITY = 2000;
global.STRUCTURE_KEEPER_LAIR = 'keeperLair';
global.OBSTACLE_OBJECT_TYPES = [
    'spawn', 'extension', 'road', 'constructedWall', 'rampart', 'link', 'storage',
    'tower', 'observer', 'powerSpawn', 'extractor', 'lab', 'terminal', 'container',
    'nuker', 'factory', 'invaderCore', 'portal', 'controller', 'keeperLair', 'powerBank',
];
global.INTEL = {
    E1S1: {obstacles: true},
    E2S1: {},
    E3S1: {},
};
global.FRIENDLIES = [];
global.Game = {time: 1, creeps: {}, powerCreeps: {}};
global.Memory = {creeps: {}, powerCreeps: {}};

const pathUtils = require('../default/modules/pathFinder/pathUtils');

assert.strictEqual(pathUtils.HOP_MAXOPS, 2000);
assert.strictEqual(pathUtils.ECON_MAZE_MAXOPS, 3000);
assert.strictEqual(pathUtils.roomNeedsMazeOps('E1S1'), true);
assert.strictEqual(pathUtils.roomNeedsMazeOps('E2S1'), false);

assert.strictEqual(
    typeof pathUtils.mazeOpsCapForSearch, 'function',
    'mazeOpsCapForSearch must exist (scope-aware maze cap)');

const MAZE_MAXOPS = 12000;
const needsMaze = pathUtils.roomNeedsMazeOps('E1S1');

// Stub PathFinder.search to record maxOps, mirroring shibPath applying
// the cap with Math.max(baseMaxOps, cap).
const recordedMaxOps = [];
global.PathFinder = {
    search: function (from, goals, opts) {
        recordedMaxOps.push(opts.maxOps);
        return {path: [], incomplete: false, ops: 0, cost: 0};
    },
};
function recordedSearchMaxOps(baseMaxOps, cap) {
    const opts = {maxOps: baseMaxOps};
    if (cap) opts.maxOps = Math.max(opts.maxOps || 0, cap);
    global.PathFinder.search(null, null, opts);
    return recordedMaxOps[recordedMaxOps.length - 1];
}

// Hop search in an obstacles room (economy hauler): no maze raise at all,
// so the hop cap set by applyLongDistanceHop stands.
let cap = pathUtils.mazeOpsCapForSearch(needsMaze, true, true, MAZE_MAXOPS);
assert.strictEqual(cap, 0);
assert.strictEqual(recordedSearchMaxOps(pathUtils.HOP_MAXOPS, cap), 2000);
assert.ok(recordedSearchMaxOps(pathUtils.HOP_MAXOPS, cap) <= 3000);

// 2-room fallback hop (base 2500) is also a hop search.
cap = pathUtils.mazeOpsCapForSearch(needsMaze, true, true, MAZE_MAXOPS);
assert.ok(recordedSearchMaxOps(2500, cap) <= 3000);

// Combat hop: scope still wins over the obstacles flag.
cap = pathUtils.mazeOpsCapForSearch(needsMaze, false, true, MAZE_MAXOPS);
assert.strictEqual(cap, 0);

// Main multi-room economy search in an obstacles room: capped at 3000.
cap = pathUtils.mazeOpsCapForSearch(needsMaze, true, false, MAZE_MAXOPS);
assert.strictEqual(cap, 3000);
assert.ok(recordedSearchMaxOps(1500, cap) <= 3000);

// Combat multi-room search unchanged: full maze ops.
cap = pathUtils.mazeOpsCapForSearch(needsMaze, false, false, MAZE_MAXOPS);
assert.strictEqual(cap, MAZE_MAXOPS);

// No maze need: no raise for either mover type.
assert.strictEqual(pathUtils.mazeOpsCapForSearch(false, true, false, MAZE_MAXOPS), 0);
assert.strictEqual(pathUtils.mazeOpsCapForSearch(false, false, false, MAZE_MAXOPS), 0);

console.log('pathfinder-maze-ops: ok');
