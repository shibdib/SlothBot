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

function testMincutYieldsPerTerrainColumn() {
    if (typeof mincut.resetCutJobs === 'function') mincut.resetCutJobs();
    let used = 0;
    const inner = Game.map.getRoomTerrain();
    Game.map.getRoomTerrain = function () {
        return {
            get(x, y) {
                used += 0.2;
                return inner.get(x, y);
            },
        };
    };
    Game.cpu.getUsed = () => used;
    Game.time = 3100;
    Memory.constructionCheck = 0;
    planState.beginPlannerCpu();
    used = 0;
    const tiles = [{x: 20, y: 20}];
    const first = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {
        shouldYield: () => planState.plannerTickBudgetExhausted(),
    });
    check(first && first.pending, 'min-cut yields during terrain fill once getUsed hits the 5 CPU cap');
    check(used >= 5 && used < 12, 'min-cut returns once over budget, used=' + used);
    Game.map.getRoomTerrain = function () { return inner; };
    Game.cpu.getUsed = () => 0;
}

function testMincutDoesNotRefillTerrain() {
    if (typeof mincut.resetCutJobs === 'function') mincut.resetCutJobs();
    const inner = Game.map.getRoomTerrain();
    let col0 = 0;
    let used = 0;
    Game.map.getRoomTerrain = function () {
        return {
            get(x, y) {
                used += 0.2;
                if (x === 0) col0++;
                return inner.get(x, y);
            },
        };
    };
    Game.cpu.getUsed = () => used;
    Game.time = 3200;
    Memory.constructionCheck = 0;
    planState.beginPlannerCpu();
    used = 0;
    col0 = 0;
    const tiles = [{x: 20, y: 20}, {x: 21, y: 21}];
    const first = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {
        shouldYield: () => planState.plannerTickBudgetExhausted(),
    });
    check(first && first.pending, 'first terrain slice yields pending');
    check(col0 > 0, 'first slice reads column 0, col0=' + col0);
    const firstCol0 = col0;
    used = 0;
    planState.beginPlannerCpu();
    used = 0;
    const second = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {
        shouldYield: () => planState.plannerTickBudgetExhausted(),
    });
    check(second && second.pending, 'second terrain slice yields pending');
    check(col0 === firstCol0, 'resumed slice does not refill column 0, col0=' + col0 + ' first=' + firstCol0);
    Game.map.getRoomTerrain = function () { return inner; };
    Game.cpu.getUsed = () => 0;
}

function testMincutJobKeyIgnoresTileOrder() {
    if (typeof mincut.resetCutJobs === 'function') mincut.resetCutJobs();
    const inner = Game.map.getRoomTerrain();
    let col0 = 0;
    let used = 0;
    Game.map.getRoomTerrain = function () {
        return {
            get(x, y) {
                used += 0.2;
                if (x === 0) col0++;
                return inner.get(x, y);
            },
        };
    };
    Game.cpu.getUsed = () => used;
    Game.time = 3300;
    Memory.constructionCheck = 0;
    planState.beginPlannerCpu();
    used = 0;
    col0 = 0;
    const tiles = [{x: 20, y: 20}, {x: 21, y: 21}];
    const first = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {
        shouldYield: () => planState.plannerTickBudgetExhausted(),
    });
    check(first && first.pending, 'order-stable first slice pending');
    const firstCol0 = col0;
    used = 0;
    planState.beginPlannerCpu();
    used = 0;
    const reversed = [{x: 21, y: 21}, {x: 20, y: 20}];
    const second = mincut.GetCutTilesFromTiles('W1N1', reversed, undefined, {
        shouldYield: () => planState.plannerTickBudgetExhausted(),
    });
    check(second && second.pending, 'reversed tiles still resume the same job');
    check(col0 === firstCol0, 'reversed tiles do not restart terrain, col0=' + col0);
    Game.map.getRoomTerrain = function () { return inner; };
    Game.cpu.getUsed = () => 0;
}

function testMincutYieldsWhenBudgetSpent() {
    if (typeof mincut.resetCutJobs === 'function') mincut.resetCutJobs();
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 3000;
    Memory.constructionCheck = 0;
    planState.beginPlannerCpu();
    used = 5;
    const tiles = [];
    for (let x = 18; x <= 22; x++) {
        for (let y = 18; y <= 22; y++) tiles.push({x, y});
    }
    const result = mincut.GetCutTilesFromTiles('W1N1', tiles, undefined, {
        shouldYield: () => planState.plannerTickBudgetExhausted(),
    });
    check(result && result.pending,
        'min-cut yields immediately when Game.cpu.getUsed already meets the 5 CPU cap');
    Game.cpu.getUsed = () => 0;
}

