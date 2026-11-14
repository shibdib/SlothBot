/*
 * Call-site path budget. PathFinder.search cannot be wrapped on the host.
 * Run: node test/path-search-budget-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');

global.Game = {time: 1};
const {pathSearchBudget} = require(path.join(__dirname, '../default/modules/pathFinder/pathState.js'));

const calm = pathSearchBudget({used: 100, tickLimit: 500, limit: 292, wantOps: 12000}, {cpu: 0, incomplete: 0});
assert.strictEqual(calm.skip, false);
assert.strictEqual(calm.maxOps, 12000);

const hot = pathSearchBudget({used: 250, tickLimit: 500, limit: 292, wantOps: 12000}, {cpu: 0, incomplete: 0});
assert.strictEqual(hot.skip, false, 'the first search on a hot tick still runs');
assert.strictEqual(hot.maxOps, 2000, 'a hot tick does not start a 12000-op search');

const near = pathSearchBudget({used: 260, tickLimit: 500, limit: 292, wantOps: 12000}, {cpu: 0, incomplete: 0});
assert.strictEqual(near.skip, false);
assert.strictEqual(near.maxOps, 800);

const over = pathSearchBudget({used: 300, tickLimit: 500, limit: 292, wantOps: 1500}, {cpu: 0, incomplete: 0});
assert.strictEqual(over.skip, true, 'already over the account limit does not start another search');

const timeout = pathSearchBudget({used: 470, tickLimit: 500, limit: 292, wantOps: 1500}, {cpu: 0, incomplete: 0});
assert.strictEqual(timeout.skip, true);

const storm = pathSearchBudget({used: 200, tickLimit: 500, limit: 292, wantOps: 1500}, {cpu: 50, incomplete: 0});
assert.strictEqual(storm.skip, true, 'path CPU already spent this tick blocks the next search');

const incomplete = pathSearchBudget({used: 100, tickLimit: 500, limit: 292, wantOps: 5000}, {cpu: 0, incomplete: 20});
assert.strictEqual(incomplete.skip, false);
assert.strictEqual(incomplete.maxOps, 1000);

console.log('path-search-budget-harness ok');
