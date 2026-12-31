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
// Storage/terminal used-capacity where a patient premium ask gives way to the
// 98% resting ask. Critical pressure is still the caller's flag.
const LISTING_FULLNESS = 0.75;
const STALE_ORDER_TICKS = 100000;
const ARB_RESERVE_DEFAULT = 5000000;
const ARB_CYCLE_CAP_DEFAULT = 100000;
const ARB_CYCLE_WINDOW_DEFAULT = 1000;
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
 * Hivemind's patient sell: historical average plus half a standard deviation.
 * `average` is the unweighted mean (`mean` on the history cache). `avg` on
 * that cache is still the median and is not this input.
 */
function aboveMarketAsk(average, stdDev) {
    const avg = average > 0 ? average : 0;
    if (!(avg > 0)) return 0;
    const dev = stdDev > 0 ? stdDev : 0;
    return avg + dev / 2;
}

/**
 * premium: room has space, list at aboveMarketAsk.
 * resting: storage or terminal is filling, use the 98% median ask.
 * pressure: critically full, follow the book down to the stepped floor.
 */
function listingStyle(fullness, pressured) {
    if (pressured) return 'pressure';
    if (fullness >= LISTING_FULLNESS) return 'resting';
    return 'premium';
}

/**
 * How far past the pressure line the room is, 0 at the line and 1 when full.
 * `pressureLine` is the used-capacity where isCapacityPressured flips
 * (0.9 with storage, 0.85 when the terminal is the only pile).
 */
function pressureDepth(fullness, pressureLine) {
    const line = pressureLine > 0 && pressureLine < 1 ? pressureLine : 0.9;
    const used = fullness > 0 ? fullness : 0;
    if (used <= line) return 0;
    return (used - line) / (1 - line);
}

/**
 * Fire-sale deal floor as a fraction of fair price.
 * Just into pressure the floor sits above 80%. It steps down as the pile
 * grows, and the last step is 50% so a packed room can still clear.
 */
function fireSaleFloorRatio(depth) {
    // Epsilon keeps a depth that lands on a step (0.99 storage is exactly
    // 0.9 past the line) from falling into the previous band.
    const d = (depth > 0 ? depth : 0) + 1e-9;
    if (d >= 0.9) return 0.5;
    if (d >= 0.75) return 0.8;
    if (d >= 0.5) return 0.85;
    if (d >= 0.25) return 0.9;
    return 0.95;
}

/**
 * Resting sell price.
 * With `above` set (and not under pressure) the ask is that premium — average
 * plus half a standard deviation — and does not walk down to a cheaper book.
 * Otherwise healthy rooms join a book within 10% of the median reference and
 * sit near 98% of that reference when the book is a lowball.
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
    } else if (o.above > 0) {
        target = Math.max(o.above, minAcceptable);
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
    // Price-sorted foreign books so a surplus deal walk can stop once remaining
    // asks cannot beat the current net even with zero energy cost.
    for (const resource in byResource) {
        const bucket = byResource[resource];
        if (bucket.foreignBuy.length > 1) {
            bucket.foreignBuy.sort((a, b) => b.price - a.price);
        }
        if (bucket.foreignSell.length > 1) {
            bucket.foreignSell.sort((a, b) => a.price - b.price);
        }
    }
    return {byResource: byResource, myRooms: myRooms};
}

const DEAL_FIRE_SALE_MIN = 100;
const DEAL_MIN_PROFIT = 100;

/**
 * Highest-net foreign buy for one resource. `candidates` is foreignBuy,
 * price-desc when `sortedDesc` (indexOrders). Same winner as a full scan:
 * a later cheaper nearby order still wins when its net is higher. Early-out
 * only when sellAmount * price cannot beat the current net at zero energy.
 */
