/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Boot floor and per-tick fetch budgets for the market. Keeps
 * Game.market.getAllOrders and Game.market.getHistory from landing on the same
 * tick as the whole market desk, and from refilling everything right after a
 * global reset. Planned and emergency transfers never consult this module.
 */

'use strict';

// Ticks after a global reset before the book, history, and desk may run.
const MARKET_BOOT_FLOOR = 30;
// Fresh Game.market.getHistory calls allowed per tick.
const HISTORY_FETCH_CAP = 2;

const LOADED_AT = typeof Game !== 'undefined' && Game ? Game.time : 0;
let historyBudget = null;

function bootDeferred(age, floor) {
    if (typeof age !== 'number' || isNaN(age)) return false;
    const f = floor > 0 ? floor : 0;
    return (age > 0 ? age : 0) < f;
}

/**
 * Ticks since this heap came up. Uses the global reset stamp when it is set,
 * and the tick this module loaded otherwise, so a missing stamp cannot hold
 * market fetches off forever.
 */
function currentBootAge() {
    if (typeof Game === 'undefined' || !Game) return Infinity;
    const sinceLoad = Game.time - LOADED_AT;
    if (typeof ticksSinceLastGlobalReset === 'function'
        && typeof Memory !== 'undefined' && Memory && Memory.lastGlobalReset) {
        return Math.min(sinceLoad, ticksSinceLastGlobalReset());
    }
    return sinceLoad;
}

/**
 * One fetch budget per tick. A new tick resets the count.
 * Returns whether one more fetch is allowed and the budget to carry forward.
 */
function takeFetchSlot(budget, now, cap) {
    const limit = cap > 0 ? cap : 1;
    const used = budget && budget.tick === now ? budget.used : 0;
    if (used >= limit) return {ok: false, budget: {tick: now, used: used}};
    return {ok: true, budget: {tick: now, used: used + 1}};
}

/**
 * Whether getAllOrders may run this tick. Never twice in one tick, and not
 * while the bot is still inside the boot floor after a global reset.
 */
function bookFetchAllowed(lastTick, now, bootAge, floor) {
    if (lastTick === now) return false;
    return !bootDeferred(bootAge, floor);
}

/**
 * The market desk (housekeeping, pressure listing, active and passive orders)
 * yields a tick that already paid for a fresh book, and yields during the
 * boot floor. Planned and emergency transfers never call this.
 */
function deskRunsThisTick(bookPaid, seasonNoMarket, bootAge) {
    if (bookPaid || seasonNoMarket) return false;
    return !bootDeferred(bootAge == null ? Infinity : bootAge, MARKET_BOOT_FLOOR);
}

/**
 * History lookup with a per-tick cap on fresh fetches. A fresh entry is
 * returned as is. An expired entry is refreshed only when a slot is open, and
 * keeps serving its last-known stats otherwise. A resource never seen before
 * gets `fallback()` until a slot opens.
 */
function historyLookup(store, resource, now, fetchStats, opts) {
    const o = opts || {};
    const ttl = o.ttl > 0 ? o.ttl : 1000;
    const cap = o.cap > 0 ? o.cap : HISTORY_FETCH_CAP;
    const cached = store[resource];
    if (cached && cached.data && cached.tick && now - cached.tick < ttl) return cached.data;
    const bootAge = o.bootAge == null ? Infinity : o.bootAge;
    if (!bootDeferred(bootAge, MARKET_BOOT_FLOOR)) {
        const slot = takeFetchSlot(historyBudget, now, cap);
        historyBudget = slot.budget;
        if (slot.ok) {
            const data = fetchStats(resource);
            store[resource] = {data: data, tick: now};
            return data;
        }
    }
    if (cached && cached.data) return cached.data;
    return typeof o.fallback === 'function' ? o.fallback() : null;
}

module.exports = {
    MARKET_BOOT_FLOOR,
    HISTORY_FETCH_CAP,
    bootDeferred,
    currentBootAge,
    takeFetchSlot,
    bookFetchAllowed,
    deskRunsThisTick,
    historyLookup,
};
