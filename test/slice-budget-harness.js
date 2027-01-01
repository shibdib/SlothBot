'use strict';
/*
 * Shared slice-budget helper: over() from entry getUsed, worst-unit row in
 * Memory.cpuWatch.sliceOver / sliceOvers, and [SL] via noteSliceOver.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/slice-budget-harness.js
 */
require('./screeps-globals');
const fs = require('fs');
const path = require('path');

global.Game = {
    time: 50,
    cpu: {getUsed() { return 0; }, tickLimit: 500, limit: 20, bucket: 10000},
};
global.Memory = {};

const sliceBudget = require('module.sliceBudget');
const planState = require('planState');

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function testOverFromEntry() {
    let used = 1;
    Game.cpu.getUsed = () => used;
    Game.time = 60;
    Memory.cpuWatch = {};
    const slice = sliceBudget.begin('energy', 4);
    check(!slice.over(), 'fresh slice is not over');
    check(Math.abs(slice.spent() - 0) < 0.01, 'spent starts at 0, got ' + slice.spent());
    used = 5;
    check(slice.over(), 'over() trips once getUsed - start >= cap');
    check(slice.spent() === 4, 'spent is getUsed - entry, got ' + slice.spent());
    Game.cpu.getUsed = () => 0;
}

function testWorstUnitLogged() {
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 77;
    Memory.cpuWatch = {};
    const slice = sliceBudget.begin('grafana', 3);
    slice.enter('roles');
    used = 0.4;
    slice.enter('write.segment');
    used = 9.2;
    slice.end();
    const row = Memory.cpuWatch.sliceOver;
    check(row && row.job === 'grafana', 'overrun job is grafana, got ' + (row && row.job));
    check(row.unit === 'write.segment', 'worst unit is write.segment, got ' + (row && row.unit));
    check(row.cpu === 8.8, 'worst unit cpu is 8.8, got ' + (row && row.cpu));
    check(row.tick === 77, 'overrun tick is 77, got ' + (row && row.tick));
    check(Array.isArray(Memory.cpuWatch.sliceOvers) && Memory.cpuWatch.sliceOvers.length === 1,
        'sliceOvers ring captured the row');
    Game.cpu.getUsed = () => 0;
}

function testUnderCapDoesNotLog() {
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 78;
    Memory.cpuWatch = {};
    const slice = sliceBudget.begin('ledger', 3);
    slice.enter('inv.walk');
    used = 1.2;
    slice.end();
    check(!Memory.cpuWatch.sliceOver, 'under-cap slice does not write sliceOver');
    Game.cpu.getUsed = () => 0;
}

function testIgnoreConstructionDirect() {
    let used = 0;
    Game.cpu.getUsed = () => used;
    Memory.cpuWatch = {};
    const slice = sliceBudget.begin('planner', 5, {ignore: true});
    used = 40;
    check(!slice.over(), 'ignore: construction-direct never reports over()');
    slice.enter('hub');
    slice.end();
    check(!Memory.cpuWatch.sliceOver, 'ignore: construction-direct does not log overruns');
    Game.cpu.getUsed = () => 0;
}

function testNoteSliceOverPath() {
    const notes = [];
    global.noteSliceOver = function (row) { notes.push(row); };
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 90;
    Memory.cpuWatch = {};
    const slice = sliceBudget.begin('planner', 5);
    slice.enter('mincut.clone');
    used = 12;
    slice.end();
    check(notes.length === 1 && notes[0].unit === 'mincut.clone',
        'noteSliceOver receives the worst unit');
    delete global.noteSliceOver;
    Game.cpu.getUsed = () => 0;
}

function testPlannerUsesHelper() {
    let used = 0;
    Game.cpu.getUsed = () => used;
    Game.time = 100;
    Memory.constructionCheck = 0;
    Memory.cpuWatch = {};
    planState.beginPlannerCpu();
    used = 0;
    check(!planState.plannerTickBudgetExhausted(), 'planner slice starts under the cap');
    used = 5;
    check(planState.plannerTickBudgetExhausted(), 'plannerTickBudgetExhausted uses slice.over()');
    planState.enterPlannerUnit('setup');
    used = 11;
    planState.endPlannerCpu();
    const row = Memory.cpuWatch.sliceOver;
    check(row && row.job === 'planner' && row.unit === 'setup',
        'planner overrun logs job=planner unit=setup, got ' + JSON.stringify(row));
    Game.cpu.getUsed = () => 0;
}

