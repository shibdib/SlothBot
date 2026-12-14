'use strict';

const Module = require('module');
const path = require('path');

const runPath = path.resolve(__dirname, '../default/modules/terminal/termRun.js');
const originalLoad = Module._load;
let stubs = null;

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function loadRun() {
    delete require.cache[runPath];
    return originalLoad(runPath, module, false);
}

Module._load = function (request, parent, isMain) {
    if (stubs && Object.prototype.hasOwnProperty.call(stubs.modules, request)) {
        return stubs.modules[request];
    }
    return originalLoad.apply(this, arguments);
};

function makeStubs(options) {
    const config = Object.assign({
        hub: true,
        pressured: false,
        season: false,
        ledgerCost: 20,
        globalOrdersCost: 5,
        myOrdersCost: 3,
        hubCost: 0,
        housekeepingCost: 4,
        pruneCost: 2,
        pressureSellCost: 3,
        relieveCost: 5,
        relieve: false,
        activeMarketCost: 7,
        activeMarket: false,
        passiveMarketCost: 8,
        passiveMarket: true,
        surplus: true,
        surplusCost: 1,
        emergencyCost: 1,
        emergency: false,
        transferCost: 2,
        transfer: false,
        transferFor: null,
    }, options || {});

    const calls = [];
    const notes = [];
    const ledgerCalls = [];
    const state = {lastRun: {}, ledger: {plannedTransfers: []}, globalOrdersCache: {tick: -1}};
    let now = 0;

    function advance(cost) {
        if (cost) now += cost;
    }

    function record(name, cost, result) {
        calls.push(name);
        advance(cost);
        if (typeof result === 'function') return result();
        return result;
    }

    class TerminalControl {
        constructor(room) {
            this.room = room;
        }
    }

    Object.assign(TerminalControl.prototype, {
        isCapacityPressured() {
            return config.pressured;
        },
        pruneNonHubOrders() {
            return record('pruneNonHubOrders', config.pruneCost);
        },
        placePressureSellOrders() {
            return record('placePressureSellOrders', config.pressureSellCost);
        },
        relieveStoragePressure() {
            return record('relieveStoragePressure', config.relieveCost, config.relieve);
        },
        emergencyEnergy() {
            return record('emergencyEnergy', config.emergencyCost, config.emergency);
        },
        executePlannedTransfers(terminal, opts) {
            const kinds = opts && opts.kinds;
            const label = kinds && kinds.length ? kinds[0] : 'all';
            const result = config.transferFor ? () => config.transferFor(opts) : config.transfer;
            return record('executePlannedTransfers:' + label, config.transferCost, result);
        },
        hasSellableSurplus() {
            return record('hasSellableSurplus', config.surplusCost, config.surplus);
        },
    });

    const modules = {
        termState: state,
        termNetwork: {
            getLedger(force, ledgerOptions) {
                calls.push('getLedger');
                ledgerCalls.push({force, options: ledgerOptions});
                if (ledgerOptions && ledgerOptions.attributed) {
                    // run() owns the tm.ldgr mark; a bare ldgr note would double-bill.
                } else if (typeof global.noteHot === 'function') {
                    global.noteHot('ldgr', 'W1N1', config.ledgerCost);
                }
                advance(config.ledgerCost);
            },
        },
        termCache: {
            getCachedGlobalOrders() {
                return record('getCachedGlobalOrders', config.globalOrdersCost, []);
            },
            getCachedMyOrders() {
                return record('getCachedMyOrders', config.myOrdersCost, {});
            },
        },
        termMarket: {
            isMarketHub() {
                return record('isMarketHub', config.hubCost, config.hub);
            },
            runHousekeeping() {
                return record('runHousekeeping', config.housekeepingCost);
            },
            runActiveMarket() {
                return record('runActiveMarket', config.activeMarketCost, config.activeMarket);
            },
            runPassiveMarket() {
                return record('runPassiveMarket', config.passiveMarketCost, config.passiveMarket);
            },
        },
        termBudget: {
            getSpendingAccount() {
                return 'acct';
            },
        },
        termNodes: {
            guardKeyNodes() {},
        },
        termClass: TerminalControl,
        // Present when termRun is combined with tm-spread. Stub keeps the
        // pre-spread desk rule: market work runs unless this is a season tick.
        termMarketGuard: {
            currentBootAge() { return 1000; },
            deskRunsThisTick(bookPaid, seasonNoMarket) {
                if (bookPaid || seasonNoMarket) return false;
                return true;
            },
        },
    };

    return {
        config,
        calls,
        notes,
        ledgerCalls,
        state,
        modules,
        TerminalControl,
        getUsed() {
            return now;
        },
    };
}

