/*
 * myOrders is indexed once per tick. hasRoomOrder / hasEmpireOrder match a
 * full scan, and orderCleanup still cancels the same conflict/duplicate set
 * without walking every order for every order.
 * Run: node test/myorders-index-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

class TerminalControl {
    constructor(room) {
        this.room = room;
    }
}

const state = {
    myOrdersCache: {tick: -1, orders: null},
    lastRun: {},
    usedTerminals: {},
    globalOrdersCache: {tick: -1, orders: []},
    priceUpdateTracker: {},
};

const stubs = {
    termState: state,
    termNetwork: {buildEquivalenceMap: () => ({})},
    termKeep: {warehouseAmount: () => 0, warehouseBag: () => ({})},
    termMarketMath: {
        deferOrderScan: () => true,
        indexOrders: () => ({byResource: {}, myRooms: new Set()}),
        fairFromHistory: () => 1,
        priceGapMatters: () => false,
        restingSellPrice: () => 1,
        RESTING_ASK_RATIO: 0.8,
        aboveMarketAsk: () => 1,
        listingStyle: () => 'rest',
        pressureDepth: () => 0,
        fireSaleFloorRatio: () => 0.8,
        staleOrderDecision: () => 'keep',
        sellStaleBounds: () => ({}),
        buyStaleBounds: () => ({}),
        STALE_ORDER_TICKS: 100000,
    },
    termMarketGuard: {
        bookFetchAllowed: () => false,
        currentBootAge: () => 99,
        MARKET_BOOT_FLOOR: 0,
    },
    termMarket: {
        selectMarketHub: () => 'W1',
        shouldProcureResource: () => true,
        isMarketProcureResource: () => true,
        isCompressedBar: () => false,
        maxBarBuyPrice: () => 1,
    },
    termBudget: {
        getCreditFloor: () => 0,
        getSpendingAccount: () => 0,
        canAffordCredits: () => true,
        recordCreditSpend: () => {},
    },
    termClass: TerminalControl,
    termCache: null,
};

function stubRequire(name) {
    if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
    throw new Error('unstubbed require: ' + name);
}

function load(rel) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const moduleObj = {exports: {}};
    new Function('require', 'module', 'exports', src)(stubRequire, moduleObj, moduleObj.exports);
    return moduleObj.exports;
}

global.OK = 0;
global.ORDER_SELL = 'sell';
global.ORDER_BUY = 'buy';
global.RESOURCE_ENERGY = 'energy';
global.REACTION_AMOUNT = 3000;
global.ALL_BOOSTS = [];
global.SELL_BOOSTS = true;
global.SELL_ENERGY = true;
global.MY_ROOMS = ['W1', 'W2'];
global.log = {a() {}, e() {}, i() {}, w() {}, d() {}};
global.Memory = {_banker: {spendingAccount: 0}};
global.latestMarketHistory = () => ({avg: 1, median: 1});
function ownedRoom(name) {
    return {
        name,
        level: 8,
        controller: {level: 8},
        terminal: {store: {}},
        energyState: 3,
    };
}
global.Game = {
    time: 50,
    shard: {name: 'shard3'},
    rooms: {
        W1: ownedRoom('W1'),
        W2: ownedRoom('W2'),
    },
    market: {orders: {}, credits: 1e9, cancelOrder: () => 0},
};

const termCache = load('default/modules/terminal/termCache.js');
stubs.termCache = termCache;
load('default/modules/terminal/termPricing.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function naiveRoom(orders, roomName, resourceType, type) {
    for (const id in orders) {
        const order = orders[id];
        if (order && order.roomName === roomName && order.resourceType === resourceType && order.type === type) {
            return true;
        }
    }
    return false;
}

function naiveEmpire(orders, resourceType, type) {
    for (const id in orders) {
        const order = orders[id];
        if (order && order.resourceType === resourceType && order.type === type
            && order.roomName && MY_ROOMS.includes(order.roomName)) {
            return true;
        }
    }
    return false;
}

Game.market.orders = {
    a: {id: 'a', roomName: 'W1', resourceType: 'X', type: ORDER_SELL, active: true, remainingAmount: 100},
    b: {id: 'b', roomName: 'W2', resourceType: 'X', type: ORDER_BUY, active: true, remainingAmount: 50},
    c: {id: 'c', roomName: 'E1', resourceType: 'U', type: ORDER_SELL, active: true, remainingAmount: 10},
    d: {id: 'd', roomName: 'W1', resourceType: 'energy', type: ORDER_SELL, active: true, remainingAmount: 200},
};

const mine = termCache.getCachedMyOrders();
assert(naiveRoom(mine, 'W1', 'X', ORDER_SELL) === termCache.hasRoomOrder(mine, 'W1', 'X', ORDER_SELL),
    'W1 X sell room hit matches a scan');
assert(naiveRoom(mine, 'W2', 'X', ORDER_SELL) === termCache.hasRoomOrder(mine, 'W2', 'X', ORDER_SELL),
    'missing W2 X sell matches a scan');
assert(naiveEmpire(mine, 'X', ORDER_SELL) === termCache.hasEmpireOrder(mine, 'X', ORDER_SELL),
    'empire X sell matches a scan');
assert(naiveEmpire(mine, 'U', ORDER_SELL) === termCache.hasEmpireOrder(mine, 'U', ORDER_SELL),
    'foreign U sell is not an empire listing');
assert(termCache.hasEmpireOrder(mine, 'U', ORDER_SELL) === false, 'E1 is not in MY_ROOMS');

termCache.recordCreatedOrder({
    roomName: 'W2',
    type: ORDER_SELL,
    resourceType: 'K',
    price: 1,
    totalAmount: 100,
});
assert(termCache.hasRoomOrder(mine, 'W2', 'K', ORDER_SELL) === true, 'createOrder is visible the same tick');
assert(termCache.hasEmpireOrder(mine, 'K', ORDER_SELL) === true, 'pending create is an empire listing');

Game.time = 51;
Game.market.orders = {
    a: {id: 'a', roomName: 'W1', resourceType: 'X', type: ORDER_SELL, active: true, remainingAmount: 100},
};
const next = termCache.getCachedMyOrders();
assert(termCache.hasRoomOrder(next, 'W2', 'K', ORDER_SELL) === false, 'next tick drops the pending create');
assert(termCache.hasEmpireOrder(next, 'K', ORDER_SELL) === false, 'next tick drops the pending empire hit');

const cancelled = [];
Game.market.cancelOrder = function (id) {
    cancelled.push(id);
    return 0;
};
const desk = new TerminalControl({name: 'W1'});
desk.pruneNonHubOrders = function () {};
desk.getCreditTrend = function () { return 0; };
desk.determineKeepAmount = function () { return 0; };
desk.sellPriceFloor = function () { return 0; };
desk.fairSellPrice = function () { return 1; };
desk.isCapacityPressured = function () { return false; };
desk.canSellSurplusEnergy = function () { return true; };

const dupA = {id: 'dupA', roomName: 'W1', resourceType: 'X', type: ORDER_SELL, active: true, remainingAmount: 100, price: 2, created: 10};
const dupB = {id: 'dupB', roomName: 'W1', resourceType: 'X', type: ORDER_SELL, active: true, remainingAmount: 80, price: 1, created: 11};
cancelled.length = 0;
desk.orderCleanup({dupA, dupB}, []);
assert(cancelled.indexOf('dupB') !== -1, 'the cheaper duplicate W1 X sell is cancelled');
assert(cancelled.indexOf('dupA') === -1, 'the better-priced W1 X sell is kept');

const buyX = {id: 'buyX', roomName: 'W2', resourceType: 'X', type: ORDER_BUY, active: true, remainingAmount: 40, price: 1, created: 12};
const sellX2 = {id: 'sellX2', roomName: 'W2', resourceType: 'X', type: ORDER_SELL, active: true, remainingAmount: 40, price: 3, created: 13};
cancelled.length = 0;
desk.orderCleanup({buyX, sellX2}, []);
assert(cancelled.indexOf('sellX2') !== -1, 'W2 X sell conflicts with the W2 X buy');
assert(cancelled.indexOf('buyX') === -1, 'the conflicting buy stays');

const sellU1 = {id: 'sellU1', roomName: 'W1', resourceType: 'U', type: ORDER_SELL, active: true, remainingAmount: 10, price: 5, created: 14};
const sellU2 = {id: 'sellU2', roomName: 'W2', resourceType: 'U', type: ORDER_SELL, active: true, remainingAmount: 10, price: 4, created: 15};
cancelled.length = 0;
desk.orderCleanup({sellU1, sellU2}, []);
assert(cancelled.indexOf('sellU2') !== -1, 'the worse empire U sell is cancelled');
assert(cancelled.indexOf('sellU1') === -1, 'the better empire U sell is kept');

Game.rooms.W1.energyState = 1;
const energySell = {id: 'e1', roomName: 'W2', resourceType: 'energy', type: ORDER_SELL, active: true, remainingAmount: 100, price: 1, created: 20};
cancelled.length = 0;
desk.orderCleanup({e1: energySell}, []);
assert(cancelled.indexOf('e1') !== -1, 'an energy sell cancels while a room is energy-short');

if (failed) {
    process.exit(1);
}
console.log('myorders-index-harness: PASS');
process.exit(0);
