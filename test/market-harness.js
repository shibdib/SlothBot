/*
 * Local checks for market math that does not need the Screeps VM.
 * Run: node test/market-harness.js
 */

'use strict';

require('./screeps-globals');
const math = require('../default/modules/terminal/termMarketMath');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function oldMedian(history) {
    const prices = history.map(entry => entry.avgPrice);
    const sorted = prices.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

function oldTrend(history, n) {
    const prices = history.map(entry => entry.avgPrice);
    const slice = prices.slice(-n);
    return slice.reduce((sum, price) => sum + price, 0) / slice.length;
}

const history = [];
for (let i = 0; i < 14; i++) {
    history.push({avgPrice: 1 + (i % 3) * 0.1, volume: 100 + i, stddevPrice: 0.01});
}
history.push({avgPrice: 9, volume: 5000});
history.unshift({avgPrice: 0.2, volume: 4000});

const stats = math.summarizeHistory(history);
assert(stats.avg === oldMedian(history).toFixed(5), 'avg stays the unweighted median');
assert(stats.median === stats.avg, 'median matches avg');
assert(stats.entries === history.length, 'entries counts the raw history');
assert(Math.abs(parseFloat(stats.trend5) - oldTrend(history, 5)) < 1e-8, 'trend5 stays an unweighted tail');
const vwap = parseFloat(stats.vwap);
assert(vwap > 0.2 && vwap < 9, 'vwap drops the extreme price days');
assert(vwap < 2, 'a fat spike day does not set vwap');

const quiet = math.summarizeHistory([
    {avgPrice: 1, volume: 10},
    {avgPrice: 1, volume: 10},
    {avgPrice: 1, volume: 10},
    {avgPrice: 1, volume: 10},
]);
assert(parseFloat(quiet.vwap) === 1, 'flat book vwap is the price');
assert(math.fairFromHistory(quiet) === 1, 'fair stays on the median when vwap matches');

const lifted = [];
for (let i = 0; i < 5; i++) lifted.push({avgPrice: 1, volume: 10});
lifted.push({avgPrice: 1.4, volume: 5000});
lifted.push({avgPrice: 1.4, volume: 5000});
const liftedStats = math.summarizeHistory(lifted);
const liftedFair = math.fairFromHistory(liftedStats);
assert(parseFloat(liftedStats.median) === 1, 'extra high-volume days do not move the median');
assert(liftedFair > 1 && liftedFair <= 1.15, 'volume can lift fair by at most 15%');

const dumped = [];
for (let i = 0; i < 5; i++) dumped.push({avgPrice: 1, volume: 10});
dumped.push({avgPrice: 0.4, volume: 5000});
dumped.push({avgPrice: 0.4, volume: 5000});
const dumpedStats = math.summarizeHistory(dumped);
assert(math.fairFromHistory(dumpedStats) === 1, 'a volume dump does not cut fair under the median');
assert(math.fairFromHistory(null) === 1, 'missing history falls back to 1');

const base = {reference: 1, fair: 1, floorRatio: 0.8};
const joined = math.restingSellPrice(Object.assign({competitor: 1, bestBuy: 0, trend: 1}, base));
assert(Math.abs(joined - 0.995) < 1e-9, 'a book at the reference is joined, not undercut by 0.001');

const held = math.restingSellPrice(Object.assign({competitor: 0.995, bestBuy: 0, trend: 1, current: 1}, base));
assert(held === 1, 'a sub-2% gap does not reprice');

const lowball = math.restingSellPrice(Object.assign({competitor: 0.85, bestBuy: 0, trend: 1}, base));
assert(Math.abs(lowball - 0.98) < 1e-9, 'a lowball ask does not pull a healthy listing');

const pressured = math.restingSellPrice(Object.assign({competitor: 0.85, bestBuy: 0, trend: 1, pressure: true}, base));
assert(pressured < 0.86 && pressured >= 0.8, 'a full room may follow the book down to the floor');

const bid = math.restingSellPrice(Object.assign({competitor: 1, bestBuy: 1.2, trend: 1}, base));
assert(bid === 1.2, 'a real bid above the ask is not undercut');

assert(math.priceGapMatters(1, 0.999) === false, 'a tenth of a percent is not a reprice');
assert(math.priceGapMatters(1, 0.97) === true, 'a 3% gap is a reprice');

const near = math.buyUnitCost(1, 1, 0.1);
const far = math.buyUnitCost(1, 30, 0.1);
assert(far > near, 'a farther seller costs more once energy is priced');
assert(math.buyUnitCost(1, 0, 0.1) === 1, 'same-room energy cost is zero');
assert(math.sellUnitNet(1, 30, 0.1) < math.sellUnitNet(1, 1, 0.1), 'a farther buyer nets less');

assert(math.energyOpportunityPrice(0, 0.05) === 0.05, 'no bid uses history');
assert(math.energyOpportunityPrice(0.04, 0.05) === 0.04, 'a real bid below history is the cost');
assert(math.energyOpportunityPrice(1, 0.05) === 0.1, 'a spoof bid is capped at twice history');

assert(math.deferOrderScan({hasBook: false, age: 0, ttl: 250, staleTtl: 1000, hot: true}) === false, 'no book is a miss');
assert(math.deferOrderScan({hasBook: true, age: 10, ttl: 250, staleTtl: 1000, hot: false}) === true, 'fresh book is a hit');
assert(math.deferOrderScan({hasBook: true, age: 400, ttl: 250, staleTtl: 1000, hot: false}) === false, 'a cool tick refreshes a stale book');
assert(math.deferOrderScan({hasBook: true, age: 400, ttl: 250, staleTtl: 1000, hot: true}) === true, 'a hot tick keeps a stale book');
assert(math.deferOrderScan({hasBook: true, age: 1000, ttl: 250, staleTtl: 1000, hot: true}) === false, 'a book past the stale cap refreshes');

const orders = [
    {type: 'buy', resourceType: 'U', roomName: 'E1N1', price: 1, remainingAmount: 500},
    {type: 'sell', resourceType: 'U', roomName: 'E2N2', price: 1.2, remainingAmount: 500},
    {type: 'sell', resourceType: 'U', roomName: 'E1N1', price: 0.1, remainingAmount: 500},
    {type: 'buy', resourceType: 'energy', roomName: 'W1N1', price: 0.02, remainingAmount: 5000},
];
assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 50, 'full Screeps constants are preloaded');