function runOnce(options) {
    const s = makeStubs(options);
    global.Game = {
        time: s.config.pressured ? 3 : 23,
        cpu: {
            getUsed: () => s.getUsed(),
            limit: 20,
            tickLimit: 500,
            bucket: 10000,
        },
    };
    global.Memory = {};
    global.noteHot = function (tag, room, spent) {
        s.notes.push({tag, room, spent: Number(spent) || 0});
    };
    if (s.config.season) global.IS_SEASON = true;
    else delete global.IS_SEASON;

    stubs = s;
    loadRun();
    const control = new s.TerminalControl({name: 'E1N1', terminal: {}});
    control.run();
    return s;
}

function noteTotals(s) {
    const totals = Object.create(null);
    for (const note of s.notes) {
        totals[note.tag] = (totals[note.tag] || 0) + note.spent;
    }
    return totals;
}

function hasNote(s, tag) {
    return s.notes.some(note => note.tag === tag);
}

function submarkTotal(totals) {
    return (totals['tm.ldgr'] || 0) + (totals['tm.orders'] || 0) +
        (totals['tm.hk'] || 0) + (totals['tm.xfer'] || 0) + (totals['tm.mkt'] || 0);
}

function assertSum(s, label) {
    const totals = noteTotals(s);
    const sub = submarkTotal(totals);
    const parent = totals['tm'] || 0;
    check(hasNote(s, 'tm'), label + ': parent tm mark exists');
    check(Math.abs(sub - parent) < 1e-9, label + ': submarks sum to tm (' + sub + ' vs ' + parent + ')');
    return totals;
}

function testFullHubTick() {
    const s = runOnce({
        hub: true,
        pressured: false,
        season: false,
        ledgerCost: 20,
        globalOrdersCost: 5,
        myOrdersCost: 3,
        pruneCost: 2,
        housekeepingCost: 4,
        surplus: true,
        surplusCost: 1,
        activeMarket: false,
        activeMarketCost: 7,
        passiveMarket: true,
        passiveMarketCost: 8,
        emergencyCost: 1,
        transferCost: 2,
    });
    const totals = assertSum(s, 'full hub');
    for (const tag of ['tm.ldgr', 'tm.orders', 'tm.hk', 'tm.xfer', 'tm.mkt']) {
        check(hasNote(s, tag), 'full hub records ' + tag);
    }
    check(!hasNote(s, 'ldgr'), 'full hub does not double-bill the rebuild as bare ldgr');
    check(s.ledgerCalls.length === 1 && s.ledgerCalls[0].options && s.ledgerCalls[0].options.attributed === true,
        'getLedger is called with attribution suppression');
    check(totals['tm.ldgr'] === 20, 'tm.ldgr owns the ledger rebuild spend');
    check(totals['tm.orders'] >= 8, 'tm.orders owns the global and my-order reads');
    check(totals['tm.hk'] === 6, 'tm.hk owns prune and housekeeping');
    check(totals['tm.mkt'] === 16, 'tm.mkt owns surplus check, active market, and passive market');

    const expected = [
        'getLedger',
        'isMarketHub',
        'getCachedGlobalOrders',
        'getCachedMyOrders',
        'pruneNonHubOrders',
        'runHousekeeping',
        'emergencyEnergy',
        'executePlannedTransfers:siege',
        'hasSellableSurplus',
        'runActiveMarket',
        'runPassiveMarket',
    ];
    check(JSON.stringify(s.calls) === JSON.stringify(expected),
        'full hub keeps functional call order: ' + s.calls.join(','));
}

