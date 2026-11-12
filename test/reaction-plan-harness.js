/*
 * Local checks for lab stock gating and factory step profit.
 * Run: node test/reaction-plan-harness.js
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

const COMPONENTS = {
    UH: ['U', 'H'],
    OH: ['O', 'H'],
    UH2O: ['UH', 'OH'],
    XUH2O: ['UH2O', 'X'],
    LHO2: ['LO', 'OH'],
    XLHO2: ['LHO2', 'X'],
};

function testEmpireGate() {
    assert(plan.empireStockFilled(100000, 100000) === true, 'empire at the cutoff is full');
    assert(plan.empireStockFilled(99999, 100000) === false, 'one short of the cutoff still cooks');
    assert(plan.empireStockFilled(50000, 0) === false, 'a zero cutoff does not count as full');
    assert(plan.empireStockFilled(0, 50000) === false, 'empty empire is not full');
}

function testCooldownSkip() {
    assert(plan.soonestReactionCooldown([]) === 0, 'no labs means do not sleep');
    assert(plan.soonestReactionCooldown([{usable: false, cooldown: 9}]) === 0, 'unusable labs do not sleep the room');
    assert(plan.soonestReactionCooldown([
        {usable: true, cooldown: 8},
        {usable: true, cooldown: 3},
        {usable: false, cooldown: 0},
    ]) === 3, 'sleep is the soonest usable cooldown');
    assert(plan.soonestReactionCooldown([
        {usable: true, cooldown: 4},
        {usable: true, cooldown: 0},
    ]) === 0, 'a ready lab runs this tick');
}

function testChain() {
    assert(plan.chainUses(COMPONENTS, 'XUH2O', 'UH') === true, 'attack T3 still needs UH');
    assert(plan.chainUses(COMPONENTS, 'XUH2O', 'XLHO2') === false, 'attack T3 does not need heal T3');
    assert(plan.chainUses(COMPONENTS, 'UH', 'UH') === true, 'a compound uses itself');
    assert(plan.chainUses(COMPONENTS, 'ZZ', 'UH') === false, 'unknown product uses nothing');

    const uses = (goal, needle) => plan.chainUses(COMPONENTS, goal, needle);
    const goals = [
        {boost: 'XUH2O', empire: 1000, cutoff: 100000},
        {boost: 'XLHO2', empire: 100000, cutoff: 100000},
    ];
    assert(plan.keepMakingPrecursor(goals, 'UH', 100, 6000, uses) === true,
        'a short attack goal keeps a local UH batch going');
    assert(plan.keepMakingPrecursor(goals, 'UH', 6000, 6000, uses) === false,
        'working stock is enough; do not keep cooking UH');
    assert(plan.keepMakingPrecursor(goals, 'LO', 0, 6000, uses) === false,
        'heal is already stocked, so its reagent is not a reason to cook');
    assert(plan.keepMakingPrecursor([
        {boost: 'XUH2O', empire: 100000, cutoff: 100000},
    ], 'UH', 0, 6000, uses) === false, 'a filled goal does not demand more precursor');
}

function testListedAsk() {
    assert(plan.listedSellPrice(null) === 0, 'missing history is not a price');
    assert(plan.listedSellPrice({entries: 0, mean: '1.00000', avg: '1.00000', median: '1.00000'}) === 0,
        'the empty-history placeholder 1 is not a price');
    assert(plan.listedSellPrice({entries: 14, mean: '10', stdDev: '2', median: '9', avg: '9'}) === 11,
        'a room with space lists at the mean plus half a standard deviation');
    assert(plan.listedSellPrice({entries: 14, mean: '0', median: '4', avg: '4'}) === 4,
        'a missing mean falls back to the median');
    const lifted = plan.listedSellPrice({entries: 14, mean: '1', stdDev: '0', median: '10', avg: '10'});
    assert(Math.abs(lifted - 8) < 1e-9, 'the ask stays at least 80% of the median, got ' + lifted);
}

function testFactoryMargin() {
    const prices = {switch: 200, wire: 10, oxidant: 1, utrium_bar: 2, energy: 0.05};
    const recipe = {
        product: 'switch',
        amount: 5,
        components: {wire: 40, oxidant: 95, utrium_bar: 35, energy: 20},
    };
    const priceOf = (resource) => prices[resource] || 0;
    const margin = plan.batchMargin(recipe, priceOf);
    // 200*5 - (40*10 + 95*1 + 35*2 + 20*0.05) = 1000 - 565. something
    assert(margin > 400 && margin < 440, 'switch batch margin uses output amount, got ' + margin);
    prices.switch = 50;
    assert(plan.batchMargin(recipe, priceOf) < 0, 'a cheap switch is a loss');
    prices.switch = 0;
    assert(plan.batchMargin(recipe, priceOf) === null, 'missing output price is not treated as free');
    prices.switch = 200;
    prices.oxidant = 0;
    assert(plan.batchMargin(recipe, priceOf) === null, 'missing input price is not treated as free');

    prices.oxidant = 1;
    const stock = {switch: 0, wire: 5000, oxidant: 500, utrium_bar: 500, energy: 5000, tube: 0, alloy: 0};
    const stockOf = (resource) => stock[resource] || 0;
    const picked = plan.bestProfitableStep([
        {resource: 'switch', amount: 5, cap: 1000, components: recipe.components},
        {
            resource: 'tube',
            amount: 2,
            cap: 1000,
            components: {alloy: 40, energy: 8},
        },
    ], priceOf, stockOf);
    assert(picked === 'switch', 'ready profitable step wins, not the one missing alloy');

    stock.switch = 1000;
    assert(plan.bestProfitableStep([
        {resource: 'switch', amount: 5, cap: 1000, components: recipe.components},
    ], priceOf, stockOf) === null, 'a full step cap is not cooked again');

    prices.switch = 50;
    stock.switch = 0;
    assert(plan.bestProfitableStep([
        {resource: 'switch', amount: 5, cap: 1000, components: recipe.components},
    ], priceOf, stockOf) === null, 'a losing step is skipped');
}

testEmpireGate();
testCooldownSkip();
testChain();
testListedAsk();
testFactoryMargin();

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('reaction plan harness ok');
