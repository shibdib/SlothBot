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
// Controller caps read by getExtensionDeficit and the special-deferral gate.
global.CONTROLLER_STRUCTURES = {
    extension: {1: 0, 2: 5, 3: 10, 4: 20, 5: 30, 6: 40, 7: 50, 8: 60},
    lab: {1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 3, 7: 6, 8: 10},
};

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

// ---- #338 pattern: tick-CPU deferral mid compact pass ----
{
    const ps = require('planState');
    const realBudget = ps.cpuBudgetExhausted;
    let tripped = false;
    ps.cpuBudgetExhausted = () => tripped;

    Object.assign(global, {FIND_EXIT: 'exit', TOP: 1, RIGHT: 3, BOTTOM: 5, LEFT: 7});
    if (typeof global.OBSTACLE_OBJECT_TYPES === 'undefined') {
        global.OBSTACLE_OBJECT_TYPES = ['spawn', 'extension', 'link', 'storage', 'tower', 'observer',
            'powerSpawn', 'lab', 'terminal', 'factory', 'nuker', 'constructedWall'];
    }
    global.RoomPosition = function (x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    };
    RoomPosition.prototype.checkForWall = function () { return false; };
    RoomPosition.prototype.checkForImpassible = function () { return false; };
    RoomPosition.prototype.checkForConstructionSites = function () { return false; };
    RoomPosition.prototype.checkForAllStructure = function () { return false; };
    RoomPosition.prototype.lookFor = function () { return []; };
    RoomPosition.prototype.findClosestByRange = function () { return null; };
    RoomPosition.prototype.getRangeTo = function (o) {
        const p = o.pos || o;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    };
    Game.map.describeExits = () => ({1: 'W1N2', 3: 'W0N1', 5: 'W1N0', 7: 'W2N1'});

    const mkRoom = (name) => ({
        name,
        hub: {x: 25, y: 25},
        memory: {dynamicLayout: true, compactPack: true},
        controller: {level: 6, my: true, pos: {x: 40, y: 40}},
        sources: [{id: 's1', pos: {x: 8, y: 8}}],
        mineral: null,
        spawns: [{name: 'Spawn1', pos: {x: 24, y: 24}}],
        structures: [],
        constructionSites: [],
        extensions: [],
        find() { return []; },
    });
    const keysOf = (tiles) => tiles.map((p) => p.x + ',' + p.y).sort();

    // uninterrupted reference pass
    Game.time = 100;
    tripped = false;
    const full = keysOf(G.getExtensionPositions(mkRoom('W1N1')));
    assert.ok(full.length > 0, 'uninterrupted compact pass places extensions');

    // a complete layout is cached; a deferred pass keeps it
    const roomB = mkRoom('W2N2');
    Game.time = 101;
    tripped = false;
    const before = keysOf(G.getExtensionPositions(roomB));
    assert.ok(before.length > 0, 'first pass for W2N2 completes');
    Game.time = 102;
    tripped = true;
    const kept = keysOf(G.getExtensionPositions(roomB));
    assert.deepStrictEqual(kept, before, 'deferred pass keeps the previous complete layout');

    // a fresh room has nothing to keep: empty, deferred, nothing persisted
    const roomC = mkRoom('W3N3');
    Game.time = 103;
    tripped = true;
    G.getExtensionPositions(roomC);
    assert.strictEqual(roomC._extensionDeferred, 103, 'deferred marker set');
    const pk = roomC.memory.plan && roomC.memory.plan.layers && roomC.memory.plan.layers.extensions
        && roomC.memory.plan.layers.extensions.packed;
    assert.ok(!pk || pk.length === 0, 'no partial pack persisted');

    // budget restored: same tiles as the uninterrupted run
    Game.time = 104;
    tripped = false;
    const again = keysOf(G.getExtensionPositions(mkRoom('W4N4')));
    assert.deepStrictEqual(again, full, 'restored budget reproduces the uninterrupted tiles');

    ps.cpuBudgetExhausted = realBudget;
}

console.log('compact-cross-harness ok');
