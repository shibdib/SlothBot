'use strict';
/**
 * Regression harness for PR #106: pressure dumps must not fire-sell below
 * empire reserves. Covers default/modules/terminal/termInventory.js.
 * Plain Node. Stubs live in memory only (Module._load hook).
 * Run: node test/market-sell-reserve-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

// Ambient Screeps globals read by termInventory.js.
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_GHODIUM_MELT = 'ghodium_melt';
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = ['ghodium_melt'];
global.ALL_BOOSTS = ['OH', 'UO', 'UHO2', 'XLHO2', 'XUHO2', 'GH2O', 'KHO2'];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.MY_ROOMS = ['E41S23'];
global.REACTION_AMOUNT = 10000;
global.BOOST_AMOUNT = () => 50000;
global.STORAGE_CAPACITY = 1000000;
global.TERMINAL_CAPACITY = 300000;
global.Game = {rooms: {}, time: 1, getObjectById: () => null};
global.Memory = {};

// Per-case fixture state read by the in-memory stubs.
const S = {};
function resetState() {
    S.keep = {};
    S.protect = {};
    S.demand = {};
    S.supply = {};
    S.empire = {};
    S.combatKeep = {};
    S.blockHeal = {};
    S.blockSell = {};
    S.meltBlocked = false;
    S.nukerState = {onHand: 0, unfilled: 0};
}
resetState();

// termClass: the prototype that termInventory.js extends.
class TerminalControl {
    constructor(room) {
        this.room = room;
    }
}

const stubs = {
    termKeep: {
        getRoomKeepAmount: (room, res) => S.keep[res] || 0,
        getPressureProtectAmount: (room, res) => (S.protect[res] != null ? S.protect[res] : 0),
        warehouseAmount: (room, res) => (room && room._warehouse && room._warehouse[res]) || 0,
        warehouseEmpireAmount: (res) => S.empire[res] || 0,
        isCombatT3Boost: (res) => res === 'XLHO2' || res === 'XUH2O' || res === 'XGHO2',
        combatExportFloor: () => 0,
    },
    termNetwork: {
        canEmpireSell: (res) => !S.blockSell[res],
        getEffectiveSupply: (res) => S.supply[res] || 0,
        getEmpireDemand: (res) => S.demand[res] || 0,
        compressedSellableUnits: (res, inTerm) =>
            Math.max(0, Math.min(inTerm, (S.supply[res] || 0) - (S.demand[res] || 0))),
    },
    termClass: TerminalControl,
    siegeReserve: {
        blockHealFeedSale: (res) => !!S.blockHeal[res],
        nukerGhodiumMeltBlocked: () => S.meltBlocked,
        nukerGhodiumState: () => S.nukerState,
    },
    'module.reactionGovernor': {
        isCombatResource: (res) => res === 'XLHO2' || res === 'XUH2O' || res === 'XGHO2',
        combatSellKeep: (res) => S.combatKeep[res] || 0,
        intermediateInDemand: () => false,
        intermediateReserve: () => 0,
    },
};

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

// termInventory mutates TerminalControl.prototype and exports nothing useful,
// so load it first, then take the stub class it extended.
try {
    require(path.join(__dirname, '..', 'default', 'modules', 'terminal', 'termInventory.js'));
} catch (e) {
    console.log('FAIL load termInventory.js: ' + e.message);
    process.exit(1);
}

let failed = 0;
function check(name, fn) {
    resetState();
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

function makeTerminal(store, warehouse) {
    const room = {
        name: 'E41S23',
        level: 8,
        terminal: {store},
        _warehouse: warehouse || Object.assign({}, store),
        memory: {},
        labs: [],
    };
    Game.rooms = {[room.name]: room};
    const tc = new TerminalControl(room);
    tc.determineKeepAmount = () => 0;
    const terminal = {store, room, pos: {roomName: room.name}};
    return {room, tc, terminal};
}

check('pressure dump cannot sell OH below empire keep', () => {
    S.demand.OH = 20000;
    S.supply.OH = 15000;
    S.keep.OH = 20000;
    const {tc, terminal} = makeTerminal({OH: 8000}, {OH: 15000});
    const sellable = tc.computeSellableAmount(terminal, 'OH');
    const dump = tc.computePressureDumpAmount(terminal, 'OH');
    assert.strictEqual(sellable, 0, 'sellable OH should be 0 when supply 15k < keep 20k, got ' + sellable);
    assert.strictEqual(dump, 0, 'pressure dump OH should be 0, got ' + dump);
});

check('pressure dump cannot sell XLHO2 below empire keep', () => {
    S.demand.XLHO2 = 24000;
    S.supply.XLHO2 = 24126;
    S.keep.XLHO2 = 24000;
    S.combatKeep.XLHO2 = 24000;
    const {tc, terminal} = makeTerminal({XLHO2: 500}, {XLHO2: 24126});
    const sellable = tc.computeSellableAmount(terminal, 'XLHO2');
    const dump = tc.computePressureDumpAmount(terminal, 'XLHO2');
    assert.ok(dump <= sellable, 'dump ' + dump + ' exceeds sellable ' + sellable);
    assert.ok(dump <= 126, 'dump should not exceed empire surplus 126, got ' + dump);
});

check('pressure dump cannot sell G or ghodium_melt while nukers are short', () => {
    S.meltBlocked = true;
    S.nukerState = {onHand: 3408, unfilled: 12500};
    S.supply = {G: 3408, ghodium_melt: 19433};
    const {tc, terminal} = makeTerminal(
        {G: 2000, ghodium_melt: 7000},
        {G: 3408, ghodium_melt: 19433}
    );
    assert.strictEqual(tc.computeSellableAmount(terminal, 'G'), 0, 'G sellable');
    assert.strictEqual(tc.computePressureDumpAmount(terminal, 'G'), 0, 'G dump');
    assert.strictEqual(tc.computeSellableAmount(terminal, 'ghodium_melt'), 0, 'melt sellable');
    assert.strictEqual(tc.computePressureDumpAmount(terminal, 'ghodium_melt'), 0, 'melt dump');
});

check('K surplus still sells under pressure', () => {
    S.protect.K = 10000;
    S.demand.K = 10000;
    S.supply.K = 540000;
    S.keep.K = 10000;
    const {tc, terminal} = makeTerminal({K: 80000}, {K: 372000});
    const sellable = tc.computeSellableAmount(terminal, 'K');
    const dump = tc.computePressureDumpAmount(terminal, 'K');
    assert.ok(sellable >= 100, 'K should be sellable, got ' + sellable);
    assert.ok(dump >= 100, 'K pressure dump should still sell surplus, got ' + dump);
    assert.ok(dump <= sellable, 'dump ' + dump + ' exceeds sellable ' + sellable);
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
