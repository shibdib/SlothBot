'use strict';
/*
 * A min-cut that runs over budget on every tick must keep its progress, finish,
 * and match the unbudgeted cut. No Screeps VM.
 * Run: node test/planner-mincut-resume-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

global.TERRAIN_MASK_WALL = 1;
// Keep the dead-end trim on for the sliced run, as in the unbudgeted run.
global.Memory = {constructionCheck: 1};
global.Game = {
    map: {
        getRoomTerrain() {
            return {
                get(x, y) {
                    const edge = x === 0 || y === 0 || x === 49 || y === 49;
                    const exit = y === 0 && x >= 20 && x <= 29;
                    return edge && !exit ? 1 : 0;
                },
            };
        },
    },
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'planState') return {enterPlannerUnit() {}};
    return originalLoad.apply(this, arguments);
};

const minCut = require(path.join(__dirname, '../default/misc/util.minCut.js'));

const tiles = [{x: 25, y: 25}, {x: 26, y: 25}, {x: 25, y: 26}];
const expected = minCut.GetCutTilesFromTiles('W1N1', tiles);
assert.ok(expected.length > 0, 'fixture needs a real cut');
minCut.resetCutJobs();

let checks = 0;
const shouldYield = () => ++checks > 200;
let result = {pending: true};
let ticks = 0;
while (result.pending && ticks < 5000) {
    checks = 0;
    ticks++;
    result = minCut.GetCutTilesFromTiles('W1N1', tiles, undefined, {shouldYield});
}

assert.ok(!result.pending, 'sliced min-cut finishes');
assert.ok(ticks > 1, 'budget forces more than one tick');
assert.deepStrictEqual(result, expected, 'sliced cut matches the unbudgeted cut');
console.log('planner-mincut-resume-harness: ok (ticks=' + ticks + ')');
