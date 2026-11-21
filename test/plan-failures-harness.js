/*
 * Stage h: planner failure log on the heap, Memory key migrated only after a verified copy.
 * Run: node test/plan-failures-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
for (const k of ['SPAWN', 'STORAGE', 'TERMINAL', 'TOWER', 'EXTENSION', 'ROAD', 'LINK', 'CONTAINER', 'OBSERVER',
    'FACTORY', 'POWER_SPAWN', 'NUKER', 'LAB', 'RAMPART', 'WALL', 'EXTRACTOR']) {
    global['STRUCTURE_' + k] = k.toLowerCase();
}
global.Game = {time: 100, rooms: {}};
global.Memory = {rooms: {}};
const planDoc = require(path.join(__dirname, '../default/modules/roomPlanner/planDoc.js'));

// New plans carry no Memory failure list.
const fresh = planDoc.createEmptyPlan();
assert.strictEqual(fresh.meta.lastFailures, undefined, 'fresh plan has no Memory failure list');

// pushFailure writes to the heap, dedupes, caps at 20.
planDoc.pushFailure(fresh, {code: 'A', layer: 'roads', tick: 5, source: 's'});
planDoc.pushFailure(fresh, {code: 'A', layer: 'roads', tick: 5, source: 's'});
assert.strictEqual(planDoc.failuresOf(fresh).length, 1, 'dedupe');
for (let i = 0; i < 30; i++) planDoc.pushFailure(fresh, {code: 'B' + i, tick: 10 + i});
assert.strictEqual(planDoc.failuresOf(fresh).length, 20, 'cap 20');
assert.strictEqual(fresh.meta.lastFailures, undefined, 'never written to Memory');
assert.ok(JSON.stringify(fresh).indexOf('B29') < 0, 'not serialized');

// Migration: Memory list copied, verified, then deleted.
const old = planDoc.createEmptyPlan();
old.meta.lastFailures = [{code: 'X', tick: 1}, {code: 'Y', tick: 2}];
const moved = planDoc.migrateFailures(old);
assert.strictEqual(moved, 2);
assert.strictEqual(old.meta.lastFailures, undefined, 'Memory key deleted');
assert.deepStrictEqual(planDoc.failuresOf(old).map(f => f.code), ['X', 'Y'], 'heap copy kept');
assert.strictEqual(planDoc.migrateFailures(old), 0, 'idempotent');
assert.strictEqual(planDoc.migrateFailures(null), 0);
assert.strictEqual(planDoc.migrateFailures({}), 0);

// Over-cap Memory list keeps the newest 20.
const big = planDoc.createEmptyPlan();
big.meta.lastFailures = [];
for (let i = 0; i < 25; i++) big.meta.lastFailures.push({code: 'C' + i, tick: i});
assert.strictEqual(planDoc.migrateFailures(big), 25);
assert.strictEqual(planDoc.failuresOf(big).length, 20);
assert.strictEqual(planDoc.failuresOf(big)[19].code, 'C24');
console.log('ok');