const indexed = math.indexOrders(orders, ['E1N1']);
assert(indexed.byResource.U.buy.length === 1, 'own buy stays in the buy list');
assert(indexed.byResource.U.foreignBuy.length === 0, 'own buy is not foreign');
assert(indexed.byResource.U.foreignSell.length === 1, 'only the other room is a foreign sell');
assert(indexed.byResource.U.foreignSell[0].roomName === 'E2N2', 'foreign sell is the other room');

{
    const fat = [];
    for (let i = 0; i < 3000; i++) {
        fat.push({
            type: 'buy',
            resourceType: 'energy',
            roomName: 'W' + (i % 80) + 'N' + (i % 17),
            price: 0.01 + (i % 40) * 0.001,
            remainingAmount: 1000 + i,
        });
    }
    fat.push({
        type: 'buy', resourceType: 'energy', roomName: 'E9N9',
        price: 0.20, remainingAmount: 5000,
    });
    fat.push({
        type: 'buy', resourceType: 'energy', roomName: 'E1N2',
        price: 0.18, remainingAmount: 5000,
    });
    const book = math.indexOrders(fat, ['E1N1']);
    const buys = book.byResource.energy.foreignBuy;
    assert(buys[0].price >= buys[buys.length - 1].price, 'foreign buy book is price-desc');
    const dist = {
        E9N9: 30,
        E1N2: 1,
    };
    const factorOf = (room) => 1 - Math.exp(-(dist[room] != null ? dist[room] : 20) / 30);
    const naive = math.pickBestBuyDeal(buys, {
        from: 'E1N1',
        sellAmount: 4000,
        energy: 100000,
        priceFloor: 0,
        sortedDesc: false,
        transferFactor: factorOf,
        isHostile: () => false,
        canDeal: () => true,
        getEnergyPrice: () => 0.05,
    });
    const bounded = math.pickBestBuyDeal(buys, {
        from: 'E1N1',
        sellAmount: 4000,
        energy: 100000,
        priceFloor: 0,
        sortedDesc: true,
        transferFactor: factorOf,
        isHostile: () => false,
        canDeal: () => true,
        getEnergyPrice: () => 0.05,
    });
    assert(naive.order && bounded.order, 'both walks pick a deal');
    assert(naive.order.roomName === bounded.order.roomName, 'bounded walk picks the same room as a full scan');
    assert(Math.abs(naive.net - bounded.net) < 1e-6, 'bounded walk matches full-scan net');
    assert(bounded.visits < 200, 'bounded walk does not scan the whole energy book, visits=' + bounded.visits);
    assert(naive.visits === buys.length, 'unsorted walk still visits every foreign buy');
    // Near 0.18 beats far 0.20 once energy cost is counted.
    assert(bounded.order.roomName === 'E1N2', 'nearer slightly cheaper bid wins on net, got ' + bounded.order.roomName);
}

