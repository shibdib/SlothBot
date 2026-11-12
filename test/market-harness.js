/*
 * Local checks for market math that does not need the Screeps VM.
 * Run: node test/market-harness.js
 */

'use strict';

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
const indexed = math.indexOrders(orders, ['E1N1']);
assert(indexed.byResource.U.buy.length === 1, 'own buy stays in the buy list');
assert(indexed.byResource.U.foreignBuy.length === 0, 'own buy is not foreign');
assert(indexed.byResource.U.foreignSell.length === 1, 'only the other room is a foreign sell');
assert(indexed.byResource.U.foreignSell[0].roomName === 'E2N2', 'foreign sell is the other room');

assert(math.armsReverseCooldown('energy', undefined) === true, 'energy still arms the reverse block');
assert(math.armsReverseCooldown('battery', 'hub') === true, 'battery still arms the reverse block');
assert(math.armsReverseCooldown('U', 'resource') === true, 'balancing minerals arm the reverse block');
assert(math.armsReverseCooldown('U', 'hub') === false, 'a hub dump does not arm a mineral block');
assert(math.armsReverseCooldown('U', 'pressure') === false, 'pressure does not arm a mineral block');
assert(math.armsReverseCooldown('U', 'urgent') === false, 'urgent does not arm a mineral block');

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

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('market harness ok');
