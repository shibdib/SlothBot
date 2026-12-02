/*
 * Compact dynamic pack: crosses (a plus of five extensions) need their centre
 * to count as fillable from a diagonal stand. The stand checks used to look at
 * cardinal neighbours only, which rejected every cross centre and left the
 * compact pack as pure checkerboard (E44S23 rebuild render, Dec 2026).
 * No Screeps VM. Run: node test/compact-cross-harness.js
 */
'use strict';

const assert = require('assert');
require('./screeps-resolve');

Object.assign(global, {
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_STORAGE: 'storage', STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_TOWER: 'tower', STRUCTURE_EXTENSION: 'extension', STRUCTURE_ROAD: 'road',
    STRUCTURE_LINK: 'link', STRUCTURE_CONTAINER: 'container', STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_FACTORY: 'factory', STRUCTURE_POWER_SPAWN: 'powerSpawn', STRUCTURE_NUKER: 'nuker',
    STRUCTURE_LAB: 'lab', STRUCTURE_RAMPART: 'rampart', STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_EXTRACTOR: 'extractor', RESOURCE_ENERGY: 'energy', OK: 0,
    TERRAIN_MASK_WALL: 1, TERRAIN_MASK_SWAMP: 2,
    LOOK_STRUCTURES: 'structure', LOOK_CONSTRUCTION_SITES: 'constructionSite', MY_USERNAME: 'me',
});
global.log = {a() {}, d() {}, e() {}};
global.Game = {time: 1, cpu: {getUsed() { return 0; }}, rooms: {}, map: {getRoomTerrain: () => ({get: () => 0})}};
global.Memory = {rooms: {}};

const G = require('planGeomExtensions');
const key = (x, y) => x + ',' + y;

// a cross at (10,10): centre plus four arms
const cross = new Set([key(10, 10), key(9, 10), key(11, 10), key(10, 9), key(10, 11)]);
const blocked = new Set();
// the walk around the cross: every tile within range 2 that is not an arm
const reached = new Set();
for (let x = 7; x <= 13; x++) {
    for (let y = 7; y <= 13; y++) if (!cross.has(key(x, y))) reached.add(key(x, y));
}

assert.strictEqual(G.extensionHasWalkAccess(10, 10, blocked, cross), true,
    'cross centre keeps walk access through its diagonals');
assert.strictEqual(G.extensionHasReachedStand(10, 10, reached), true,
    'cross centre fills from a diagonal stand');
for (const [x, y] of [[9, 10], [11, 10], [10, 9], [10, 11]]) {
    assert.strictEqual(G.extensionHasReachedStand(x, y, reached), true, 'arm ' + key(x, y) + ' has a stand');
}

// fully enclosed tile: every neighbour is an extension or blocked
const ring = new Set(cross);
for (const [dx, dy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) blocked.add(key(10 + dx, 10 + dy));
assert.strictEqual(G.extensionHasWalkAccess(10, 10, blocked, ring), false, 'no open neighbour: no access');
const noStand = new Set(reached);
for (const [dx, dy] of [[1, 1], [-1, 1], [1, -1], [-1, -1]]) noStand.delete(key(10 + dx, 10 + dy));
assert.strictEqual(G.extensionHasReachedStand(10, 10, noStand), false, 'no reached neighbour: stranded');

// a diagonal-only stand still counts (transfer range is 1 in eight directions)
const one = new Set([key(11, 11)]);
assert.strictEqual(G.extensionHasReachedStand(10, 10, one), true, 'single diagonal stand');

console.log('compact-cross-harness ok');