assert(math.armsReverseCooldown('energy', undefined) === true, 'energy still arms the reverse block');
assert(math.armsReverseCooldown('battery', 'hub') === true, 'battery still arms the reverse block');
assert(math.armsReverseCooldown('U', 'resource') === true, 'balancing minerals arm the reverse block');
assert(math.armsReverseCooldown('U', 'hub') === false, 'a hub dump does not arm a mineral block');
assert(math.armsReverseCooldown('U', 'pressure') === false, 'pressure does not arm a mineral block');
assert(math.armsReverseCooldown('U', 'urgent') === false, 'urgent does not arm a mineral block');

assert(Math.abs(math.aboveMarketAsk(1, 0.2) - 1.1) < 1e-9, 'above-market ask is average + stdDev/2');
assert(math.aboveMarketAsk(1, 0) === 1, 'zero deviation lists at the average');
assert(math.aboveMarketAsk(0, 1) === 0, 'no average is not a price');
assert(math.listingStyle(0.5, false) === 'premium', 'a room with space lists above market');
assert(math.listingStyle(0.8, false) === 'resting', 'a filling room uses the resting ask');
assert(math.listingStyle(0.8, true) === 'pressure', 'critical pressure follows the book');
assert(math.listingStyle(0.96, true) === 'pressure', 'a full room stays on the pressure path');

const premiumAsk = math.restingSellPrice(Object.assign({
    competitor: 0.9, bestBuy: 0, trend: 1, above: 1.1,
}, base));
assert(Math.abs(premiumAsk - 1.1) < 1e-9, 'a room with space lists at average + stdDev/2');
const filling = math.restingSellPrice(Object.assign({competitor: 0.9, bestBuy: 0, trend: 1}, base));
assert(Math.abs(filling - 0.98) < 1e-9, 'a filling room keeps the 98% median ask');
const premiumBid = math.restingSellPrice(Object.assign({
    competitor: 1, bestBuy: 1.4, trend: 1, above: 1.1,
}, base));
assert(premiumBid === 1.4, 'a premium listing still meets a higher bid');
const premiumHeld = math.restingSellPrice(Object.assign({
    competitor: 0.9, bestBuy: 0, trend: 1, above: 1.1, current: 1.09,
}, base));
assert(premiumHeld === 1.09, 'a sub-2% gap does not reprice a premium listing');
const premiumPressure = math.restingSellPrice(Object.assign({
    competitor: 0.85, bestBuy: 0, trend: 1, pressure: true, above: 1.1,
}, base));
assert(premiumPressure < 0.86 && premiumPressure >= 0.8, 'pressure still follows the book when a premium is set');

