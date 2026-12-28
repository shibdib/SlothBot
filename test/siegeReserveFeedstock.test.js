'use strict';

const assert = require('assert');
const Module = require('module');
const {describe, it, beforeEach, after} = require('node:test');

// --- Mutable test state ---
const state = {
    stock: {},
    supply: {},
    resourceTotalCalls: {},
    effectiveSupplyCalls: {},
};

// --- Globals required by the modules under test ---
global.ALL_BOOSTS = [
    'UH', 'UO', 'KH', 'KO', 'LH', 'LO', 'ZH', 'ZO', 'GH', 'GO',
    'UH2O', 'UHO2', 'KH2O', 'KHO2', 'LH2O', 'LHO2', 'ZH2O', 'ZHO2', 'GH2O', 'GHO2',
    'XUH2O', 'XUHO2', 'XKH2O', 'XKHO2', 'XLH2O', 'XLHO2', 'XZH2O', 'XZHO2', 'XGH2O', 'XGHO2',
];
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X', 'G'];
global.REACTION_AMOUNT = 10000;
global.BOOST_AMOUNT = () => 1000;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_GHODIUM_MELT = 'ghodium_melt';
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.TERMINAL_ENERGY_BUFFER = 10000;
global.SELL_ENERGY = false;
global.SELL_BOOSTS = false;
global.MY_ROOMS = ['W1N1', 'W2N2'];
global.MY_USERNAME = 'me';
global.FRIENDLIES = [];
global.HOSTILES = [];
global.INTEL = {};
global.BOOST_COMPONENTS = {};
global.BOOSTS = {};
global.HEAL = 'heal';
global.TOUGH = 'tough';
global.HEAL_POWER = 12;
global.BOOST_USE = {
    heal: ['XLHO2', 'LHO2', 'LO'],
    tough: ['XGHO2', 'GHO2', 'GO'],
};
global.Game = {
    time: 1000,
    rooms: {},
    market: { credits: 0 },
    map: { getRoomLinearDistance: () => 1 },
};
global.Memory = {};
global.getResourceTotal = (resource) => {
    state.resourceTotalCalls[resource] = (state.resourceTotalCalls[resource] || 0) + 1;
    return state.stock[resource] || 0;
};

// --- Module stubs ---
const termKeepStub = {
    getRoomKeepAmount: () => 0,
    getPressureProtectAmount: () => Infinity,
    warehouseAmount: () => 0,
    warehouseBag: () => ({}),
    warehouseEmpireAmount: () => 0,
    isCombatT3Boost: () => false,
    combatExportFloor: () => 0,
    combatWorkingStock: () => 0,
    combatDefenseReserve: () => 0,
};

const termNetworkStub = {
    canEmpireSell: () => true,
    getEffectiveSupply: (resource) => {
        state.effectiveSupplyCalls[resource] = (state.effectiveSupplyCalls[resource] || 0) + 1;
        return state.supply[resource] || 0;
    },
    getEmpireDemand: () => 0,
    compressedSellableUnits: () => 0,
};

const reactionPlanStub = {
    markChainReagents: (set) => {
        set['O'] = 1;
        set['H'] = 1;
        set['K'] = 1;
        set['KHO2'] = 1;
    },
    nukerGhodiumShort: () => false,
    nukerGhodiumMeltBlocked: () => false,
    NUKER_G_BATCH: 1000,
};

const colonyProfileStub = {
    isLaunchRoom: (room) => !!(room && room.memory && room.memory.forceRole === 'launch'),
};

const reactionGovernorStub = {
    isCombatResource: () => false,
    combatSellKeep: () => 0,
    intermediateInDemand: () => false,
    intermediateReserve: () => 0,
};

const boostClaimStub = {
    relaxHold: () => null,
};

const bodySiegeBoostsStub = {
    getSiegeTowerDamage: () => 0,
    getMaxSiegeHealParts: () => 0,
};

function TerminalControl() {}
TerminalControl.prototype = {};

const STUBS = {
    termKeep: termKeepStub,
    termNetwork: termNetworkStub,
    termClass: TerminalControl,
    'module.reactionPlan': reactionPlanStub,
    'module.colonyProfile': colonyProfileStub,
    'module.reactionGovernor': reactionGovernorStub,
    'module.boostClaim': boostClaimStub,
    bodySiegeBoosts: bodySiegeBoostsStub,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    return originalLoad.call(this, request, parent, isMain);
};

// --- Load modules under test ---
const siegeReserve = require('../default/modules/siegeReserve');
STUBS['siegeReserve'] = siegeReserve;
require('../default/modules/terminal/termInventory');

// --- Helpers ---
function resetState() {
    state.stock = {};
    state.supply = {};
    state.resourceTotalCalls = {};
    state.effectiveSupplyCalls = {};
    global.Game.time += 1;
    global.Memory = {};
    global.Game.rooms = {};
}

function makeLaunchRoom(name) {
    return {
        name,
        memory: { forceRole: 'launch' },
        terminal: {
            store: {},
            pos: { roomName: name },
        },
        store: {},
        controller: { level: 8, my: true },
        level: 8,
        energyState: 3,
        labs: [],
    };
}

function makeTerminal(room, resource, amount) {
    return {
        store: { [resource]: amount },
        room,
    };
}

// --- Tests ---
describe('siegeReserve feedstock reserve', function () {
    beforeEach(function () {
        resetState();
        global.Game.rooms['W1N1'] = makeLaunchRoom('W1N1');
    });

    it('does not ban T3 feedstock sales while empire stock is at or above the reserve', function () {
        state.stock = { O: 20000, H: 20000, K: 20000, KHO2: 20000 };
        for (const res of ['O', 'H', 'K', 'KHO2']) {
            assert.strictEqual(
                siegeReserve.blockHealFeedSale(res),
                false,
                `${res} should be sellable when stock is above the reserve`
            );
        }
    });

    it('bans T3 feedstock sales while empire stock is below the reserve', function () {
        state.stock = { O: 5000, H: 5000, K: 5000, KHO2: 5000 };
        for (const res of ['O', 'H', 'K', 'KHO2']) {
            assert.strictEqual(
                siegeReserve.blockHealFeedSale(res),
                true,
                `${res} should be blocked when stock is below the reserve`
            );
        }
    });

    it('computeSellableAmount returns surplus above the reserve', function () {
        state.stock = { O: 20000 };
        state.supply = { O: 20000 };
        const room = global.Game.rooms['W1N1'];
        const terminal = makeTerminal(room, 'O', 20000);
        const tc = Object.create(TerminalControl.prototype);
        const sellable = tc.computeSellableAmount(terminal, 'O');
        assert.ok(sellable > 0, `expected sellable > 0, got ${sellable}`);
    });

    it('runs empire sums once per resource per tick across terminals', function () {
        state.stock = { O: 20000 };
        state.supply = { O: 20000 };
        const room = global.Game.rooms['W1N1'];
        const t1 = makeTerminal(room, 'O', 20000);
        const t2 = makeTerminal(room, 'O', 20000);
        const tc = Object.create(TerminalControl.prototype);
        tc.computeSellableAmount(t1, 'O');
        tc.computeSellableAmount(t2, 'O');
        assert.strictEqual(state.resourceTotalCalls['O'], 1, 'getResourceTotal should run once per tick');
        assert.strictEqual(state.effectiveSupplyCalls['O'], 1, 'getEffectiveSupply should run once per tick');
    });
});

after(function () {
    Module._load = originalLoad;
});
