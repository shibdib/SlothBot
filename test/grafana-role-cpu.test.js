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

// Case 4: roleHeapProbe keeps only the top 3 CPU outliers per tick, records heap deltas,
// tolerates a missing getHeapStatistics, and records nothing when CPU_HEAP_PROBE is off.
const cpuWatch = realLoad(path.join(MODULES, 'module.cpuWatch.js'), null, false);
let probeUsed = 0;
let probeHeap = 1048576;
Game.cpu.getUsed = () => probeUsed;
Game.cpu.getHeapStatistics = () => ({used_heap_size: probeHeap});
assert.strictEqual(global.CPU_HEAP_PROBE, false, 'heap probe flag is declared and defaults to off');
global.CPU_HEAP_PROBE = true;
Game.time += 1;
for (let i = 0; i < 10; i++) {
    const r = cpuWatch.roleHeapProbe({id: 'c' + i}, 'upgrader', () => {
        probeUsed += i + 1;
        probeHeap += 2048;
        return i;
    });
    assert.strictEqual(r, i, 'roleHeapProbe returns the wrapped result');
}
const probeRows = global._cpuWatchHeap.heapRows;
assert.strictEqual(probeRows.length, 3, 'only the top 3 outliers are kept');
assert.deepStrictEqual(probeRows.map((r) => r.cpu), [10, 9, 8], 'kept rows are the highest CPU');
assert.strictEqual(probeRows[0].heapKb, 2, 'heap delta is recorded in KB');

delete Game.cpu.getHeapStatistics;
Game.time += 1;
const r2 = cpuWatch.roleHeapProbe({name: 'Bob1'}, 'hauler', () => {
    probeUsed += 5;
    return 'ok';
});
assert.strictEqual(r2, 'ok', 'missing heap API still runs the wrapped call');
assert.strictEqual(global._cpuWatchHeap.heapRows[0].heapKb, null, 'missing heap API records a null delta');

global.CPU_HEAP_PROBE = false;
Game.time += 1;
let probeCalls = 0;
assert.strictEqual(cpuWatch.roleHeapProbe({id: 'x'}, 'hauler', () => ++probeCalls), 1);
assert.notStrictEqual(global._cpuWatchHeap.heapTick, Game.time, 'disabled probe records nothing');

// Case 5: role dispatch goes through the probe. With the flag on, the wrapper around
// Creep.prototype.performRoleActions records the creep, keeps `this`, args and the
// return value, and with the flag off the original method is restored.
function FakeCreep() {}
global.Creep = FakeCreep;
const origDispatch = function (suffix) {
    probeUsed += 7;
    return this.id + suffix;
};
FakeCreep.prototype.performRoleActions = origDispatch;

global.CPU_HEAP_PROBE = true;
Game.time += 1;
assert.strictEqual(cpuWatch.installRoleProbe(), true, 'probe installs when the flag is on');
assert.notStrictEqual(FakeCreep.prototype.performRoleActions, origDispatch, 'dispatch is wrapped');
assert.strictEqual(cpuWatch.installRoleProbe(), true, 'installing twice does not double-wrap');
const dispatched = new FakeCreep();
dispatched.id = 'z1';
dispatched.memory = {role: 'upgrader'};
assert.strictEqual(dispatched.performRoleActions('!'), 'z1!', 'wrapper keeps this, args and return value');
const dispatchRows = global._cpuWatchHeap.heapRows;
assert.strictEqual(dispatchRows.length, 1, 'one dispatch recorded exactly once');
assert.strictEqual(dispatchRows[0].id, 'z1', 'dispatch row names the creep');
assert.strictEqual(dispatchRows[0].role, 'upgrader', 'dispatch row names the role');
assert.strictEqual(dispatchRows[0].cpu, 7, 'dispatch row carries the CPU spent');

global.CPU_HEAP_PROBE = false;
assert.strictEqual(cpuWatch.installRoleProbe(), false, 'probe uninstalls when the flag is off');
assert.strictEqual(FakeCreep.prototype.performRoleActions, origDispatch, 'original dispatch restored');
Game.time += 1;
assert.strictEqual(dispatched.performRoleActions('?'), 'z1?', 'creep still runs with the probe off');
assert.notStrictEqual(global._cpuWatchHeap.heapTick, Game.time, 'probe off records nothing on dispatch');
delete global.Creep;

console.log('grafana role cpu regression: ok');