assert(Math.abs(math.pressureDepth(0.9, 0.9)) < 1e-9, 'the pressure line has no depth');
assert(Math.abs(math.pressureDepth(0.95, 0.9) - 0.5) < 1e-9, 'halfway to full is depth 0.5');
assert(Math.abs(math.pressureDepth(1, 0.9) - 1) < 1e-9, 'a full store is depth 1');
assert(math.fireSaleFloorRatio(0) === 0.95, 'just pressured, the fire-sale floor is above 80%');
assert(math.fireSaleFloorRatio(0.3) === 0.9, 'the floor steps down as the pile grows');
assert(math.fireSaleFloorRatio(0.5) === 0.85, 'mid pressure stays above 80%');
assert(math.fireSaleFloorRatio(0.75) === 0.8, 'late pressure returns to the old 80% floor');
assert(math.fireSaleFloorRatio(0.9) === 0.5, 'critical fullness can still clear at 50%');
assert(math.fireSaleFloorRatio(math.pressureDepth(0.99, 0.9)) === 0.5, '99% storage is the critical step');

const young = {type: 'sell', price: 0.5, created: 1, totalAmount: 100, remainingAmount: 100};
assert(math.staleOrderDecision(young, 100000, 1) === 'keep', 'an order under 100k ticks is kept');
const oldFair = {type: 'sell', price: 1.1, created: 1, totalAmount: 100, remainingAmount: 100};
assert(math.staleOrderDecision(oldFair, 100001, 1) === 'keep', 'a fairly priced order is left up');
const oldSoldFair = {type: 'sell', price: 1.1, created: 1, totalAmount: 100, remainingAmount: 40};
assert(math.staleOrderDecision(oldSoldFair, 200000, 1) === 'keep', 'a fair order that has sold stays up');
const oldMis = {type: 'sell', price: 0.5, created: 1, totalAmount: 100, remainingAmount: 40};
assert(math.staleOrderDecision(oldMis, 100001, 1) === 'cancel', 'an old mispriced order is cancelled');
const oldMidUnsold = {type: 'sell', price: 0.9, created: 1, totalAmount: 100, remainingAmount: 100};
assert(math.staleOrderDecision(oldMidUnsold, 100001, 1) === 'cancel', 'an old unsold in-between order is cancelled');
const oldMidSold = {type: 'sell', price: 0.9, created: 1, totalAmount: 100, remainingAmount: 50};
assert(math.staleOrderDecision(oldMidSold, 100001, 1) === 'keep', 'an in-between order that has sold is kept');
const oldBuy = {type: 'buy', price: 2, created: 1, totalAmount: 100, remainingAmount: 80};
assert(math.staleOrderDecision(oldBuy, 100001, 1) === 'cancel', 'an old buy far over the market is cancelled');
const fairBuy = {type: 'buy', price: 0.9, created: 1, totalAmount: 100, remainingAmount: 100};
assert(math.staleOrderDecision(fairBuy, 100001, 1) === 'keep', 'a fairly priced buy is left up');
const pressuredBounds = math.sellStaleBounds(0.5);
const dump = {type: 'sell', price: 0.5, created: 1, totalAmount: 100, remainingAmount: 100};
assert(math.staleOrderDecision(dump, 100001, 1, pressuredBounds) === 'keep', 'a critical-room floor price is not mispriced');

const limits = math.arbLimits({});
assert(limits.reserve === 5000000 && limits.cycleCap === 100000 && limits.window === 1000, 'arb float has defaults');
assert(math.arbLimits({reserve: 1, cycleCap: 0, window: 50}).cycleCap === 0, 'a zero cap disables arb spend');
assert(math.arbHeadroom(10000, 8000, 1000, 400) === 600, 'headroom is the tighter of reserve and cap');
assert(math.arbHeadroom(10000, 8000, 1000, 1000) === 0, 'a spent cap blocks another buy');
assert(math.arbHeadroom(7000, 8000, 1000, 0) === 0, 'the reserve is not spent');
const cycle = math.arbCycleState({tick: 1000, spent: 40}, 1999, 1000);
assert(cycle.tick === 1000 && cycle.spent === 40, 'the spend window stays open');
const reset = math.arbCycleState({tick: 1000, spent: 40}, 2000, 1000);
assert(reset.tick === 2000 && reset.spent === 0, 'the spend window resets');