function testJobsWireHelper() {
    const files = {
        'default/modules/roomPlanner/planState.js': "sliceBudget.begin('planner'",
        'default/modules/terminal/termNetwork.js': "sliceBudget.begin('ledger'",
        'default/modules/module.energyLedger.js': "sliceBudget.begin('energy'",
        'default/modules/module.grafana.js': "sliceBudget.begin('grafana'",
        'default/misc/util.minCut.js': 'mincut.clone',
        'default/modules/module.cpuWatch.js': 'function noteSliceOver',
    };
    Object.keys(files).forEach((rel) => {
        const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
        check(src.indexOf(files[rel]) !== -1, rel + ' wires ' + files[rel]);
        check(src.indexOf('ledgerBudgetExhausted') === -1, rel + ' dropped ledgerBudgetExhausted');
    });
    const grafana = fs.readFileSync(path.join(__dirname, '../default/modules/module.grafana.js'), 'utf8');
    check(grafana.indexOf('getUsed() - t0 > COLLECT_CPU_CAP') === -1,
        'grafana collect no longer uses an ad-hoc COLLECT_CPU_CAP getUsed-t0 check');
    check(grafana.indexOf("enter('write.segment')") !== -1, 'grafana times write.segment');
}

// Behavior: the energy ledger reads FIND_DROPPED_RESOURCES only while its
// slice still has headroom; a costly creep walk first means it skips it.
function testLedgerFindHeadroom() {
    const ledger = require('module.energyLedger');
    let used = 0;
    let drops = 0;
    const room = {
        name: 'W1N1',
        containers: [], links: [], towers: [], spawns: [], extensions: [], labs: [],
        storage: null, terminal: null, nuker: null, powerSpawn: null, factory: null,
        tombstones: [], ruins: [], hostileCreeps: [],
        find(type) {
            if (type === FIND_DROPPED_RESOURCES) drops++;
            return [];
        },
    };
    Game.cpu.getUsed = () => used;
    Game.cpu.bucket = 10000;
    Game.rooms = {W1N1: room};
    global.MY_ROOMS = ['W1N1'];
    Memory.cpuWatch = {};

    ledger.reset();
    Game.creeps = {};
    Game.time = 206;
    ledger.run();
    check(drops === 1, 'energy ledger reads FIND_DROPPED with slice headroom, got ' + drops);

    ledger.reset();
    drops = 0;
    Object.defineProperty(Game, 'creeps', {
        configurable: true,
        enumerable: true,
        get() { used += 1; return {}; },
    });
    Game.time = 226;
    ledger.run();
    check(drops === 0, 'energy ledger skips FIND_DROPPED without slice headroom, got ' + drops);

    delete Game.creeps;
    delete Game.rooms;
    delete global.MY_ROOMS;
    Game.cpu.getUsed = () => 0;
}

function testUnitNames() {
    const u = sliceBudget.UNITS;
    check(u.planner.indexOf('mincut.terrain') !== -1 && u.planner.indexOf('hub') !== -1,
        'planner unit names include hub and mincut.terrain');
    check(u.ledger.indexOf('inv.walk') !== -1 && u.energy.indexOf('snap.dropped') !== -1,
        'ledger and energy unit names are listed');
    check(u.grafana.indexOf('write.segment') !== -1 && u.grafana.indexOf('write.assemble') !== -1,
        'grafana unit names include write.assemble and write.segment');
}

testOverFromEntry();
testWorstUnitLogged();
testUnderCapDoesNotLog();
testIgnoreConstructionDirect();
testNoteSliceOverPath();
testPlannerUsesHelper();
testJobsWireHelper();
testUnitNames();
testLedgerFindHeadroom();

if (failed) {
    console.error('slice-budget-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('slice-budget-harness: ok');
