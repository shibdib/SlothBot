'use strict';

// Regression: a waller on a road tile with a repair target in range should
// step onto the one off-road neighbor still in range. holdRangedWork must
// read the 3x3 with a single lookAtArea, not nine per-tile checkFor*/lookFor calls.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'default', 'prototypes', 'prototype.creep.js');

const DIRS = {
    1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1],
    5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1],
};
const BOTTOM = 5;

// Road everywhere in the 3x3 except (20,21), the only off-road tile in range.
function isRoad(x, y) {
    return !(x === 20 && y === 21);
}

function extractParkSegment(src) {
    const start = src.indexOf('function isHaulTrafficTile(');
    const end = src.indexOf('// Access tiles around bunker obstacles.');
    if (start < 0 || end < start) throw new Error('park segment markers not found in prototype.creep.js');
    return src.slice(start, end);
}

function buildWorld() {
    const stats = {lookAtArea: 0, perTile: 0};

    function makePos(x, y) {
        return {
            x: x,
            y: y,
            roomName: 'W1N1',
            getRangeTo(o) {
                const p = o.pos || o;
                return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
            },
            getAdjacentPosition(dir) {
                const d = DIRS[dir];
                return d ? makePos(this.x + d[0], this.y + d[1]) : null;
            },
            checkForRoad() { stats.perTile++; return isRoad(this.x, this.y); },
            checkForWall() { stats.perTile++; return false; },
            checkForObstacleStructure() { stats.perTile++; return false; },
            isExit() { stats.perTile++; return this.x === 0 || this.x === 49 || this.y === 0 || this.y === 49; },
            checkIfOutOfBounds() { stats.perTile++; return false; },
            lookFor() { stats.perTile++; return []; },
        };
    }

    const room = {
        name: 'W1N1',
        spawns: [],
        lookAtArea(top, left, bottom, right) {
            stats.lookAtArea++;
            const out = [];
            for (let y = top; y <= bottom; y++) {
                for (let x = left; x <= right; x++) {
                    out.push({type: 'terrain', terrain: 'plain', x: x, y: y});
                    if (isRoad(x, y)) {
                        out.push({type: 'structure', structure: {structureType: 'road'}, x: x, y: y});
                    }
                }
            }
            return out;
        },
    };

    return {stats: stats, makePos: makePos, room: room};
}

function runHoldRangedWork() {
    const src = fs.readFileSync(SRC, 'utf8');
    const segment = extractParkSegment(src);
    const world = buildWorld();
    const moves = [];
    const creep = {
        id: 'waller1',
        name: 'waller1',
        memory: {},
        fatigue: 0,
        room: world.room,
        pos: world.makePos(20, 20),
        move(dir) {
            moves.push(dir);
            return 0;
        },
    };
    const target = {pos: world.makePos(22, 20)};

    const sandbox = {
        Creep: function Creep() {},
        Game: {time: 1000},
        OK: 0,
        ERR_TIRED: -11,
        STRUCTURE_ROAD: 'road',
        OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'wall', 'constructedWall', 'tower', 'storage', 'terminal'],
        isTileWalkable: () => true,
        clearShibMove() {},
        markMoveBlocked() {},
        spawnApronRange: () => 99,
        ownedHubPos: () => null,
    };
    vm.createContext(sandbox);
    vm.runInContext(segment, sandbox);

    const ok = sandbox.Creep.prototype.holdRangedWork.call(creep, target, 3);
    return {ok: ok, moves: moves, stats: world.stats};
}

function main() {
    const r = runHoldRangedWork();
    assert.strictEqual(r.ok, true, 'holdRangedWork should step off the road');
    assert.strictEqual(r.stats.lookAtArea, 1,
        'expected exactly one area look, got ' + r.stats.lookAtArea);
    assert.strictEqual(r.stats.perTile, 0,
        'expected no per-tile lookups, got ' + r.stats.perTile);
    assert.deepStrictEqual(r.moves, [BOTTOM], 'expected one move onto (20,21)');
    const dest = {x: 20, y: 21};
    assert.ok(Math.max(Math.abs(dest.x - 22), Math.abs(dest.y - 20)) <= 3,
        'destination must stay within range 3 of the repair target');
    console.log('hold-ranged-work-area-harness: ok');
}

main();