const nearAsk = {type: 'sell', roomName: 'E2N1', price: 1.05, remainingAmount: 500};
const farAsk = {type: 'sell', roomName: 'W20S20', price: 1, remainingAmount: 500};
const highBid = {type: 'buy', roomName: 'E3N1', price: 1.4, remainingAmount: 800};
const dist = (room) => room === 'W20S20' ? 30 : 2;
const quote = math.crossedQuote([highBid], [farAsk, nearAsk], 0.2, dist, 100);
assert(quote && quote.ask.roomName === 'E2N1', 'the nearer ask wins once energy is priced');
assert(quote.unitProfit > 0, 'the pair is crossed after energy');
const flat = math.crossedQuote(
    [{type: 'buy', roomName: 'E3N1', price: 1, remainingAmount: 500}],
    [{type: 'sell', roomName: 'E2N1', price: 1.2, remainingAmount: 500}],
    0.1,
    () => 2,
    100
);
assert(flat === null, 'a book that is not crossed is skipped');
const skipped = math.crossedQuote([highBid], [nearAsk], 0.2, () => -1, 100);
assert(skipped === null, 'a skipped room is not a quote');

const lot = math.arbLot({
    askRemaining: 5000,
    bidRemaining: 5000,
    freeCapacity: 10000,
    energy: 5000,
    buyFactor: 0.1,
    sellFactor: 0.1,
    askPrice: 1,
    unitProfit: 0.5,
    budget: 250,
    minAmount: 100,
    maxAmount: 2000,
    minProfit: 100,
});
assert(lot && lot.amount === 250 && lot.cost === 250, 'the credit cap sizes the lot');
const thinEnergy = math.arbLot({
    askRemaining: 5000,
    bidRemaining: 5000,
    freeCapacity: 10000,
    energy: 30,
    buyFactor: 0.2,
    sellFactor: 0.2,
    askPrice: 1,
    unitProfit: 0.5,
    budget: 5000,
    minAmount: 100,
    maxAmount: 2000,
    minProfit: 100,
});
assert(thinEnergy === null, 'both transfer legs must fit in terminal energy');
const dust = math.arbLot({
    askRemaining: 500,
    bidRemaining: 500,
    freeCapacity: 500,
    energy: 5000,
    buyFactor: 0,
    sellFactor: 0,
    askPrice: 1,
    unitProfit: 0.01,
    budget: 500,
    minAmount: 100,
    maxAmount: 2000,
    minProfit: 100,
});
assert(dust === null, 'a crossed book under the profit floor is skipped');

const big = [];
for (let i = 0; i < 8000; i++) {
    big.push({
        type: i % 2 ? 'buy' : 'sell',
        resourceType: 'R' + (i % 40),
        roomName: i % 50 === 0 ? 'E1N1' : 'W' + (i % 30) + 'N' + (i % 30),
        price: (i % 100) / 10,
        remainingAmount: 100 + i,
    });
}
const runs = 200;
const t0 = process.hrtime.bigint();
for (let i = 0; i < runs; i++) math.indexOrders(big, ['E1N1']);
const ms = Number(process.hrtime.bigint() - t0) / 1e6;
console.log('index ' + big.length + ' orders x ' + runs + ': ' + ms.toFixed(1) + ' ms (' + (ms / runs).toFixed(3) + ' ms each)');
assert(ms / runs < 5, 'indexing a full book stays under 5 ms in this runtime');

assert(math.energyBuyPrice(100.3) === 100.3, 'an energy bid sits on the market, not under it');
assert(math.energyBuyPrice(100.3, {bestBuy: 85.2}) === 100.3,
    'a stale 85.2 bid does not pull the new price under the market');
const raised = math.energyBuyPrice(100.3, {bestBuy: 105});
assert(raised > 100.3 && raised <= 100.3 * math.ENERGY_BUY_CAP_RATIO,
    'a bid inside the cap is matched, got ' + raised);