function pickBestBuyDeal(candidates, opts) {
    const list = candidates || [];
    const n = list.length;
    const empty = {order: null, net: 0, visits: 0};
    if (!n) return empty;
    const sellAmount = opts.sellAmount;
    const fireMin = opts.fireSaleMin > 0 ? opts.fireSaleMin : DEAL_FIRE_SALE_MIN;
    const minProfit = opts.minProfit != null ? opts.minProfit : DEAL_MIN_PROFIT;
    const from = opts.from;
    const energy = opts.energy || 0;
    const sortedDesc = !!opts.sortedDesc;
    const transferFactor = opts.transferFactor;
    const isHostile = opts.isHostile;
    const canDeal = opts.canDeal;
    const getEnergyPrice = opts.getEnergyPrice;

    let bestPrice = 0;
    if (sortedDesc) {
        bestPrice = list[0].price || 0;
    } else {
        for (let i = 0; i < n; i++) {
            const p = list[i].price;
            if (p > bestPrice) bestPrice = p;
        }
    }
    const priceFloor = Math.max(bestPrice * 0.85, opts.priceFloor || 0);

    let bestOrder = null;
    let bestNet = minProfit;
    let visits = 0;
    let energyPrice = null;

    for (let i = 0; i < n; i++) {
        const o = list[i];
        visits++;
        if (sortedDesc && sellAmount * (o.price || 0) <= bestNet) break;
        if (o.price < priceFloor) {
            if (sortedDesc) break;
            continue;
        }
        if (o.remainingAmount < fireMin) continue;
        if (o.roomName === from) continue;
        if (isHostile && isHostile(o.roomName)) continue;
        if (canDeal && !canDeal(o)) continue;
        const factor = transferFactor(o.roomName);
        const maxAff = factor <= 0 ? energy : Math.floor(energy / factor);
        const amount = Math.min(sellAmount, o.remainingAmount, maxAff);
        if (amount < fireMin) continue;
        if (energyPrice === null) energyPrice = getEnergyPrice();
        const net = amount * o.price - Math.ceil(amount * factor) * energyPrice;
        if (net > bestNet) {
            bestOrder = o;
            bestNet = net;
        }
    }
    return {order: bestOrder, net: bestOrder ? bestNet : 0, visits: visits};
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

/**
 * Bands for an order older than STALE_ORDER_TICKS.
 * Fair orders are kept, including ones that have never filled, so a patient
 * above-market ask is not cancelled and relisted at the same price.
 * Clearly mispriced orders are cancelled even if they sold some.
 * Anything in between is cancelled only when it has not sold at all.
 */
function sellStaleBounds(floorRatio) {
    const floor = floorRatio > 0 ? floorRatio : 0.98;
    return {
        fairLow: Math.min(0.95, floor),
        fairHigh: 1.5,
        misLow: Math.min(0.85, floor * 0.75),
        misHigh: 1.6,
    };
}

function buyStaleBounds() {
    return {fairLow: 0.8, fairHigh: 1.05, misLow: 0.55, misHigh: 1.25};
}

function staleOrderDecision(order, now, fair, bounds) {
    if (!order || !(order.created > 0) || !(now > order.created)) return 'keep';
    if (now - order.created < STALE_ORDER_TICKS) return 'keep';
    const price = order.price;
    if (!(price > 0) || !(fair > 0)) return 'keep';
    const ratio = price / fair;
    const sell = order.type === SELL || order.type === 'sell';
    const defaults = sell ? sellStaleBounds(0.98) : buyStaleBounds();
    const b = bounds || defaults;
    const fairLow = b.fairLow > 0 ? b.fairLow : defaults.fairLow;
    const fairHigh = b.fairHigh > 0 ? b.fairHigh : defaults.fairHigh;
    const misLow = b.misLow > 0 ? b.misLow : defaults.misLow;
    const misHigh = b.misHigh > 0 ? b.misHigh : defaults.misHigh;
    let band = 'mid';
    if (ratio < misLow || ratio > misHigh) band = 'mispriced';
    else if (ratio >= fairLow && ratio <= fairHigh) band = 'fair';
    if (band === 'fair') return 'keep';
    if (band === 'mispriced') return 'cancel';
    const total = order.totalAmount || 0;
    const remaining = order.remainingAmount == null ? total : order.remainingAmount;
    if (total > 0 && remaining >= total) return 'cancel';
    return 'keep';
}

/**
 * Credits still available for a crossed-book buy.
 * `reserve` is never spent. `cycleCap` limits buys in the current window.
 * A zero cap disables the buy.
 */
function arbHeadroom(credits, reserve, cycleCap, spent) {
    const creditsLeft = Math.max(0, (credits > 0 ? credits : 0) - (reserve > 0 ? reserve : 0));
    const cycleLeft = Math.max(0, (cycleCap > 0 ? cycleCap : 0) - (spent > 0 ? spent : 0));
    return Math.min(creditsLeft, cycleLeft);
}

function arbLimits(globals) {
    const g = globals || {};
    const reserve = g.reserve == null ? ARB_RESERVE_DEFAULT : g.reserve;
    const cycleCap = g.cycleCap == null ? ARB_CYCLE_CAP_DEFAULT : g.cycleCap;
    const window = g.window == null ? ARB_CYCLE_WINDOW_DEFAULT : g.window;
    return {
        reserve: reserve > 0 ? reserve : 0,
        cycleCap: cycleCap > 0 ? cycleCap : 0,
        window: window > 0 ? window : ARB_CYCLE_WINDOW_DEFAULT,
    };
}

function arbCycleState(previous, now, window) {
    const span = window > 0 ? window : ARB_CYCLE_WINDOW_DEFAULT;
    if (!previous || !(previous.tick > 0) || previous.tick + span <= now) {
        return {tick: now, spent: 0};
    }
    return {tick: previous.tick, spent: previous.spent > 0 ? previous.spent : 0};
}

/**
 * Best foreign ask and bid after transfer energy, from one cached book side.
 * `distanceFn(roomName)` returns a linear distance, or < 0 to skip the order.
 * The book is crossed when the bid nets more per unit than the ask costs.
 */
function crossedQuote(buys, sells, energyPrice, distanceFn, minAmount) {
    const min = minAmount > 0 ? minAmount : 1;
    const dist = typeof distanceFn === 'function' ? distanceFn : () => 0;
    let ask = null;
    let askUnit = Infinity;
    let askDistance = 0;
    const sellList = sells || [];
    for (let i = 0; i < sellList.length; i++) {
        const order = sellList[i];
        if (!order || (order.remainingAmount || 0) < min || !(order.price > 0)) continue;
        const distance = dist(order.roomName);
        if (!(distance >= 0)) continue;
        const unit = buyUnitCost(order.price, distance, energyPrice);
        if (unit < askUnit) {
            ask = order;
            askUnit = unit;
            askDistance = distance;
        }
    }
    if (!ask) return null;
    let bid = null;
    let bidUnit = -Infinity;
    let bidDistance = 0;
    const buyList = buys || [];
    for (let i = 0; i < buyList.length; i++) {
        const order = buyList[i];
        if (!order || (order.remainingAmount || 0) < min || !(order.price > 0)) continue;
        const distance = dist(order.roomName);
        if (!(distance >= 0)) continue;
        const unit = sellUnitNet(order.price, distance, energyPrice);
        if (unit > bidUnit) {
            bid = order;
            bidUnit = unit;
            bidDistance = distance;
        }
    }
    if (!bid || !(bidUnit > askUnit)) return null;
    return {
        ask: ask,
        bid: bid,
        askUnit: askUnit,
        bidUnit: bidUnit,
        askDistance: askDistance,
        bidDistance: bidDistance,
        unitProfit: bidUnit - askUnit,
    };
}

/**
 * How much of a crossed pair to flip. Energy for both legs and the credit
 * budget cap the lot. Returns null when the lot is too small to be worth it.
 */
function arbLot(limits) {
    const o = limits || {};
    const minAmount = o.minAmount > 0 ? o.minAmount : 1;
    const maxAmount = o.maxAmount > 0 ? o.maxAmount : minAmount;
    const askPrice = o.askPrice > 0 ? o.askPrice : 0;
    const unitProfit = o.unitProfit > 0 ? o.unitProfit : 0;
    if (!(askPrice > 0) || !(unitProfit > 0)) return null;
    let amount = Math.min(
        o.askRemaining > 0 ? o.askRemaining : 0,
        o.bidRemaining > 0 ? o.bidRemaining : 0,
        o.freeCapacity > 0 ? o.freeCapacity : 0,
        maxAmount
    );
    amount = Math.floor(amount);
    if (o.budget >= 0) amount = Math.min(amount, Math.floor((o.budget > 0 ? o.budget : 0) / askPrice));
    const buyFactor = o.buyFactor > 0 ? o.buyFactor : 0;
    const sellFactor = o.sellFactor > 0 ? o.sellFactor : 0;
    const energy = o.energy > 0 ? o.energy : 0;
    const energyFor = (n) => Math.ceil(n * buyFactor) + Math.ceil(n * sellFactor);
    while (amount >= minAmount && energyFor(amount) > energy) {
        const next = Math.floor(amount * 0.75);
        amount = next < amount ? next : amount - 1;
    }
    if (amount < minAmount) return null;
    const profit = unitProfit * amount;
    const minProfit = o.minProfit > 0 ? o.minProfit : 0;
    if (profit < minProfit) return null;
    return {amount: amount, profit: profit, energy: energyFor(amount), cost: askPrice * amount};
}

const ENERGY_BUY_CAP_RATIO = 1.1;

/**
 * Price for one energy buy order. Bid at the current market, and a hair
 * above the best competing bid when that still fits under the cap.
 * A book we cannot reach without overpaying returns 0 so the caller skips
 * the order instead of posting another unfilled one.
 */
function energyBuyPrice(market, opts) {
    const fair = +market || 0;
    if (!(fair > 0)) return 0;
    const o = opts || {};
    const capRatio = o.capRatio > 0 ? o.capRatio : ENERGY_BUY_CAP_RATIO;
    const cap = fair * capRatio;
    let price = fair;
    const bestBuy = +o.bestBuy || 0;
    if (bestBuy > cap) return 0;
    if (bestBuy > 0) {
        const beat = bestBuy + (o.tick > 0 ? o.tick : 0.001);
        if (beat > price) price = beat;
    }
    if (price > cap) return 0;
    return Math.round(price * 1000) / 1000;
}

/** create a missing order, reprice the one we have, or leave it alone. */
function energyBuyDecision(existing, price) {
    if (!(price > 0)) return 'skip';
    if (!existing) return 'create';
    const cur = +existing.price || 0;
    if (!(cur > 0)) return 'reprice';
    if (Math.abs(cur - price) <= price * 0.02) return 'keep';
    return 'reprice';
}

module.exports = {
    PRICE_CHANGE_MIN_RATIO,
    RESTING_ASK_RATIO,
    LOW_BOOK_RATIO,
    LISTING_FULLNESS,
    STALE_ORDER_TICKS,
    ARB_RESERVE_DEFAULT,
    ARB_CYCLE_CAP_DEFAULT,
    ARB_CYCLE_WINDOW_DEFAULT,
    transferFactor,
    unitTransferCredits,
    priceGapMatters,
    summarizeHistory,
    fairFromHistory,
    aboveMarketAsk,
    listingStyle,
    pressureDepth,
    fireSaleFloorRatio,
    restingSellPrice,
    buyUnitCost,
    sellUnitNet,
    energyOpportunityPrice,
    deferOrderScan,
    indexOrders,
    pickBestBuyDeal,
    armsReverseCooldown,
    sellStaleBounds,
    buyStaleBounds,
    staleOrderDecision,
    arbHeadroom,
    arbLimits,
    arbCycleState,
    crossedQuote,
    arbLot,
    ENERGY_BUY_CAP_RATIO,
    energyBuyPrice,
    energyBuyDecision,
};
