/*
 * A budget skip is not an incomplete path. Run: node test/path-search-budget-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

global.Game = {time: 1};
const state = require(path.join(__dirname, '../default/modules/pathFinder/pathState.js'));

const calm = state.pathSearchBudget({used: 100, tickLimit: 500, limit: 292, wantOps: 12000}, {cpu: 0, incomplete: 0});
assert.strictEqual(calm.skip, false);
assert.strictEqual(calm.maxOps, 12000);

const hot = state.pathSearchBudget({used: 250, tickLimit: 500, limit: 292, wantOps: 12000}, {cpu: 0, incomplete: 0});
assert.strictEqual(hot.skip, false);
assert.strictEqual(hot.maxOps, 2000);

const over = state.pathSearchBudget({used: 300, tickLimit: 500, limit: 292, wantOps: 1500}, {cpu: 0, incomplete: 0});
assert.strictEqual(over.skip, true);

const storm = state.pathSearchBudget({used: 200, tickLimit: 500, limit: 292, wantOps: 1500}, {cpu: 50, incomplete: 0});
assert.strictEqual(storm.skip, true);

const skip = state.budgetSkipResult();
assert.strictEqual(skip.budgetSkip, true);
assert.strictEqual(skip.incomplete, false, 'a skip must not look like a failed path');
assert.strictEqual(skip.path.length, 0);

console.log('path-search-budget-harness ok');