function testPressureEarlyReturn() {
    const s = runOnce({
        hub: false,
        pressured: true,
        season: false,
        ledgerCost: 10,
        globalOrdersCost: 4,
        myOrdersCost: 2,
        pressureSellCost: 3,
        relieveCost: 5,
        relieve: true,
        activeMarket: true,
        activeMarketCost: 9,
    });
    const totals = assertSum(s, 'pressure return');
    check(hasNote(s, 'tm.mkt') && totals['tm.mkt'] >= 3, 'pressure sell orders are marked tm.mkt');
    check(hasNote(s, 'tm.xfer') && totals['tm.xfer'] >= 5, 'pressure evacuation is marked tm.xfer');
    check(!s.calls.includes('runActiveMarket'), 'pressure evacuation returns before fire-sale');
    check(!s.calls.includes('emergencyEnergy'), 'pressure evacuation returns before network transfers');
    const expected = [
        'getLedger',
        'isMarketHub',
        'getCachedGlobalOrders',
        'getCachedMyOrders',
        'placePressureSellOrders',
        'relieveStoragePressure',
    ];
    check(JSON.stringify(s.calls) === JSON.stringify(expected),
        'pressure return keeps functional call order: ' + s.calls.join(','));
}

function testTransferEarlyReturn() {
    const s = runOnce({
        hub: false,
        pressured: false,
        season: false,
        ledgerCost: 9,
        globalOrdersCost: 2,
        myOrdersCost: 1,
        emergencyCost: 7,
        emergency: true,
        transferCost: 4,
    });
    const totals = assertSum(s, 'emergency return');
    check(hasNote(s, 'tm.xfer') && totals['tm.xfer'] >= 7, 'emergency transfer is marked tm.xfer');
    check(!hasNote(s, 'tm.mkt'), 'emergency return does not emit market work');
    check(!s.calls.includes('executePlannedTransfers:hub'), 'emergency return skips later transfers');
    const expected = ['getLedger', 'isMarketHub', 'getCachedGlobalOrders', 'getCachedMyOrders', 'emergencyEnergy'];
    check(JSON.stringify(s.calls) === JSON.stringify(expected),
        'emergency return keeps functional call order: ' + s.calls.join(','));
}

function testBookRefreshAttribution() {
    const s = runOnce({
        hub: false,
        pressured: false,
        season: false,
        ledgerCost: 5,
        globalOrdersCost: 30,
        myOrdersCost: 1,
        surplus: false,
        activeMarket: false,
        passiveMarket: false,
        activeMarketCost: 0,
        passiveMarketCost: 0,
        emergencyCost: 0,
        transferCost: 0,
    });
    const totals = assertSum(s, 'book refresh');
    check(totals['tm.orders'] >= 31, 'a getAllOrders refresh is visible in tm.orders');
    check((totals['tm.mkt'] || 0) === 0, 'the book refresh is not billed to tm.mkt');
    check(totals['tm'] >= totals['tm.orders'], 'parent tm still contains the book refresh');
}

function testSeasonNoMarket() {
    const s = runOnce({
        hub: true,
        pressured: false,
        season: true,
        ledgerCost: 11,
        emergencyCost: 2,
        transferCost: 3,
        surplus: true,
        activeMarket: true,
        passiveMarket: true,
    });
    const totals = assertSum(s, 'season no market');
    check(hasNote(s, 'tm.orders') && totals['tm.orders'] === 0, 'season tick still emits a zero tm.orders mark');
    check(hasNote(s, 'tm.xfer'), 'season tick still emits tm.xfer');
    check(!hasNote(s, 'tm.mkt'), 'season tick skips market tags it did not run');
    check(!s.calls.includes('getCachedGlobalOrders'), 'season tick does not call market order getters');
    check(!s.calls.includes('getCachedMyOrders'), 'season tick does not call my-order getter');
    check(!s.calls.includes('runHousekeeping'), 'season tick skips housekeeping');
    check(!s.calls.includes('runActiveMarket') && !s.calls.includes('runPassiveMarket'),
        'season tick skips active and passive market calls');
    check(!s.calls.includes('hasSellableSurplus'), 'season tick skips surplus market check');
}

const savedGlobals = {
    Game: global.Game,
    Memory: global.Memory,
    noteHot: global.noteHot,
    hadSeason: Object.prototype.hasOwnProperty.call(global, 'IS_SEASON'),
    season: global.IS_SEASON,
};

try {
    testFullHubTick();
    testPressureEarlyReturn();
    testTransferEarlyReturn();
    testBookRefreshAttribution();
    testSeasonNoMarket();
} finally {
    Module._load = originalLoad;
    global.Game = savedGlobals.Game;
    global.Memory = savedGlobals.Memory;
    global.noteHot = savedGlobals.noteHot;
    if (savedGlobals.hadSeason) global.IS_SEASON = savedGlobals.season;
    else delete global.IS_SEASON;
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('tm submarks harness ok');
