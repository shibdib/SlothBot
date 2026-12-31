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

// Preload the full standard Screeps constants list (no hand-written partial list).
require('./screeps-globals.js');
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
// Budgets escalate hop < economy maze cap < full maze budget, so one retry
// always raises an economy search.
assert.ok(pathUtils.HOP_MAXOPS < pathUtils.ECON_MAZE_MAXOPS);
assert.ok(pathUtils.ECON_MAZE_MAXOPS < 12000);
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

 // Combat hop keeps the full maze budget it is given (no economy hop cap).
cap = pathUtils.mazeOpsCapForSearch(needsMaze, false, true, MAZE_MAXOPS);
assert.strictEqual(cap, MAZE_MAXOPS);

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

// A combat mover is limited only by the full maze budget it is given.
assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, false, false, 5000), 5000);

// An economy hop is not raised by the cap helper on its first search
// (shibPath's _mazeOpsRetry escalation raises a retry); a combat hop
// keeps the full budget.
assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, true, true, 99999), 0);
assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, false, true, 99999), 99999);

// The economy cap never follows the full maze budget.
assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, true, false, 99999), 3000);

// Hops in rooms without obstacles are never raised, for any mover type.
assert.strictEqual(pathUtils.mazeOpsCapForSearch(false, true, true, 99999), 0);
assert.strictEqual(pathUtils.mazeOpsCapForSearch(false, false, true, 99999), 0);

// Harnesses layer call-counting overrides over the real module with a spread;
// the cap helper must survive that layering so pathMove.js can destructure it.
const layered = Object.assign({}, pathUtils, {getMoveWeight: () => {}});
assert.strictEqual(layered.mazeOpsCapForSearch, pathUtils.mazeOpsCapForSearch,
    'spread-layered pathUtils must keep mazeOpsCapForSearch');

// The economy cap never exceeds ECON_MAZE_MAXOPS for any full budget, and an
// economy hop is never raised by the helper. A combat mover (hop or main)
// always keeps the full budget it is handed.
for (const full of [3000, 12000, 99999]) {
    assert.ok(pathUtils.mazeOpsCapForSearch(true, true, false, full) <= pathUtils.ECON_MAZE_MAXOPS,
        'economy main cap must stay <= ECON_MAZE_MAXOPS for budget ' + full);
    assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, true, true, full), 0);
    assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, false, true, full), full);
    assert.strictEqual(pathUtils.mazeOpsCapForSearch(true, false, false, full), full);
}

console.log('pathfinder-maze-ops: ok');
