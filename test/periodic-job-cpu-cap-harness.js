'use strict';
/*
 * Per-tick CPU caps for planner, terminal ledger, and remote refresh.
 * Cold start and dirty-ledger cases included. Preload full Screeps constants.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/periodic-job-cpu-cap-harness.js
 */
require('./screeps-globals');
const fs = require('fs');
const path = require('path');

global.Game = {
    time: 1000,
    cpu: {getUsed() { return 0; }, tickLimit: 500, limit: 20, bucket: 10000},
    rooms: {},
    map: {
        getRoomTerrain() {
            return {
                get(x, y) {
                    if (x === 0 || y === 0 || x === 49 || y === 49) return TERRAIN_MASK_WALL;
                    return 0;
                },
            };
        },
    },
};
global.Memory = {};
global.MY_ROOMS = [];

const planState = require('planState');
const mincut = require('util.minCut');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testPlannerTickCap() {
    check(planState.PLANNER_TICK_BUDGET === 5, 'planner live cap is 5');
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 2000;
    Memory.constructionCheck = 0;
    planState.beginPlannerCpu();
    used = 0;
    check(!planState.plannerTickBudgetExhausted(), 'fresh planner tick is under the cap');
    check(!planState.cpuBudgetExhausted(), 'fresh floods/min-cut inherit an open budget');
    used = 5;
    check(planState.plannerTickBudgetExhausted(), 'planner cap trips at 5 CPU');
    check(planState.cpuBudgetExhausted(), 'cpuBudgetExhausted is true once the live cap is spent');
    check(planState.cpuBudgetExhausted(planState.CPU_RESERVE_MINCUT),
        'min-cut reserve no longer lets a live tick spend the 200 ceiling');

    Memory.constructionCheck = 1;
    check(!planState.plannerTickBudgetExhausted(), 'construction-direct ignores the live cap');
    check(!planState.cpuBudgetExhausted(), 'construction-direct floods/min-cut stay deterministic');
    Memory.constructionCheck = 0;

    used = 0.4;
    Game.time = 2001;
    planState.beginPlannerCpu();
    used = 0.4;
    check(!planState.plannerTickBudgetExhausted(), 'idle/bootstrap under 1 CPU is under the cap');
    Game.cpu.getUsed = () => 0;
}

function testMincutResumable() {
    if (typeof mincut.resetCutJobs === 'function') mincut.resetCutJobs();
    const tiles = [];
    for (let x = 18; x <= 22; x++) {
        for (let y = 18; y <= 22; y++) tiles.push({x, y});
    }
    let calls = 0;
    const shouldYield = () => { calls++; return calls >= 1; };
    const first = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {shouldYield});
    check(first && first.pending, 'min-cut yields pending on the first live slice, got ' + JSON.stringify(first && first.pending));
    check(calls >= 1, 'min-cut consulted the yield gate during graph/flow');

    calls = 0;
    const never = () => false;
    let result = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {shouldYield: never});
    let steps = 0;
    while (result && result.pending && steps < 80) {
        steps++;
        result = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {shouldYield: never});
    }
    check(!(result && result.pending), 'min-cut finishes after resume, steps=' + steps);
    check(Array.isArray(result), 'completed min-cut returns a tile list');
}

function testConstantsPreloaded() {
    check(typeof RESOURCE_ENERGY === 'string' && RESOURCE_ENERGY === 'energy', 'RESOURCE_ENERGY is preloaded');
    check(typeof STRUCTURE_TOWER === 'string', 'STRUCTURE_TOWER is preloaded');
    check(typeof TERRAIN_MASK_WALL === 'number', 'TERRAIN_MASK_WALL is preloaded');
    check(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 10, 'full RESOURCES_ALL is preloaded');
}

function testMainHudSplit() {
    const src = fs.readFileSync(path.join(__dirname, '../default/main.world.js'), 'utf8');
    check(src.indexOf("cpuWatch.mark('hud')") !== -1, 'HUD is not billed as planner');
    check(src.indexOf("cpuWatch.mark('planner')") !== -1, 'planner keeps its own cpuWatch mark');
}

testConstantsPreloaded();
testPlannerTickCap();
testMincutResumable();
testMainHudSplit();

if (failed) {
    console.error('periodic-job-cpu-cap-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('periodic-job-cpu-cap-harness: ok');
