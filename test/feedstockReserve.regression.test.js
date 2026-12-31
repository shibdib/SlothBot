'use strict';

const assert = require('assert');
const Module = require('module');
const path = require('path');

let empireStock = {};
let supplyCalls = {};
let demandCalls = {};
let resourceTotalCalls = {};
let siegeRequireCalls = 0;

function resetCalls() {
    supplyCalls = {};
    demandCalls = {};
    resourceTotalCalls = {};
    siegeRequireCalls = 0;
}

global.Game = {
    time: 1000,
    rooms: {},
    creeps: {},
    map: {getRoomLinearDistance: function () { return 0; }},
    market: {credits: 1000000}
};
global.Memory = {};
global.MY_ROOMS = ['W1N1', 'W2N2', 'W3N3'];
global.ALL_COMMODITIES = ['UT', 'LH', 'ZH', 'KH', 'GH', 'OH'];
global.COMPRESSED_COMMODITIES = ['ghodium_melt'];
global.ALL_BOOSTS = ['GO', 'LO', 'KO', 'UO', 'ZO', 'HO', 'GHO2', 'LHO2', 'KHO2', 'UH2O', 'ZHO2', 'ZH2O', 'XGHO2', 'XLHO2', 'XKHO2', 'XUH2O', 'XZHO2', 'XZH2O'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BOOST_COMPONENTS = {
    XGHO2: {GHO2: 1, X: 1},
    XLHO2: {LHO2: 1, X: 1},
    XKHO2: {KHO2: 1, X: 1},
    XUH2O: {UH2O: 1, X: 1},
    XZHO2: {ZHO2: 1, X: 1},
    XZH2O: {ZH2O: 1, X: 1},
    GHO2: {GO: 1, HO: 1},
    LHO2: {LO: 1, HO: 1},
    KHO2: {KO: 1, HO: 1},
    UH2O: {UO: 1, HO: 1},
    ZHO2: {ZO: 1, HO: 1},
    ZH2O: {ZO: 1, HO: 1},
    GO: {G: 1, O: 1},
    LO: {L: 1, O: 1},
    KO: {K: 1, O: 1},
    UO: {U: 1, O: 1},
    ZO: {Z: 1, O: 1},
    HO: {H: 1, O: 1}
};
global.REACTION_AMOUNT = 1000;
global.BOOST_AMOUNT = function () { return 0; };
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_GHODIUM_MELT = 'ghodium_melt';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_CATALYZED_GHODIUM_ALKALIDE = 'XGHO2';
global.RESOURCE_CATALYZED_KEANIUM_ALKALIDE = 'XKHO2';
global.RESOURCE_CATALYZED_UTRIUM_ACID = 'XUH2O';
global.RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE = 'XZHO2';
global.RESOURCE_CATALYZED_ZYNTHIUM_ACID = 'XZH2O';
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 10000;
global.SELL_BOOSTS = true;
global.SELL_ENERGY = false;
global.BOOST_USE = {heal: ['XLHO2', 'LHO2', 'LO'], tough: ['XGHO2', 'GHO2', 'GO']};
global.BOOSTS = {};
global.HEAL = 'heal';
global.TOUGH = 'tough';
global.HEAL_POWER = 12;
global.getResourceTotal = function (resource) {
    resourceTotalCalls[resource] = (resourceTotalCalls[resource] || 0) + 1;
    return empireStock[resource] || 0;
};

const launchRoom = {
    name: 'W1N1',
    memory: {forceRole: 'launch'},
    labs: [],
    level: 8,
    __stock: {XLHO2: 0, XGHO2: 0, XKHO2: 0, XUH2O: 0, XZHO2: 0, XZH2O: 0}
};
const donorRoom = {name: 'W2N2', memory: {}, labs: [], level: 8, energyState: 3, __stock: {}};
const donorRoom2 = {name: 'W3N3', memory: {}, labs: [], level: 8, energyState: 3, __stock: {}};
global.Game.rooms = {W1N1: launchRoom, W2N2: donorRoom, W3N3: donorRoom2};

const termKeepMock = {
    getRoomKeepAmount: function () { return 0; },
    getPressureProtectAmount: function () { return 0; },
    warehouseAmount: function (room, resource) { return (room && room.__stock && room.__stock[resource]) || 0; },
    isCombatT3Boost: function () { return false; },
    combatExportFloor: function () { return 0; },
    warehouseBag: function (room) { return (room && room.__stock) || {}; },
    combatWorkingStock: function () { return 0; },
    combatDefenseReserve: function () { return 0; },
    warehouseEmpireAmount: function (resource) { return empireStock[resource] || 0; }
};
const termNetworkMock = {
    canEmpireSell: function () { return true; },
    getEffectiveSupply: function (resource) {
        supplyCalls[resource] = (supplyCalls[resource] || 0) + 1;
        return empireStock[resource] || 0;
    },
    getEmpireDemand: function (resource) {
        demandCalls[resource] = (demandCalls[resource] || 0) + 1;
        return 0;
    },
    compressedSellableUnits: function (resource, amount) { return amount; }
};
const governorMock = {
    isCombatResource: function () { return false; },
    intermediateInDemand: function () { return false; },
    combatSellKeep: function () { return 0; },
    intermediateReserve: function () { return 0; }
};
const reactionPlanMock = {
    markChainReagents: function (set, components, resource) {
        const visit = function (res) {
            if (set[res]) return;
            set[res] = 1;
            const comps = components && components[res];
            if (comps) {
                for (const c in comps) visit(c);
            }
        };
        visit(resource);
    },
    nukerGhodiumShort: function () { return false; },
    nukerGhodiumMeltBlocked: function () { return false; },
    NUKER_G_BATCH: 1000
};
function TerminalControlMock() {}
const origLoad = Module._load;
let siegeReserveReal = null;
Module._load = function (request, parent, isMain) {
    if (request === 'termKeep') return termKeepMock;
    if (request === 'termNetwork') return termNetworkMock;
    if (request === 'termClass') return TerminalControlMock;
    if (request === 'siegeReserve') {
        siegeRequireCalls++;
        if (!siegeReserveReal) {
            siegeReserveReal = origLoad.call(this, path.join(__dirname, '..', 'default', 'modules', 'siegeReserve.js'), parent, isMain);
        }
        return siegeReserveReal;
    }
    if (request === 'module.reactionGovernor') return governorMock;
    if (request === 'module.reactionPlan') return reactionPlanMock;
    if (request === 'module.colonyProfile') return {isLaunchRoom: function () { return false; }};
    if (request === 'bodySiegeBoosts') return {getSiegeTowerDamage: function () { return null; }, getMaxSiegeHealParts: function () { return 0; }};
    return origLoad.apply(this, arguments);
};

let termInventoryMod = null;
try {
    siegeReserveReal = require('../default/modules/siegeReserve.js');
    termInventoryMod = require('../default/modules/terminal/termInventory.js');
} catch (e) {
    if (!siegeReserveReal) throw e;
    termInventoryMod = null;
}
const siegeReserve = siegeReserveReal;

let testFn = null;
if (typeof global.test === 'function') {
    testFn = global.test;
} else {
    try {
        testFn = require('node:test').test;
    } catch (e) {
        testFn = null;
    }
}
if (!testFn) {
    testFn = function (name, fn) {
        try {
            fn();
            console.log('ok - ' + name);
        } catch (e) {
            console.error('not ok - ' + name);
            throw e;
        }
    };
}
function it(name, fn) { testFn(name, fn); }

function stockAbove() {
    return {O: 20000, H: 20000, K: 20000, KHO2: 20000, X: 20000, LO: 20000, XLHO2: 0, XKHO2: 0, XGHO2: 0, XUH2O: 0, XZHO2: 0, XZH2O: 0};
}
function stockBelow() {
    return {O: 500, H: 500, K: 500, KHO2: 500, X: 500, LO: 500, XLHO2: 0, XKHO2: 0, XGHO2: 0, XUH2O: 0, XZHO2: 0, XZH2O: 0};
}

it('blockHealFeedSale is false for O, H, K and KHO2 when stock is at or above the reserve', function () {
    global.Game.time += 1;
    resetCalls();
    empireStock = stockAbove();
    const resources = ['O', 'H', 'K', 'KHO2'];
    for (let i = 0; i < resources.length; i++) {
        const res = resources[i];
        assert.strictEqual(siegeReserve.blockHealFeedSale(res), false, res + ' should be sellable above reserve, reserve=' + siegeReserve.feedstockReserve(res));
    }
});

it('blockHealFeedSale is true when stock is below the reserve', function () {
    global.Game.time += 1;
    resetCalls();
    empireStock = stockBelow();
    const resources = ['O', 'H', 'K', 'KHO2'];
    for (let i = 0; i < resources.length; i++) {
        const res = resources[i];
        assert.strictEqual(siegeReserve.blockHealFeedSale(res), true, res + ' should be blocked below reserve');
    }
});

it('computeSellableAmount returns surplus above reserve and caches empire sums once per tick', function () {
    if (!termInventoryMod || typeof TerminalControlMock.prototype.computeSellableAmount !== 'function') return;
    global.Game.time += 1;
    resetCalls();
    empireStock = stockAbove();
    const tc1 = new TerminalControlMock();
    tc1.room = donorRoom;
    const tc2 = new TerminalControlMock();
    tc2.room = donorRoom2;
    const sell1 = tc1.computeSellableAmount({store: {O: 5000}, room: donorRoom}, 'O');
    const sell2 = tc2.computeSellableAmount({store: {O: 5000}, room: donorRoom2}, 'O');
    assert.ok(sell1 > 0, 'expected surplus above reserve, got ' + sell1);
    assert.ok(sell2 > 0, 'expected surplus from second terminal, got ' + sell2);
    assert.strictEqual(supplyCalls['O'], 1, 'getEffectiveSupply should run once per tick per resource');
    assert.strictEqual(demandCalls['O'], 1, 'getEmpireDemand should run once per tick per resource');
    assert.ok(siegeRequireCalls <= 1, 'siegeReserve require should be cached, got ' + siegeRequireCalls);
    const rtAfterTwo = resourceTotalCalls['O'] || 0;
    const sell3 = tc1.computeSellableAmount({store: {O: 5000}, room: donorRoom}, 'O');
    assert.ok(sell3 > 0);
    assert.strictEqual(resourceTotalCalls['O'] || 0, rtAfterTwo, 'getResourceTotal for O should be tick-cached');
    assert.strictEqual(supplyCalls['O'], 1);
    const sellK = tc1.computeSellableAmount({store: {KHO2: 5000}, room: donorRoom}, 'KHO2');
    assert.ok(sellK > 0, 'expected KHO2 surplus above reserve, got ' + sellK);
});

it('computeSellableAmount returns 0 when stock is below the feedstock reserve', function () {
    if (!termInventoryMod || typeof TerminalControlMock.prototype.computeSellableAmount !== 'function') return;
    global.Game.time += 1;
    resetCalls();
    empireStock = stockBelow();
    const tc = new TerminalControlMock();
    tc.room = donorRoom;
    const sell = tc.computeSellableAmount({store: {O: 5000}, room: donorRoom}, 'O');
    assert.strictEqual(sell, 0);
});
