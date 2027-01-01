'use strict';
/**
 * defense-civilian-fire on the live bunker stamp (dojo 34b1b3b6).
 * civHaul2 (29,23) and civDrone1 (27,24) sit in the road weave; PathFinder
 * flee without a structure matrix walks through extensions and the engine
 * cancels the move, so they stay in range 3 of the kiter at 28,22.
 *
 * Run: node test/civilian-bunker-flee-harness.js
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const hd = require(path.join(__dirname, '../default/modules/module.homeDefense.js'));

const HUB = {x: 25, y: 25};
const KITER = {x: 28, y: 22, ranged: true};
const HAUL1 = {x: 30, y: 22};
const HAUL2 = {x: 29, y: 23};
const DRONE = {x: 27, y: 24};
const STORAGE = {x: 26, y: 25};

// Offsets copied from default/modules/roomPlanner/planTemplates.js bunkerTemplate
// and screeps-dojo lib/bunkerStamp.js (towers sit on six of the roads).
const SPAWN_OFF = [[-1, -1], [0, -1], [1, -1]];
const CORE = [
    [5, 5], [0, 2], [-1, 0], [1, 0], [-1, 1], [1, 1], [0, 1],
];
const EXTENSION_OFF = [
    [5, 0], [-5, 0], [2, 0], [-2, 0],
    [3, 1], [4, 1], [-3, 1], [-4, 1],
    [2, 2], [3, 2], [5, 2], [-2, 2], [-3, 2], [-5, 2],
    [1, 3], [-1, 3], [4, 3], [-4, 3],
    [1, 4], [2, 4], [3, 4], [5, 4], [-1, 4], [-2, 4], [-3, 4], [-5, 4],
    [1, 5], [2, 5], [4, 5], [-1, 5], [-2, 5], [-4, 5],
    [3, -1], [4, -1], [-3, -1], [-4, -1],
    [2, -2], [3, -2], [5, -2], [-2, -2], [-3, -2], [-5, -2],
    [1, -3], [-1, -3], [4, -3], [-4, -3],
    [1, -4], [2, -4], [3, -4], [5, -4], [-1, -4], [-2, -4], [-3, -4], [-5, -4],
    [1, -5], [2, -5], [4, -5], [-1, -5], [-2, -5], [-4, -5],
];
const TOWER_OFF = [
    [3, 0], [-3, 0], [5, 1], [-5, 1], [4, 2], [-4, 2],
];

function bunkerBlocked(hub) {
    const h = hub || HUB;
    const keys = new Set();
    const add = (dx, dy) => keys.add((h.x + dx) + ',' + (h.y + dy));
    for (let i = 0; i < SPAWN_OFF.length; i++) add(SPAWN_OFF[i][0], SPAWN_OFF[i][1]);
    for (let i = 0; i < CORE.length; i++) add(CORE[i][0], CORE[i][1]);
    for (let i = 0; i < EXTENSION_OFF.length; i++) add(EXTENSION_OFF[i][0], EXTENSION_OFF[i][1]);
    for (let i = 0; i < TOWER_OFF.length; i++) add(TOWER_OFF[i][0], TOWER_OFF[i][1]);
    return keys;
}

function chebyshev(a, b) {
    return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}

function maxRangeNeighbors(pos, hostile) {
    const dirs = [
        [-1, -1], [0, -1], [1, -1],
        [-1, 0],           [1, 0],
        [-1, 1],  [0, 1],  [1, 1],
    ];
    let bestRange = -1;
    const hits = [];
    for (let i = 0; i < dirs.length; i++) {
        const next = {x: pos.x + dirs[i][0], y: pos.y + dirs[i][1]};
        const range = chebyshev(next, hostile);
        if (range < bestRange) continue;
        if (range > bestRange) {
            bestRange = range;
            hits.length = 0;
        }
        hits.push(next);
    }
    return hits;
}

function fleeUntilClear(start, hostiles, blocked) {
    let pos = {x: start.x, y: start.y};
    const path = [{x: pos.x, y: pos.y}];
    for (let i = 0; i < 10; i++) {
        if (chebyshev(pos, hostiles[0]) > 3) return path;
        const step = hd.civilianFleeStep({
            x: pos.x, y: pos.y, hostiles: hostiles,
            isBlocked: (x, y) => blocked.has(x + ',' + y),
        });
        assert.ok(step, start.name + ' stuck in fire at ' + pos.x + ',' + pos.y);
        assert.ok(!blocked.has(step.x + ',' + step.y),
            start.name + ' stepped onto a bunker obstacle at ' + step.x + ',' + step.y);
        assert.ok(chebyshev(step, hostiles[0]) >= chebyshev(pos, hostiles[0]),
            start.name + ' closed on the kiter');
        pos = step;
        path.push({x: pos.x, y: pos.y});
    }
    assert.fail(start.name + ' still in range 3 after 10 steps at ' + pos.x + ',' + pos.y);
    return path;
}

function testLayoutMatchesScenario() {
    const blocked = bunkerBlocked();
    assert.ok(blocked.has(STORAGE.x + ',' + STORAGE.y), 'storage (26,25) is an obstacle');
    assert.ok(!blocked.has(HAUL1.x + ',' + HAUL1.y), 'civHaul1 stands on a road');
    assert.ok(!blocked.has(HAUL2.x + ',' + HAUL2.y), 'civHaul2 stands on a road');
    assert.ok(!blocked.has(DRONE.x + ',' + DRONE.y), 'civDrone1 stands on a road');
    assert.ok(!blocked.has(KITER.x + ',' + KITER.y), 'kiter stands on a road');
    assert.strictEqual(chebyshev(HAUL2, KITER), 1, 'civHaul2 starts at range 1');
    assert.strictEqual(chebyshev(DRONE, KITER), 2, 'civDrone1 starts at range 2');
    assert.strictEqual(chebyshev(STORAGE, KITER), 3, 'storage is range 3 of the kiter (hub flee skipped)');
}

function testStructureBlindFleeHitsExtensions() {
    const blocked = bunkerBlocked();
    const isBlocked = (x, y) => blocked.has(x + ',' + y);
    for (const start of [HAUL2, DRONE]) {
        const candidates = maxRangeNeighbors(start, KITER);
        assert.ok(candidates.some((p) => blocked.has(p.x + ',' + p.y)),
            start.x + ',' + start.y + ' has a structure-blind flee step onto an extension');
        const step = hd.civilianFleeStep({x: start.x, y: start.y, hostiles: [KITER], isBlocked: isBlocked});
        assert.ok(step, 'walkable flee from ' + start.x + ',' + start.y);
        assert.ok(!blocked.has(step.x + ',' + step.y),
            'civilianFleeStep stays on the road weave at ' + step.x + ',' + step.y);
    }
}

function testWalkableFleeLeavesRangeThree() {
    const blocked = bunkerBlocked();
    const hostiles = [KITER];
    const haul2 = fleeUntilClear({name: 'civHaul2', x: HAUL2.x, y: HAUL2.y}, hostiles, blocked);
    const drone = fleeUntilClear({name: 'civDrone1', x: DRONE.x, y: DRONE.y}, hostiles, blocked);
    const haul1 = fleeUntilClear({name: 'civHaul1', x: HAUL1.x, y: HAUL1.y}, hostiles, blocked);
    assert.ok(chebyshev(haul2[haul2.length - 1], KITER) > 3);
    assert.ok(chebyshev(drone[drone.length - 1], KITER) > 3);
    assert.ok(chebyshev(haul1[haul1.length - 1], KITER) > 3);
}

function testLeaveFireUsesWalkableStep() {
    const combat = fs.readFileSync(path.join(__dirname, '../default/prototypes/prototype.creepCombat.js'), 'utf8');
    const leave = combat.slice(combat.indexOf('Creep.prototype.civilianLeaveFire'),
        combat.indexOf('function civilianLocalThreat'));
    assert.ok(/civilianFleeStep/.test(leave), 'civilianLeaveFire uses the walkable bunker step');
    assert.ok(!/PathFinder\.search/.test(leave), 'civilianLeaveFire does not PathFinder through extensions');
}

testLayoutMatchesScenario();
testStructureBlindFleeHitsExtensions();
testWalkableFleeLeavesRangeThree();
testLeaveFireUsesWalkableStep();
console.log('civilian-bunker-flee-harness: ok');
