/*
 * Feedstock sale gate: blockHealFeedSale only bans a feedstock sale while the
 * empire stock is below the finite reserve. Above it, O, H, K and KHO2 are
 * ordinary surplus. Empire sums run once per resource per tick, and a lab
 * pipeline need set mid-tick still reduces the sellable amount.
 * No Screeps VM. Run: node test/feedstock-sale-gate-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const SIEGE_PATH = path.join(ROOT, 'default/modules/siegeReserve.js');
const TERM_INV_PATH = path.join(ROOT, 'default/modules/terminal/termInventory.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function markChainReagents(set, components, root) {
    const pair = components[root];
    if (!pair) return;
    for (let i = 0; i < pair.length; i++) {
        const part = pair[i];
        if (!part || set[part]) continue;
        set[part] = 1;
        markChainReagents(set, components, part);
    }
}

const RESERVE = 10000;
const FEEDSTOCKS = ['O', 'H', 'K', 'KHO2'];

function makeRoom(name, role, store) {
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        memory: {forceRole: role},
        labs: [],
        terminal: {pos: {roomName: name}, store: Object.assign({}, store)},
    };
    room.terminal.room = room;
    return room;
}

const roomA = makeRoom('W1N1', 'launch', {O: 15000, H: 15000, K: 15000, KHO2: 15000});
const roomB = makeRoom('W2N2', 'core', {O: 15000, H: 15000, K: 15000, KHO2: 15000});

const counts = {total: Object.create(null), supply: Object.create(null), demand: Object.create(null)};
const empire = {};
function inc(bag, key) {
    bag[key] = (bag[key] || 0) + 1;
}
function setEmpire(amount) {
    for (let i = 0; i < FEEDSTOCKS.length; i++) empire[FEEDSTOCKS[i]] = amount;
}
function resetCounts() {
    counts.total = Object.create(null);
    counts.supply = Object.create(null);
    counts.demand = Object.create(null);
}

function TerminalControl(room) {
    this.room = room;
}

const stubs = {
    termClass: TerminalControl,
    termKeep: {
        getRoomKeepAmount: () => 0,
        getPressureProtectAmount: () => 0,
        warehouseAmount: () => 0,
        warehouseBag: () => ({}),
        warehouseEmpireAmount: () => 0,
        isCombatT3Boost: () => false,
        combatExportFloor: () => 0,
        combatWorkingStock: () => 0,
        combatDefenseReserve: () => 0,
    },
    termNetwork: {
        canEmpireSell: () => true,
        getEffectiveSupply(resource) {
            inc(counts.supply, resource);
            return empire[resource] || 0;
        },
        getEmpireDemand(resource) {
            inc(counts.demand, resource);
            return 0;
        },
        compressedSellableUnits: (resource, amount) => amount,
    },
    'module.colonyProfile': {isLaunchRoom: () => false},
    'module.reactionPlan': {
        NUKER_G_BATCH: 1000,
        markChainReagents: markChainReagents,
        nukerGhodiumShort: () => false,
        nukerGhodiumMeltBlocked: () => false,
    },
    'module.reactionGovernor': {
        isCombatResource: () => false,
        combatSellKeep: () => 0,
        intermediateInDemand: () => false,
        intermediateReserve: () => 0,
    },
};

global.Game = {
    time: 1000,
    rooms: {W1N1: roomA, W2N2: roomB},
    map: {getRoomLinearDistance: () => 1},
    creeps: {},
};
global.Memory = {targetRooms: {}, auxiliaryTargets: {}};
global.MY_ROOMS = ['W1N1', 'W2N2'];
global.HOSTILES = [];
global.REACTION_AMOUNT = RESERVE;
global.BOOST_AMOUNT = () => 0;
global.BOOST_COMPONENTS = {
    OH: ['O', 'H'],
    KO: ['K', 'O'],
    KHO2: ['KO', 'OH'],
    XKHO2: ['X', 'KHO2'],
};
global.ALL_COMMODITIES = [];
global.COMPRESSED_COMMODITIES = [];
global.ALL_BOOSTS = ['OH', 'KO', 'KHO2', 'XKHO2'];
global.BASE_MINERALS = ['O', 'H', 'K', 'L', 'U', 'Z', 'X'];
global.RESOURCE_OPS = 'ops';
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_GHODIUM = 'G';
global.RESOURCE_GHODIUM_MELT = 'ghodium_melt';
global.SELL_BOOSTS = true;
global.getResourceTotal = function (resource) {
    inc(counts.total, resource);
    return empire[resource] || 0;
};

const origLoad = Module._load;
let siege = null;
Module._load = function (request) {
    if (request === 'siegeReserve') return siege;
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

delete require.cache[SIEGE_PATH];
delete require.cache[TERM_INV_PATH];
siege = require(SIEGE_PATH);
require(TERM_INV_PATH);

let tick = 1000;
function nextTick() {
    tick++;
    global.Game.time = tick;
    resetCounts();
}

// A launch room (W1N1) with no ranged T3 and no wave: the feedstock set holds
// the ranged chain, and the reserve is one lab batch.
function testGate() {
    nextTick();
    setEmpire(30000);
    for (let i = 0; i < FEEDSTOCKS.length; i++) {
        const res = FEEDSTOCKS[i];
        assert(siege.feedstockReserve(res) === RESERVE, res + ' has a finite reserve, got ' + siege.feedstockReserve(res));
        assert(siege.blockHealFeedSale(res) === false, res + ' sells while stock is above the reserve');
    }
    nextTick();
    setEmpire(RESERVE);
    for (let i = 0; i < FEEDSTOCKS.length; i++) {
        assert(siege.blockHealFeedSale(FEEDSTOCKS[i]) === false,
            FEEDSTOCKS[i] + ' sells at exactly the reserve');
    }
    nextTick();
    setEmpire(RESERVE - 1);
    for (let i = 0; i < FEEDSTOCKS.length; i++) {
        assert(siege.blockHealFeedSale(FEEDSTOCKS[i]) === true,
            FEEDSTOCKS[i] + ' is held below the reserve');
    }
    nextTick();
    setEmpire(30000);
    siege.blockHealFeedSale('O');
    siege.blockHealFeedSale('O');
    assert(counts.total.O === 1, 'empire stock is read once per tick, got ' + counts.total.O);
}

function testSellable() {
    nextTick();
    setEmpire(30000);
    const tcA = new TerminalControl(roomA);
    const tcB = new TerminalControl(roomB);
    for (let i = 0; i < FEEDSTOCKS.length; i++) {
        const res = FEEDSTOCKS[i];
        const a = tcA.computeSellableAmount(roomA.terminal, res);
        const b = tcB.computeSellableAmount(roomB.terminal, res);
        assert(a === 15000, res + ' surplus above the reserve is sellable from A, got ' + a);
        assert(b === 15000, res + ' surplus above the reserve is sellable from B, got ' + b);
        assert(counts.supply[res] === 1, res + ' effective supply runs once per tick, got ' + counts.supply[res]);
        assert(counts.demand[res] === 1, res + ' empire keep runs once per tick, got ' + counts.demand[res]);
    }

    nextTick();
    setEmpire(5000);
    for (let i = 0; i < FEEDSTOCKS.length; i++) {
        assert(tcA.computeSellableAmount(roomA.terminal, FEEDSTOCKS[i]) === 0,
            FEEDSTOCKS[i] + ' does not sell below the reserve');
    }

    // A lab asking for O mid-tick lowers the sale in the same tick.
    nextTick();
    setEmpire(30000);
    const open = tcA.computeSellableAmount(roomA.terminal, 'O');
    roomA.labs = [{id: 'lab', memory: {itemNeeded: 'O'}, store: {}}];
    const held = tcA.computeSellableAmount(roomA.terminal, 'O');
    roomA.labs = [];
    assert(open === 15000, 'open sale before the lab asks, got ' + open);
    assert(held === 10000, 'the lab pipeline reserve is kept back the same tick, got ' + held);
}

testGate();
testSellable();

Module._load = origLoad;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('feedstock sale gate ok');
