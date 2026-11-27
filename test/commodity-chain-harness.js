/*
 * Full commodity-chain margin. Cached prices only; no market calls.
 * Run: node test/commodity-chain-harness.js
 */

'use strict';

const plan = require('../default/modules/module.reactionPlan');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const power = {ops: 100, duration: 1000, opsResource: 'ops'};
const recipes = {
    wire: {amount: 20, cooldown: 8, components: {silicon: 100, energy: 20}},
    switch: {amount: 5, cooldown: 50, level: 1, components: {wire: 40, energy: 40}},
    transistor: {amount: 1, cooldown: 50, level: 2, components: {switch: 10, energy: 20}},
    energy: {amount: 50, cooldown: 10, components: {battery: 1}},
    battery: {amount: 50, cooldown: 10, components: {energy: 600}},
};

const prices = {
    silicon: 1,
    energy: 1,
    ops: 1,
    wire: 8,
    switch: 80,
    transistor: 200,
    battery: 20,
};

function priceOf(resource) {
    return prices[resource] || 0;
}

assert(plan.opsPerBatch(50, power) === 5, '100 ops over 1000 ticks covers 20 batches of cooldown 50');
assert(plan.opsPerBatch(70, power) === 100 / 15, 'a cooldown that does not divide the duration rounds up');
assert(plan.opsPerBatch(0, power) === 0, 'no cooldown means no ops charge');

assert(plan.unitCost('energy', recipes, priceOf, power, Object.create(null)) === 1, 'energy is the cached energy price');
assert(plan.unitCost('battery', recipes, priceOf, power, Object.create(null)) === 12, 'a battery is 600 energy at the energy price');
assert(plan.unitCost('wire', recipes, priceOf, power, Object.create(null)) === 6, 'wire is priced from silicon and energy, not its own ask');

const wireMargin = plan.chainMargin('wire', recipes, priceOf, power);
assert(Math.abs(wireMargin - (8 * 20) / 120) < 1e-9, 'tier 0 margin is the ask over leaf inputs');

const switchMargin = plan.chainMargin('switch', recipes, priceOf, power);
const switchCost = 40 * 6 + 40 + 5;
assert(Math.abs(switchMargin - (80 * 5) / switchCost) < 1e-9, 'level 1 adds ops on top of the crafted wire');
assert(switchMargin > wireMargin, 'this book pays better at the level 1 tier');

const noOps = Object.assign({}, prices, {ops: 0});
assert(plan.chainMargin('switch', recipes, (r) => noOps[r] || 0, power) === 0, 'a leveled recipe with no ops price is not a profit');

const consumers = {wire: ['switch', 'utrium_bar'], switch: ['transistor'], utrium_bar: []};
const chain = plan.commodityChain('wire', consumers, recipes);
assert(chain.join(',') === 'wire,switch,transistor', 'the chain follows factory levels and skips an unleveled bar');

const level1 = plan.bestChainTier(chain, 1, recipes, priceOf, power, () => true);
assert(level1 && level1.resource === 'switch', 'factory level 1 picks the better level it can run');

const level0 = plan.bestChainTier(chain, 0, recipes, priceOf, power, () => true);
assert(level0 && level0.resource === 'wire', 'an unleveled factory stays on tier 0');

const level2 = plan.bestChainTier(chain, 2, recipes, priceOf, power, () => true);
assert(level2 && level2.resource === 'wire', 'a losing top tier does not beat a paying tier 0');

const unrun = plan.bestChainTier(chain, 1, recipes, priceOf, power, (resource) => resource === 'wire');
assert(unrun && unrun.resource === 'wire', 'a higher tier without inputs does not win');

const cheapSwitch = Object.assign({}, prices, {switch: 40});
const worse = plan.bestChainTier(chain, 1, recipes, (r) => cheapSwitch[r] || 0, power, () => true);
assert(worse && worse.resource === 'wire', 'tier 0 wins when the next tier margin is lower');

const missing = Object.assign({}, prices, {silicon: 0, wire: 0});
assert(plan.chainMargin('wire', recipes, (r) => missing[r] || 0, power) === 0, 'a missing leaf price is not treated as free');

// Tier choice is a pure function of the bag: the same fixed inputs pick the same tier.
const fixedA = plan.bestChainTier(chain, 1, recipes, priceOf, power, () => true);
const fixedB = plan.bestChainTier(chain, 1, recipes, priceOf, power, () => true);
assert(fixedA && fixedB && fixedA.resource === fixedB.resource && fixedA.resource === 'switch',
    'pickChainTier result is stable for a fixed bag');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('commodity chain harness ok');
