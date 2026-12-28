'use strict';

const assert = require('assert');
const Module = require('module');
const path = require('path');

const SIEGE_PATH = path.resolve(__dirname, '../default/modules/siegeReserve.js');
const TERM_INV_PATH = path.resolve(__dirname, '../default/modules/terminal/termInventory.js');

const FEEDSTOCKS = ['O', 'H', 'K', 'KHO2'];
const RESERVE = 10000;

function markChainReagents(set, components, product) {
    const pair = components && components[product];
    if (!pair) return;
    for (let i = 0; i < pair.length; i++) {
        const part = pair[i];
        if (!part || set[part]) continue;
        set[part] = 1;
        markChainReagents(set, components, part);
    }
}

function makeRoom(name, store) {
    return {
        name,
        level: 8,
        controller: {my: true, level: 8},
        memory: {},
        labs: [],
        nuker: null,
        terminal: {
            room: null,
            pos: {roomName: name},
            store: Object.assign({}, store),
        },
    };
}

function withHarness(fn) {
    const origLoad = Module._load;
    const savedGlobals = new Map();
    const setGlobal = (key, value) => {
        if (!savedGlobals.has(key)) {
            savedGlobals.set(key, {
                had: Object.prototype.hasOwnProperty.call(global, key),
                value: global[key],
            });
        }
        global[key] = value;
    };

    const roomA = makeRoom('W1N1', {O: 15000, H: 15000, K: 15000, KHO2: 15000, energy: 20000});
    const roomB = makeRoom('W2N2', {O: 15000, H: 15000, K: 15000, KHO2: 15000, energy: 20000});
    roomA.terminal.room = roomA;
    roomB.terminal.room = roomB;

    const counts = {
        getResourceTotal: Object.create(null),
        effectiveSupply: Object.create(null),
        roomKeep: Object.create(null),
        empireDemand: Object.create(null),
        computeLabPipeline: Object.create(null),
        computeEmpireKeep: Object.create(null),
    };
    const inc = (bag, key) => {
        bag[key] = (bag[key] || 0) + 1;
    };
    const resetCounts = () => {
        for (const k in counts) counts[k] = Object.create(null);
    };

    const state = {
        empireTotal: {O: 30000, H: 30000, K: 30000, KHO2: 30000, XLHO2: 5000, energy: 40000},
        roomKeepByRoom: {W1N1: {energy: 1111}, W2N2: {energy: 2222}},
        warehouse: {W1N1: {}, W2N2: {}},
        counts,
        resetCounts,
        roomA,
        roomB,
    };

    function TerminalControl(room) {
        this.room = room;
    }

    const stubs = {
        termClass: TerminalControl,
        termKeep: {
            getRoomKeepAmount(room, resource) {
                inc(counts.roomKeep, resource);
                const bag = state.roomKeepByRoom[room && room.name];
                return (bag && bag[resource]) || 0;
            },
            getPressureProtectAmount: () => 0,
            warehouseAmount(room, resource) {
                const bag = state.warehouse[room && room.name];
                return (bag && bag[resource]) || 0;
            },
            warehouseBag(room) {
                return state.warehouse[room && room.name] || {};
            },
            warehouseEmpireAmount(resource) {
                return state.empireTotal[resource] || 0;
            },
            isCombatT3Boost: () => false,
            combatExportFloor: () => 0,
            combatWorkingStock: () => 0,
            combatDefenseReserve: () => 0,
        },
        termNetwork: {
            canEmpireSell: () => true,
            getEffectiveSupply(resource) {
                inc(counts.effectiveSupply, resource);
                return state.empireTotal[resource] || 0;
            },
            getEmpireDemand(resource) {
                inc(counts.empireDemand, resource);
                return 0;
            },
            compressedSellableUnits: (_res, amt) => amt,
        },
        'module.colonyProfile': {
            isLaunchRoom: (room) => room && room.name === 'W1N1',
        },
        'module.reactionPlan': {
            NUKER_G_BATCH: 5000,
            markChainReagents,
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

    setGlobal('Game', {
        time: 100,
        rooms: {W1N1: roomA, W2N2: roomB},
        map: {getRoomLinearDistance: () => 1},
        creeps: {},
    });
    setGlobal('Memory', {targetRooms: {}, auxiliaryTargets: {}});
    setGlobal('MY_ROOMS', ['W1N1', 'W2N2']);
    setGlobal('HOSTILES', []);
    setGlobal('REACTION_AMOUNT', RESERVE);
    setGlobal('BOOST_AMOUNT', () => 0);
    setGlobal('BOOST_COMPONENTS', {
        OH: ['O', 'H'],
        KO: ['K', 'O'],
        KHO2: ['KO', 'OH'],
        XKHO2: ['X', 'KHO2'],
        LO: ['L', 'O'],
        LHO2: ['LO', 'OH'],
        XLHO2: ['X', 'LHO2'],
    });
    setGlobal('ALL_COMMODITIES', []);
    setGlobal('COMPRESSED_COMMODITIES', []);
    setGlobal('ALL_BOOSTS', ['OH', 'KO', 'KHO2', 'XKHO2', 'LO', 'LHO2', 'XLHO2', 'XGHO2', 'XUH2O', 'XZHO2', 'XZH2O']);
    setGlobal('BASE_MINERALS', ['O', 'H', 'K', 'L', 'U', 'Z', 'X']);
    setGlobal('RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE', 'XLHO2');
    setGlobal('RESOURCE_CATALYZED_GHODIUM_ALKALIDE', 'XGHO2');
    setGlobal('RESOURCE_CATALYZED_KEANIUM_ALKALIDE', 'XKHO2');
    setGlobal('RESOURCE_CATALYZED_UTRIUM_ACID', 'XUH2O');
    setGlobal('RESOURCE_CATALYZED_ZYNTHIUM_ALKALIDE', 'XZHO2');
    setGlobal('RESOURCE_CATALYZED_ZYNTHIUM_ACID', 'XZH2O');
    setGlobal('RESOURCE_GHODIUM', 'G');
    setGlobal('RESOURCE_GHODIUM_MELT', 'ghodium_melt');
    setGlobal('RESOURCE_OPS', 'ops');
    setGlobal('RESOURCE_ENERGY', 'energy');
    setGlobal('RESOURCE_BATTERY', 'battery');
    setGlobal('STORAGE_CAPACITY', 1000000);
    setGlobal('TERMINAL_CAPACITY', 300000);
    setGlobal('TERMINAL_ENERGY_BUFFER', 10000);
    setGlobal('SELL_BOOSTS', true);
    setGlobal('SELL_ENERGY', false);
    setGlobal('getResourceTotal', (resource) => {
        inc(counts.getResourceTotal, resource);
        return state.empireTotal[resource] || 0;
    });

    delete require.cache[SIEGE_PATH];
    delete require.cache[TERM_INV_PATH];

    let siege;
    Module._load = function (request, parent, isMain) {
        if (request === 'siegeReserve') return siege;
        if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
        return origLoad.apply(this, arguments);
    };

    try {
        siege = require(SIEGE_PATH);
        require(TERM_INV_PATH);

        const origPipeline = TerminalControl.prototype.computeLabPipeline;
        TerminalControl.prototype.computeLabPipeline = function (resource) {
            inc(counts.computeLabPipeline, resource);
            return origPipeline.call(this, resource);
        };
        const origEmpireKeep = TerminalControl.prototype.computeEmpireKeep;
        TerminalControl.prototype.computeEmpireKeep = function (resource) {
            inc(counts.computeEmpireKeep, resource);
            return origEmpireKeep.call(this, resource);
        };

        fn({siege, TerminalControl, state});
    } finally {
        Module._load = origLoad;
        delete require.cache[SIEGE_PATH];
        delete require.cache[TERM_INV_PATH];
        for (const [key, entry] of savedGlobals.entries()) {
            if (entry.had) global[key] = entry.value;
            else delete global[key];
        }
    }
}

const tests = [
    ['allows O, H, K, KHO2 sales at or above feedstock reserve and blocks below it', () => {
        withHarness(({siege, state}) => {
            // Launch room W1N1 is short on XKHO2 and not under a wave.
            global.Game.time = 100;
            state.empireTotal = {O: 15000, H: 15000, K: 15000, KHO2: 15000, XLHO2: 5000};
            for (const res of FEEDSTOCKS) {
                assert.strictEqual(siege.feedstockReserve(res), RESERVE, `${res} reserve`);
                assert.strictEqual(siege.blockHealFeedSale(res), false, `${res} should be sellable above reserve`);
            }
            assert.strictEqual(state.counts.getResourceTotal.XLHO2 || 0, 0, 'non-heal feedstocks should not query XLHO2');

            // Exact reserve boundary still allows sale.
            global.Game.time = 101;
            state.empireTotal = {O: RESERVE, H: RESERVE, K: RESERVE, KHO2: RESERVE, XLHO2: 5000};
            for (const res of FEEDSTOCKS) {
                assert.strictEqual(siege.blockHealFeedSale(res), false, `${res} should be sellable at reserve`);
            }

            // Below reserve blocks sale.
            global.Game.time = 102;
            state.empireTotal = {O: RESERVE - 1, H: RESERVE - 1, K: RESERVE - 1, KHO2: RESERVE - 1, XLHO2: 5000};
            for (const res of FEEDSTOCKS) {
                assert.strictEqual(siege.blockHealFeedSale(res), true, `${res} should be blocked below reserve`);
            }
        });
    }],

    ['computeSellableAmount returns surplus above reserve and caches empire sums once per resource per tick', () => {
        withHarness(({TerminalControl, state}) => {
            const tcA = new TerminalControl(state.roomA);
            const tcB = new TerminalControl(state.roomB);

            global.Game.time = 200;
            state.resetCounts();
            state.empireTotal = {O: 30000, H: 30000, K: 30000, KHO2: 30000, XLHO2: 5000, energy: 40000};

            for (const res of FEEDSTOCKS) {
                const sellA = tcA.computeSellableAmount(state.roomA.terminal, res);
                const sellB = tcB.computeSellableAmount(state.roomB.terminal, res);
                assert.ok(sellA > 0, `${res} terminal A sellable amount should be > 0`);
                assert.ok(sellB > 0, `${res} terminal B sellable amount should be > 0`);
                assert.strictEqual(sellA, 15000, `${res} terminal A sellable amount`);
                assert.strictEqual(sellB, 15000, `${res} terminal B sellable amount`);

                assert.strictEqual(state.counts.getResourceTotal[res], 1, `${res} getResourceTotal should run once per tick`);
                assert.strictEqual(state.counts.effectiveSupply[res], 1, `${res} getEffectiveSupply should run once per tick`);
                assert.strictEqual(state.counts.computeLabPipeline[res], 2, `${res} computeLabPipeline is read live, once per terminal call`);
                assert.strictEqual(state.counts.computeEmpireKeep[res], 1, `${res} computeEmpireKeep should run once per tick`);
                assert.strictEqual(state.counts.roomKeep[res], 2, `${res} sumRoomKeepAmount should visit each room once per tick`);
            }

            // Advancing Game.time refreshes the tick caches.
            global.Game.time = 201;
            state.empireTotal = {O: 5000, H: 5000, K: 5000, KHO2: 5000, XLHO2: 5000, energy: 40000};
            for (const res of FEEDSTOCKS) {
                assert.strictEqual(tcA.computeSellableAmount(state.roomA.terminal, res), 0, `${res} below reserve returns 0`);
                assert.strictEqual(state.counts.getResourceTotal[res], 2, `${res} cache should refresh on new tick`);
            }
        });
    }],

    ['does not share per-room fall-through keep across terminals', () => {
        withHarness(({TerminalControl, state}) => {
            global.Game.time = 300;
            const tcA = new TerminalControl(state.roomA);
            const tcB = new TerminalControl(state.roomB);
            assert.strictEqual(tcA.getEmpireKeepAmount('energy'), 1111);
            assert.strictEqual(tcB.getEmpireKeepAmount('energy'), 2222);
        });
    }],
];

const nodeTest = (() => {
    try { return require('node:test'); } catch (e) { return null; }
})();
const describeFn = typeof describe === 'function' ? describe : (nodeTest && nodeTest.describe);
const itFn = typeof it === 'function' ? it : (nodeTest && nodeTest.it);
if (typeof describeFn === 'function' && typeof itFn === 'function') {
    describeFn('siegeReserve feedstock sale gate and per-tick caching', () => {
        for (const [name, fn] of tests) {
            itFn(name, fn);
        }
    });
} else {
    for (const [name, fn] of tests) {
        fn();
    }
    console.log(`PASS (${tests.length} tests)`);
}
