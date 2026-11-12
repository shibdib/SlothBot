/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pure market math. No Game / Memory access, so a local harness can check it.
 *
 * Ideas re-implemented from:
 * - hivemind src/process/trade.ts getPriceData (volume-weighted history, drop outlier days)
 * - Overmind src/logistics/TradeNetwork.ts maintainSellOrder / effectivePrice
 *   (match the book instead of a 0.001 race; add transfer energy to the unit price)
 * - TooAngel src/prototype_room_market.js buyByOthersOrders (sort buys by energy cost)
 * - Quorum src/lib/market.js getCurrentPrice (ignore thin orders when reading the book)
 */

'use strict';

const PRICE_CHANGE_MIN_RATIO = 0.02;
const RESTING_ASK_RATIO = 0.98;
const LOW_BOOK_RATIO = 0.90;
const BUY = typeof ORDER_BUY !== 'undefined' ? ORDER_BUY : 'buy';
const SELL = typeof ORDER_SELL !== 'undefined' ? ORDER_SELL : 'sell';

function transferFactor(distance) {
    const d = distance > 0 ? distance : 0;
    return 1 - Math.exp(-d / 30);
}

function unitTransferCredits(distance, energyPrice) {
    const price = energyPrice > 0 ? energyPrice : 0;
    return transferFactor(distance) * price;
}

function priceGapMatters(currentPrice, newPrice) {
    const base = Math.max(currentPrice || 0, newPrice || 0, 0.001);
    return Math.abs((currentPrice || 0) - (newPrice || 0)) / base >= PRICE_CHANGE_MIN_RATIO;
}

function fix5(value) {
    return Number(value).toFixed(5);
}

/**
 * Daily history summary. `avg` and `median` stay the unweighted median so
 * segment 30 keeps reading the same field. `vwap` is volume-weighted and
 * drops the highest and lowest price days once there are more than three.
 */
function summarizeHistory(history) {
    const rows = [];
    if (Array.isArray(history)) {
        for (let i = 0; i < history.length; i++) {
            const entry = history[i];
            const price = entry && Number(entry.avgPrice);
            if (!(price > 0)) continue;
            rows.push({price: price, volume: entry.volume > 0 ? entry.volume : 0});
        }
    }
    if (!rows.length) {
        return {
            avg: '1.00000', mean: '1.00000', highest: '1.00000', lowest: '1.00000',
            trend: '0.00000', trend5: '1.00000', trend10: '1.00000', trend20: '1.00000',
            last: '1.00000', totalVolume: 0, median: '1.00000', stdDev: '0.00000',
            mode: '1.00000', range: '0.00000', entries: 0, vwap: '0.00000', vwap5: '0.00000',
        };
    }

    const prices = [];
    let totalVolume = 0;
    for (let i = 0; i < rows.length; i++) {
        prices.push(rows[i].price);
        totalVolume += rows[i].volume;
    }
    const n = prices.length;
    const lastNAvg = (k) => {
        const slice = prices.slice(-k);
        let sum = 0;
        for (let i = 0; i < slice.length; i++) sum += slice[i];
        return sum / slice.length;
    };
    const lastPrice = prices[n - 1];
    const sorted = prices.slice().sort((a, b) => a - b);
    const median = sorted[Math.floor(n / 2)];
    let meanSum = 0;
    for (let i = 0; i < n; i++) meanSum += prices[i];
    const mean = meanSum / n;
    let varSum = 0;
    for (let i = 0; i < n; i++) varSum += Math.pow(prices[i] - mean, 2);
    const stdDev = Math.sqrt(varSum / n);
    const counts = Object.create(null);
    let mode = prices[0];
    let modeCount = 0;
    for (let i = 0; i < n; i++) {
        const key = prices[i];
        const c = (counts[key] || 0) + 1;
        counts[key] = c;
        if (c > modeCount) {
            modeCount = c;
            mode = key;
        }
    }
    let highest = prices[0];
    let lowest = prices[0];
    let minI = 0;
    let maxI = 0;
    for (let i = 1; i < n; i++) {
        if (prices[i] > highest) highest = prices[i];
        if (prices[i] < lowest) lowest = prices[i];
        if (rows[i].price < rows[minI].price) minI = i;
        if (rows[i].price > rows[maxI].price) maxI = i;
    }

    const dropOutliers = n > 3 && minI !== maxI;
    let vol = 0;
    let weighted = 0;
    for (let i = 0; i < n; i++) {
        if (dropOutliers && (i === minI || i === maxI)) continue;
        const v = rows[i].volume;
        if (!(v > 0)) continue;
        vol += v;
        weighted += rows[i].price * v;
    }
    const vwap = vol > 0 ? weighted / vol : 0;

    let vol5 = 0;
    let weighted5 = 0;
    const start = Math.max(0, n - 5);
    for (let i = start; i < n; i++) {
        const v = rows[i].volume;
        if (!(v > 0)) continue;
        vol5 += v;
        weighted5 += rows[i].price * v;
    }
    const vwap5 = vol5 > 0 ? weighted5 / vol5 : 0;

    return {
        avg: fix5(median),
        mean: fix5(mean),
        highest: fix5(highest),
        lowest: fix5(lowest),
        trend: fix5(lastPrice - prices[0]),
        trend5: fix5(lastNAvg(Math.min(5, n))),
        trend10: fix5(lastNAvg(Math.min(10, n))),
        trend20: fix5(lastNAvg(Math.min(20, n))),
        last: fix5(lastPrice),
        totalVolume: totalVolume,
        median: fix5(median),
        stdDev: fix5(stdDev),
        mode: fix5(mode),
        range: fix5(highest - lowest),
        entries: Array.isArray(history) ? history.length : n,
        vwap: fix5(vwap),
        vwap5: fix5(vwap5),
    };
}

