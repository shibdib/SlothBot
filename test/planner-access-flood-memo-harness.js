'use strict';
/*
 * A flood cut by the CPU budget resumes on the next call and ends with the same
 * result as an uncut walk. Run: node test/planner-access-flood-memo-harness.js
 */
const assert = require('assert');
const Module = require('module');
const path = require('path');

global.TERRAIN_MASK_WALL = 1;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_CONTAINER = 'container';

let exhausted = false;
const planState = {
    CPU_RESERVE_BFS: 60,
    CPU_RESERVE_FLOOD: 90,
    cpuBudgetExhausted: () => exhausted,
    floodBackedOff: () => false,
    noteFloodCut() {},
    noteDeferred() {},
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'planState') return planState;
    return originalLoad.apply(this, arguments);
};

const modPath = path.resolve(__dirname, '../default/modules/roomPlanner/planAccess.js');

function freshModule() {
    delete require.cache[modPath];
    return require(modPath);
}

const seeds = [{x: 25, y: 25}];
const base = freshModule().floodMeta(seeds, new Set(), null);

const access = freshModule();
exhausted = true;
let calls = 0;
let result;
do {
    result = access.floodMeta(seeds, new Set(), null);
    calls++;
} while (result.cut && calls < 20);

assert.strictEqual(result.cut, false, 'flood must finish across over-budget calls');
assert.ok(calls > 1, 'the budget must have cut the walk at least once');
assert.deepStrictEqual(result.dist, base.dist, 'resumed distances match the uncut walk');
assert.deepStrictEqual(result.parent, base.parent, 'resumed paths match the uncut walk');
assert.strictEqual(access.floodMeta(seeds, new Set(), null), result, 'a finished flood is not redone');

console.log('planner-access-flood-memo-harness: ok');
