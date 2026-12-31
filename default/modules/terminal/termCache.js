/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Global order cache and terminal cache pruning.

 */


const state = require('termState');
const {buildEquivalenceMap} = require('termNetwork');
const {warehouseBag} = require('termKeep');
const {deferOrderScan, indexOrders} = require('termMarketMath');
const {bookFetchAllowed, currentBootAge, MARKET_BOOT_FLOOR} = require('termMarketGuard');


const GLOBAL_ORDERS_TTL = 250;
// Hot ticks may keep a book up to this age instead of paying for getAllOrders.
const GLOBAL_ORDERS_STALE_TTL = 1000;

function indexGlobalOrders(orders) {
    const myRooms = typeof MY_ROOMS !== 'undefined' && MY_ROOMS ? MY_ROOMS : [];
    return indexOrders(orders, myRooms);
}

function orderScanHot() {
    const tickLimit = (Game.cpu && Game.cpu.tickLimit) || 500;
    const used = Game.cpu.getUsed();
    const bucket = (Game.cpu && Game.cpu.bucket) || 10000;
    return used > tickLimit * 0.55 || (tickLimit - used) < 100 || bucket < 2000;
}

function getCachedGlobalOrders() {
    const cache = state.globalOrdersCache;
    const age = Game.time - (cache.tick || 0);
    const hasBook = !!(cache.orders && cache.orders.length && cache.tick > 0);
    let hot = false;
    if (hasBook && age >= GLOBAL_ORDERS_TTL && age < GLOBAL_ORDERS_STALE_TTL) hot = orderScanHot();
    if (deferOrderScan({
        hasBook: hasBook,
        age: age,
        ttl: GLOBAL_ORDERS_TTL,
        staleTtl: GLOBAL_ORDERS_STALE_TTL,
        hot: hot,
    })) {
        return cache.orders;
    }
    // At most one getAllOrders per tick, and none inside the boot floor after
    // a global reset. Callers get the last book (or an empty one) instead.
    if (!bookFetchAllowed(cache.tick, Game.time, currentBootAge(), MARKET_BOOT_FLOOR)) {
        return cache.orders || [];
    }
    try {
        const jobs = require('module.periodicJobs');
        if (!jobs.tickOpen() || !jobs.claimKind(jobs.KIND.MARKET)) {
            return cache.orders || [];
        }
    } catch (e) { /* schedule optional */ }
    const t0 = Game.cpu.getUsed();
    state.globalOrdersCache.tick = Game.time;
    state.globalOrdersCache.orders = Game.market.getAllOrders();
    if (typeof noteMarketCpu === 'function') noteMarketCpu(Game.cpu.getUsed() - t0);
    state.globalOrdersCache.index = indexGlobalOrders(state.globalOrdersCache.orders);
    state.globalOrdersCache.indexTick = Game.time;
    return state.globalOrdersCache.orders;
}

function getOrdersIndex() {
    const cache = state.globalOrdersCache;
    if (!cache.orders) getCachedGlobalOrders();
    if (!cache.index || cache.indexTick !== cache.tick) {
        cache.index = indexGlobalOrders(cache.orders || []);
        cache.indexTick = cache.tick;
    }
    return cache.index;
}

/** Orders for one resource/type. Foreign-only skips our own rooms. */
function ordersFor(resource, type, foreignOnly) {
    const idx = getOrdersIndex();
    const bucket = idx.byResource[resource];
    if (!bucket) return [];
    if (!foreignOnly) return type === ORDER_BUY ? bucket.buy : bucket.sell;
    const foreign = type === ORDER_BUY ? bucket.foreignBuy : bucket.foreignSell;
    if (foreign) return foreign;
    const my = idx.myRooms;
    const list = type === ORDER_BUY ? bucket.buy : bucket.sell;
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const o = list[i];
        if (o.roomName && my.has(o.roomName)) continue;
        out.push(o);
    }
    return out;
}

function roomOrderKey(roomName, resourceType, type) {
    return roomName + '\0' + type + '\0' + resourceType;
}

function empireOrderKey(resourceType, type) {
    return type + '\0' + resourceType;
}

function ownedOrderRoom(name) {
    return !!(name && typeof MY_ROOMS !== 'undefined' && MY_ROOMS && MY_ROOMS.includes(name));
}