function numPrice(value) {
    const n = parseFloat(value);
    return n > 0 ? n : 0;
}

/**
 * Sell reference. Stays at or above the unweighted median. A volume-weighted
 * price can lift it, at most 15% over the median, so one fat day cannot
 * park every order and a dumped day cannot cut the floor.
 */
function fairFromHistory(data) {
    const median = numPrice(data && data.median) || numPrice(data && data.avg);
    const vwap = numPrice(data && data.vwap);
    if (median > 0 && vwap > 0) {
        const blended = median * 0.5 + vwap * 0.5;
        return Math.min(Math.max(blended, median), median * 1.15);
    }
    if (median > 0) return median;
    if (vwap > 0) return vwap;
    const trend5 = numPrice(data && data.trend5);
    if (trend5 > 0) return trend5;
    const last = numPrice(data && data.last);
    if (last > 0) return last;
    return 1;
}

/**
 * Resting sell price.
 * Healthy rooms join a book that is within 10% of the median reference and
 * otherwise sit near that reference. They do not walk down to a lowball ask.
 * Pressure rooms follow the book down to the hard floor so a full terminal
 * can still list. A move under 2% is ignored when `current` is set.
 */
function restingSellPrice(opts) {
    const o = opts || {};
    const reference = o.reference > 0 ? o.reference : (o.fair > 0 ? o.fair : 1);
    const fair = o.fair > 0 ? o.fair : reference;
    const floorRatio = o.floorRatio > 0 ? o.floorRatio : 0.8;
    const minAcceptable = Math.max(fair * floorRatio, 0.001);
    const bestBuy = o.bestBuy > 0 ? o.bestBuy : 0;
    const competitor = o.competitor > 0 ? o.competitor : 0;
    const trend = o.trend > 0 ? o.trend : 0;
    let target;
    if (o.pressure) {
        target = competitor > 0
            ? Math.max(competitor * 0.995, minAcceptable)
            : Math.max(minAcceptable, trend || reference);
    } else if (competitor > 0) {
        const lowball = Math.max(minAcceptable, reference * LOW_BOOK_RATIO);
        const undercut = competitor * 0.995;
        target = undercut >= lowball
            ? Math.max(undercut, minAcceptable)
            : Math.max(lowball, reference * RESTING_ASK_RATIO);
    } else {
        target = Math.max(minAcceptable, reference * RESTING_ASK_RATIO, trend || reference);
    }
    if (bestBuy >= minAcceptable) target = Math.max(target, bestBuy);
    const current = o.current;
    if (current > 0 && current >= minAcceptable && !priceGapMatters(current, target)) return current;
    return target;
}

function buyUnitCost(price, distance, energyPrice) {
    return price + unitTransferCredits(distance, energyPrice);
}

function sellUnitNet(price, distance, energyPrice) {
    return price - unitTransferCredits(distance, energyPrice);
}

/**
 * Opportunity cost of terminal energy. A live bid wins when it exists.
 * Cap it at 2x history so one spoof order cannot make every deal look bad.
 */
function energyOpportunityPrice(bestBid, historyPrice) {
    const hist = historyPrice > 0 ? historyPrice : 0.05;
    if (!(bestBid > 0)) return hist;
    return Math.min(bestBid, hist * 2);
}

/**
 * Keep the cached order book. Age under ttl always hits. Between ttl and
 * staleTtl, only a hot tick keeps the stale book. No book always misses.
 */
function deferOrderScan(state) {
    if (!state || !state.hasBook) return false;
    if (state.age < state.ttl) return true;
    if (state.age >= state.staleTtl) return false;
    return !!state.hot;
}

function indexOrders(orders, myRoomList) {
    const byResource = Object.create(null);
    const myRooms = myRoomList instanceof Set ? myRoomList : new Set(myRoomList || []);
    const list = orders || [];
    for (let i = 0; i < list.length; i++) {
        const order = list[i];
        if (!order || !order.resourceType) continue;
        let bucket = byResource[order.resourceType];
        if (!bucket) {
            bucket = byResource[order.resourceType] = {
                buy: [], sell: [], foreignBuy: [], foreignSell: [],
            };
        }
        const mine = !!(order.roomName && myRooms.has(order.roomName));
        if (order.type === BUY) {
            bucket.buy.push(order);
            if (!mine) bucket.foreignBuy.push(order);
        } else if (order.type === SELL) {
            bucket.sell.push(order);
            if (!mine) bucket.foreignSell.push(order);
        }
    }
    return {byResource: byResource, myRooms: myRooms};
}

/**
 * Energy and battery always arm the pair cooldown (unchanged). Other
 * resources arm it only for balancing sends, so a hub or pressure dump
 * does not block a later refill.
 */
function armsReverseCooldown(resource, kind) {
    if (resource === 'energy' || resource === 'battery') return true;
    return kind === 'resource';
}

module.exports = {
    PRICE_CHANGE_MIN_RATIO,
    RESTING_ASK_RATIO,
    LOW_BOOK_RATIO,
    transferFactor,
    unitTransferCredits,
    priceGapMatters,
    summarizeHistory,
    fairFromHistory,
    restingSellPrice,
    buyUnitCost,
    sellUnitNet,
    energyOpportunityPrice,
    deferOrderScan,
    indexOrders,
    armsReverseCooldown,
};