assert(math.energyBuyPrice(100.3, {bestBuy: 120}) === 0,
    'a book above the cap is skipped instead of another unfilled order');
assert(math.energyBuyPrice(0) === 0, 'no market price means no order');
assert(math.energyBuyDecision(null, 100.3) === 'create', 'the first energy buy is created once');
assert(math.energyBuyDecision({price: 85.2, id: 'old'}, 100.3) === 'reprice',
    'an existing under-market order is repriced, not replaced');
assert(math.energyBuyDecision({price: 100.3, id: 'live'}, 100.3) === 'keep',
    'an order already at the market is left alone');
assert(math.energyBuyDecision({price: 85.2, id: 'old'}, 0) === 'skip',
    'a skip does not open a second order');

// CPU spike guards: one book fetch per tick, capped history fetches, boot
// floor, and the desk yielding on a book-refresh tick.
{
    const path = require('path');
    const Module = require('module');
    const guard = require('../default/modules/terminal/termMarketGuard');
    const termDir = path.join(__dirname, '..', 'default', 'modules', 'terminal');

    assert(guard.MARKET_BOOT_FLOOR === 30, 'boot floor is 30 ticks');
    assert(guard.bookFetchAllowed(undefined, 500, Infinity, 30) === true, 'first book fetch is allowed');
    assert(guard.bookFetchAllowed(500, 500, Infinity, 30) === false, 'a second getAllOrders on the same tick is refused');
    assert(guard.bookFetchAllowed(400, 500, 10, 30) === false, 'a book fetch is held inside the boot floor');
    assert(guard.bookFetchAllowed(400, 500, 31, 30) === true, 'a book fetch is allowed past the boot floor');
    assert(guard.bookFetchAllowed(400, 500, undefined, 30) === true, 'an unknown boot age does not block the book');

    let budget = null;
    let granted = 0;
    for (let i = 0; i < 5; i++) {
        const slot = guard.takeFetchSlot(budget, 900, 2);
        budget = slot.budget;
        if (slot.ok) granted++;
    }
    assert(granted === 2, 'at most two fetches per tick, got ' + granted);
    assert(guard.takeFetchSlot(budget, 901, 2).ok === true, 'the fetch budget resets on the next tick');

    assert(guard.deskRunsThisTick(true, false, Infinity) === false, 'a book-refresh tick skips the market desk');
    assert(guard.deskRunsThisTick(false, false, Infinity) === true, 'a normal tick runs the market desk');
    assert(guard.deskRunsThisTick(false, true, Infinity) === false, 'a season with no market skips the desk');
    assert(guard.deskRunsThisTick(false, false, 5) === false, 'the market desk waits out the boot floor');
    assert(guard.deskRunsThisTick(false, false) === true, 'no boot age given does not block the desk');

    // History: capped fresh fetches, stale stats still served.
    const store = {};
    let histFetches = 0;
    const fetchStats = () => {
        histFetches++;
        return {avg: '2.00000'};
    };
    const fallback = () => ({avg: '1.00000', entries: 0});
    const names = ['H', 'O', 'U', 'L', 'K'];
    const first = names.map(n => guard.historyLookup(store, n, 7000, fetchStats, {ttl: 1000, bootAge: Infinity, fallback}));
    assert(histFetches === 2, 'at most two fresh getHistory calls per tick, got ' + histFetches);
    assert(first.every(Boolean), 'every resource still gets stats');
    for (const n of names) store[n] = {data: {avg: 'old'}, tick: 1};
    histFetches = 0;
    const stale = names.map(n => guard.historyLookup(store, n, 9000, fetchStats, {ttl: 1000, bootAge: Infinity, fallback}));
    assert(histFetches === 2, 'expired entries refresh at most twice per tick, got ' + histFetches);
    assert(stale.filter(s => s.avg === 'old').length === 3, 'expired entries serve last-known stats');
    histFetches = 0;
    const booting = guard.historyLookup({}, 'X', 12000, fetchStats, {ttl: 1000, bootAge: 5, fallback});
    assert(histFetches === 0 && booting.entries === 0, 'no history fetch inside the boot floor');

    // Integration: real termCache / termRun / termPricing with stubbed deps.
    global.ORDER_BUY = 'buy';
    global.ORDER_SELL = 'sell';
    global.MY_ROOMS = ['E41S23'];
    global.PIXEL = 'pixel';
    global.PIXEL_BUFFER = 10;
    global.OK = 0;
    global.log = {a() {}, w() {}};
    let fetches = 0;
    const deals = [];
    const orderBook = [{id: 'px1', type: 'buy', resourceType: 'pixel', price: 3000, remainingAmount: 500}];
    global.Game = {
        time: 6001,
        shard: {name: 'shard3'},
        resources: {pixel: 100},
        cpu: {tickLimit: 500, bucket: 10000, getUsed: () => 0},
        market: {
            getAllOrders() {
                fetches++;
                return orderBook;
            },
            deal(id, amount) {
                deals.push([id, amount]);
                return 0;
            },
        },
    };
    global.Memory = {lastGlobalReset: 1000};
    global.ticksSinceLastGlobalReset = () => Game.time - Memory.lastGlobalReset;
    global.latestMarketHistory = () => ({median: '1000.00000', avg: '1000.00000', last: '1000.00000'});

    const termState = {
        globalOrdersCache: {},
        myOrdersCache: {tick: -1, orders: {}},
        lastRun: {},
        ledger: null,
        priceUpdateTracker: {},
    };
    class TC {
        constructor(room) {
            this.room = room;
        }
    }
    const deskCalls = {housekeeping: 0, active: 0, passive: 0};
    const stubs = {
        termState: termState,
        termNetwork: {buildEquivalenceMap: () => ({}), getLedger: () => {}},
        termKeep: {warehouseBag: () => null, warehouseAmount: () => 0},
        termMarketMath: math,
        termMarketGuard: guard,
        termClass: TC,
        termBudget: {
            getSpendingAccount: () => 1000,
            getCreditFloor: () => 0,
            canAffordCredits: () => true,
            recordCreditSpend() {},
        },
        termMarket: {
            isMarketHub: () => true,
            runHousekeeping() {
                deskCalls.housekeeping++;
            },
            runActiveMarket() {
                deskCalls.active++;
                return false;
            },
            runPassiveMarket() {
                deskCalls.passive++;
                return false;
            },
            selectMarketHub: () => 'E41S23',
            shouldProcureResource: () => false,
            isMarketProcureResource: () => false,
            isCompressedBar: () => false,
            maxBarBuyPrice: () => 0,
        },
    };
    const realLoad = Module._load;
    Module._load = function (request) {
        if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
        try {
            return realLoad.apply(this, arguments);
        } catch (e) {
            // Unknown flat game module (profiler and the like): inert stand-in.
            if (e && e.code === 'MODULE_NOT_FOUND' && /^[\w.]+$/.test(request)) {
                return new Proxy({}, {get: (t, k) => (k in t ? t[k] : () => undefined)});
            }
            throw e;
        }
    };
    let cacheMod = null;
    let runLoaded = false;
    let pricingLoaded = false;
    try {
        cacheMod = require(path.join(termDir, 'termCache.js'));
        stubs.termCache = cacheMod;
        require(path.join(termDir, 'termRun.js'));
        runLoaded = true;
        require(path.join(termDir, 'termPricing.js'));
        pricingLoaded = true;
    } catch (e) {
        assert(false, 'load terminal modules: ' + e.message);
    }
    Module._load = realLoad;

    function resetMarketState(time, lastReset) {
        termState.globalOrdersCache = {};
        termState.myOrdersCache = {tick: -1, orders: {}};
        termState.lastRun = {};
        termState.ledger = null;
        termState.priceUpdateTracker = {};
        fetches = 0;
        deskCalls.housekeeping = deskCalls.active = deskCalls.passive = 0;
        Game.time = time;
        Memory.lastGlobalReset = lastReset;
    }

    if (cacheMod) {
        resetMarketState(6200, 1000);
        cacheMod.getCachedGlobalOrders();
        cacheMod.getCachedGlobalOrders();
        assert(fetches === 1, 'getAllOrders runs once per tick, got ' + fetches);
        Game.time = 6500;
        cacheMod.getCachedGlobalOrders();
        cacheMod.getCachedGlobalOrders();
        assert(fetches === 2, 'an expired book refreshes once on its tick, got ' + fetches);

        resetMarketState(6300, 6290);
        const bootBook = cacheMod.getCachedGlobalOrders();
        assert(fetches === 0 && Array.isArray(bootBook) && bootBook.length === 0,
            'no getAllOrders inside the boot floor, and callers still get an array');
        Memory.lastGlobalReset = 6300 - 40;
        cacheMod.getCachedGlobalOrders();
        assert(fetches === 1, 'getAllOrders runs once the boot floor has passed');
    }

    if (cacheMod && runLoaded) {
        const runTick = (time) => {
            Game.time = time;
            const calls = {emergency: 0, planned: 0};
            const ctrl = new TC({name: 'E41S23', terminal: {store: {}}});
            ctrl.isCapacityPressured = () => false;
            ctrl.pruneNonHubOrders = () => {};
            ctrl.emergencyEnergy = () => {
                calls.emergency++;
                return false;
            };
            ctrl.executePlannedTransfers = () => {
                calls.planned++;
                return false;
            };
            ctrl.hasSellableSurplus = () => false;
            ctrl.relieveStoragePressure = () => false;
            ctrl.placePressureSellOrders = () => false;
            try {
                ctrl.run();
            } catch (e) {
                assert(false, 'terminal run threw at ' + time + ': ' + e.message);
            }
            return calls;
        };

        // E41S23 runs when Game.time % 25 === 10 (healthy cooldown 25, phase
        // (52 + 83) % 25), so 6010 and 6035 are both on the phase.
        resetMarketState(6010, 1000);
        const refresh = runTick(6010);
        assert(fetches === 1, 'the refresh tick pays for exactly one getAllOrders, got ' + fetches);
        assert(deskCalls.housekeeping === 0 && deskCalls.active === 0 && deskCalls.passive === 0,
            'a book-refresh tick does not also run housekeeping/active/passive');
        assert(refresh.emergency === 1 && refresh.planned > 0,
            'emergency and planned transfers still run on the refresh tick');
        const later = runTick(6035);
        assert(fetches === 1, 'the next tick reuses the book, got ' + fetches);
        assert(deskCalls.housekeeping === 1 && deskCalls.active === 1 && deskCalls.passive === 1,
            'the desk runs on the later tick');
        assert(later.emergency === 1 && later.planned > 0, 'transfers still run on the desk tick');

        // 6110 is on the phase, 10 ticks after a reset.
        resetMarketState(6110, 6100);
        const booted = runTick(6110);
        assert(fetches === 0, 'no getAllOrders inside the boot floor, got ' + fetches);
        assert(deskCalls.housekeeping === 0 && deskCalls.active === 0 && deskCalls.passive === 0,
            'the desk waits out the boot floor');
        assert(booted.emergency === 1 && booted.planned > 0, 'transfers still run inside the boot floor');
    }

    if (cacheMod && pricingLoaded) {
        resetMarketState(7001, 1000);
        const seller = new TC({name: 'E41S23'});
        seller.getGlobalOrders = () => {
            throw new Error('sellPixels scanned the whole book');
        };
        seller.getCreditTrend = () => 1;
        let sold = false;
        try {
            sold = seller.sellPixels();
        } catch (e) {
            assert(false, 'sellPixels: ' + e.message);
        }
        assert(sold === true, 'sellPixels deals from the indexed book');
        assert(deals.length === 1 && deals[0][0] === 'px1' && deals[0][1] === 90,
            'sellPixels sells the surplus into the best bid, got ' + JSON.stringify(deals));
        assert(fetches === 1, 'sellPixels fetches the book at most once, got ' + fetches);
    }
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('market harness ok');