function indexMyOrders(orders) {
    const roomHits = Object.create(null);
    const empireHits = Object.create(null);
    if (orders) {
        for (const id in orders) {
            const order = orders[id];
            if (!order) continue;
            roomHits[roomOrderKey(order.roomName, order.resourceType, order.type)] = 1;
            if (ownedOrderRoom(order.roomName)) {
                empireHits[empireOrderKey(order.resourceType, order.type)] = 1;
            }
        }
    }
    const cache = state.myOrdersCache;
    cache.roomHits = roomHits;
    cache.empireHits = empireHits;
}

function noteIndexedOrder(order) {
    if (!order) return;
    const cache = state.myOrdersCache;
    if (!cache.roomHits) cache.roomHits = Object.create(null);
    cache.roomHits[roomOrderKey(order.roomName, order.resourceType, order.type)] = 1;
    if (ownedOrderRoom(order.roomName)) {
        if (!cache.empireHits) cache.empireHits = Object.create(null);
        cache.empireHits[empireOrderKey(order.resourceType, order.type)] = 1;
    }
}

function getCachedMyOrders() {
    if (state.myOrdersCache.tick !== Game.time) {
        state.myOrdersCache.tick = Game.time;
        // Copy so same-tick creates can be recorded without mutating Game.market.orders.
        // createOrder does not appear in Game.market.orders until the following tick.
        const orders = {};
        const live = Game.market.orders;
        for (const id in live) orders[id] = live[id];
        state.myOrdersCache.orders = orders;
        indexMyOrders(orders);
    }
    return state.myOrdersCache.orders;
}

function hasRoomOrder(myOrders, roomName, resourceType, type) {
    const orders = myOrders || getCachedMyOrders();
    if (!orders) return false;
    const cache = state.myOrdersCache;
    if (orders === cache.orders && cache.roomHits) {
        return !!cache.roomHits[roomOrderKey(roomName, resourceType, type)];
    }
    for (const id in orders) {
        const order = orders[id];
        if (order && order.roomName === roomName && order.resourceType === resourceType && order.type === type) {
            return true;
        }
    }
    return false;
}

function hasEmpireOrder(myOrders, resourceType, type) {
    const orders = myOrders || getCachedMyOrders();
    if (!orders) return false;
    const cache = state.myOrdersCache;
    if (orders === cache.orders && cache.empireHits) {
        return !!cache.empireHits[empireOrderKey(resourceType, type)];
    }
    for (const id in orders) {
        const order = orders[id];
        if (order && order.resourceType === resourceType && order.type === type
            && order.roomName && MY_ROOMS.includes(order.roomName)) {
            return true;
        }
    }
    return false;
}

function recordCreatedOrder(order) {
    if (!order || !order.roomName || !order.resourceType || !order.type) return;
    const orders = getCachedMyOrders();
    const id = `pending_${order.roomName}_${order.type}_${order.resourceType}`;
    const row = {
        id,
        type: order.type,
        resourceType: order.resourceType,
        roomName: order.roomName,
        price: order.price,
        remainingAmount: order.totalAmount,
        amount: order.totalAmount,
        totalAmount: order.totalAmount,
        active: true,
        pending: true,
        created: Game.time
    };
    orders[id] = row;
    noteIndexedOrder(row);
}

function pruneTerminalCaches() {
    const roomSet = new Set(MY_ROOMS);
    for (const name in state.lastRun) {
        if (name !== 'updates' && !roomSet.has(name)) delete state.lastRun[name];
    }
    for (const name in state.usedTerminals) {
        if (!roomSet.has(name)) delete state.usedTerminals[name];
    }
}

function derivedCommodityTotals(room) {
    if (!room) return Object.create(null);
    if (room._derivedCommodityTick === Game.time) return room._derivedCommodity;
    const equivalence = buildEquivalenceMap();
    const bag = warehouseBag(room);
    const totals = Object.create(null);
    for (const product of Object.keys(equivalence)) {
        const qty = (bag && bag[product]) || 0;
        if (!qty) continue;
        const entries = equivalence[product];
        for (let i = 0; i < entries.length; i++) {
            const {base, ratio} = entries[i];
            totals[base] = (totals[base] || 0) + qty * ratio;
        }
    }
    room._derivedCommodity = totals;
    room._derivedCommodityTick = Game.time;
    return totals;
}

function getDerivedCommodityAmount(room, mineral) {
    return derivedCommodityTotals(room)[mineral] || 0;
}

module.exports = {

    getCachedGlobalOrders,

    getCachedMyOrders,

    getOrdersIndex,

    ordersFor,

    hasRoomOrder,

    hasEmpireOrder,

    recordCreatedOrder,

    pruneTerminalCaches,

    getDerivedCommodityAmount,

};
