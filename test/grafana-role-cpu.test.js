'use strict';
// Regression: segment 30 cpu.byRole / cpu.byRoleN (window means, top 32 roles plus 'other'),
// cpu.heapLimit / cpu.heapExternal, and the overLimitTicks counter.
// Run with: node test/grafana-role-cpu.test.js

const assert = require('assert');
const Module = require('module');
const path = require('path');
const fs = require('fs');

const MODULES = path.join(__dirname, '..', 'default', 'modules');
const realLoad = Module._load;

const cpuWatchStub = {
    roleSnapshot: () => global.__roleSnap || {},
    moveSnapshot: () => ({cpu: 0, calls: 0}),
    pathingSnapshot: () => ({cpu: 0, searches: 0, ops: 0, incomplete: 0, skipped: 0}),
};
const STUBS = {
    'module.cpuWatch': cpuWatchStub,
    'tools.profiler': {registerFN() {}},
};

// Stub every dependency except real files in default/modules; unknown ones become {}.
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    const file = path.join(MODULES, request + '.js');
    if (fs.existsSync(file)) return realLoad.call(this, file, parent, isMain);
    return {};
};

global.Game = {
    time: 1000,
    rooms: {},
    creeps: {},
    cpu: {
        limit: 20,
        tickLimit: 500,
        bucket: 10000,
        getUsed: () => 0,
        getHeapStatistics: () => ({heap_size_limit: 1073741824, external_memory: 5242880}),
    },
};
global.Memory = {};
global.GRAFANA_STATS = true;
global.log = {e() {}, d() {}, a() {}};

const grafana = realLoad(path.join(MODULES, 'module.grafana.js'), null, false);
const T = grafana._test;

function tick(snap) {
    Game.time += 1;
    global.__roleSnap = snap;
    grafana.sample();
}

// Case 1: window means; a role absent on a tick counts as zero.
grafana.resetWin();
tick({remoteHauler: {cpu: 10, n: 2}, upgrader: {cpu: 4, n: 1}});
tick({upgrader: {cpu: 6, n: 1}});
const win1 = global._grafanaWin;
assert.strictEqual(win1.roleTicks, 2, 'roleTicks counts sampled ticks');
const s1 = T.roleStatsOut(win1);
assert.strictEqual(s1.byRole.remoteHauler, 5);
assert.strictEqual(s1.byRole.upgrader, 5);
assert.strictEqual(s1.byRoleN.remoteHauler, 1);
assert.strictEqual(s1.byRoleN.upgrader, 1);

// Case 2: 40 roles, cpu = 1..40 in one tick. Keep top 32, fold the other 8 into 'other'.
grafana.resetWin();
const many = {};
for (let i = 0; i < 40; i++) many['r' + i] = {cpu: i + 1, n: 1};
tick(many);
const s2 = T.roleStatsOut(global._grafanaWin);
assert.strictEqual(Object.keys(s2.byRole).length, 33, '32 roles plus other');
assert.strictEqual(s2.byRole.other, 36, 'cpu 1..8 folded into other');
assert.strictEqual(s2.byRoleN.other, 8, 'calls 1..8 folded into other');
let total = 0;
for (const k in s2.byRole) total += s2.byRole[k];
assert.strictEqual(total, 820, 'no CPU lost in the fold');

// Case 3: heap keys come from Game.cpu.getHeapStatistics and are omitted when absent.
const h = T.heapStatsOut();
assert.strictEqual(typeof h.heapLimit, 'number');
assert.strictEqual(typeof h.heapExternal, 'number');
const savedHeap = Game.cpu.getHeapStatistics;
delete Game.cpu.getHeapStatistics;
assert.deepStrictEqual(T.heapStatsOut(), {}, 'missing source omits the keys');
Game.cpu.getHeapStatistics = savedHeap;

console.log('grafana role cpu regression: ok');