function testColdStartLedgerEquivalence() {
    const path = require('path');
    const Module = require('module');
    const origLoad = Module._load;
    Module._load = function (request, parent, isMain) {
        if (request === 'tools.profiler') {
            return {registerFN() {}, registerClass() {}, registerObject() {}};
        }
        return origLoad.call(this, request, parent, isMain);
    };
    const termState = require('termState');
    const termNetwork = require('termNetwork');
    Module._load = origLoad;

    Game.time = 48;
    Game.cpu.getUsed = () => 0;
    termNetwork.resetLedgerHeap();
    const ledger = termState.ledger;
    check(ledger && ledger.equivalence && typeof ledger.equivalence === 'object',
        'cold getLedger-equivalent seed has equivalence before the first publish');
    check(ledger.seed === true, 'cold ledger is marked seed');
    let threw = false;
    try {
        const ok = termNetwork.canEmpireSell(RESOURCE_ENERGY, ledger);
        check(ok === false, 'cold seed is not treated as a sellable snapshot');
    } catch (e) {
        threw = true;
        console.error('cold canEmpireSell: ' + e);
    }
    check(!threw, 'canEmpireSell does not read equivalence of null on cold start');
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

function testHubUnitsYieldOnSliceOver() {
    global._ = global._ || {
        max(list, key) {
            let best = list && list[0];
            for (let i = 1; i < (list || []).length; i++) {
                if (list[i][key] > (best ? best[key] : -Infinity)) best = list[i];
            }
            return best || {placeable: 0};
        },
    };
    global.MY_USERNAME = global.MY_USERNAME || 'me';
    global._hubSearchCache = {};
    const innerTerrain = Game.map.getRoomTerrain();
    Game.map.getRoomTerrain = function () {
        return {
            get(x, y) {
                if ((x === 0 || y === 0 || x === 49 || y === 49) && x !== 25 && y !== 25) {
                    return TERRAIN_MASK_WALL;
                }
                return 0;
            },
        };
    };
    const planAnchors = require('planAnchors');
    const room = {
        name: 'W1N1',
        memory: {},
        controller: {my: true, pos: {x: 10, y: 10}, owner: {username: 'me'}},
        sources: [{pos: {x: 5, y: 5}, x: 5, y: 5}],
        find() { return []; },
        structures: [],
        minerals: [],
    };
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 4100;
    Memory.constructionCheck = 0;
    planState.beginPlannerCpu();
    used = 5;
    const scan = planAnchors.searchDynamicHub(room);
    check(scan && scan.pending, 'dynamic hub scan yields once the planner slice is over');
    const inferred = planAnchors.inferFastfillHubFromLive(room);
    check(inferred && inferred.pending, 'exit-distance BFS yields instead of finishing as one hub unit');

    used = 0;
    Game.time = 4101;
    Memory.constructionCheck = 1;
    planState.beginPlannerCpu();
    used = 5;
    global._hubSearchCache = {};
    delete room._ffExitDist;
    delete room._ffExitDistJob;
    const liveScan = planAnchors.searchDynamicHub(room);
    check(!(liveScan && liveScan.pending),
        'construction-direct hub search does not yield on the live slice');
    const liveInfer = planAnchors.inferFastfillHubFromLive(room);
    check(!(liveInfer && liveInfer.pending),
        'construction-direct exit-distance BFS completes in one pass');
    Memory.constructionCheck = 0;
    Game.map.getRoomTerrain = function () { return innerTerrain; };
    Game.cpu.getUsed = () => 0;
}

function testSliceBudgetReplacesAdHoc() {
    const term = fs.readFileSync(path.join(__dirname, '../default/modules/terminal/termNetwork.js'), 'utf8');
    check(term.indexOf("require('module.sliceBudget')") !== -1, 'ledger uses sliceBudget');
    check(term.indexOf('function ledgerBudgetExhausted') === -1, 'ad-hoc ledgerBudgetExhausted is gone');
    const energy = fs.readFileSync(path.join(__dirname, '../default/modules/module.energyLedger.js'), 'utf8');
    check(energy.indexOf('slice.over()') !== -1, 'energy ledger inner loops use slice.over()');
    const grafana = fs.readFileSync(path.join(__dirname, '../default/modules/module.grafana.js'), 'utf8');
    check(grafana.indexOf('slice.over()') !== -1, 'grafana inner loops use slice.over()');
    const world = fs.readFileSync(path.join(__dirname, '../default/main.world.js'), 'utf8');
    check(world.indexOf('anyNotReady()') !== -1, 'planner period bypass waits for loaded plans');
}

testConstantsPreloaded();
testPlannerTickCap();
testMincutResumable();
testMincutYieldsWhenBudgetSpent();
testMincutYieldsPerTerrainColumn();
testMincutDoesNotRefillTerrain();
testMincutJobKeyIgnoresTileOrder();
testColdStartLedgerEquivalence();
testHubUnitsYieldOnSliceOver();
testMainHudSplit();
testSliceBudgetReplacesAdHoc();

if (failed) {
    console.error('periodic-job-cpu-cap-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('periodic-job-cpu-cap-harness: ok');
