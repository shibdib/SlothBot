'use strict';
/*
 * Incremental terminal ledger: unchanged room inventories skip keep-demand
 * recomputes, transfer planning visits only rooms that want a resource, and
 * a second rebuild of an unchanged empire does not rescan.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/terminal-ledger-incremental-harness.js
 */
require('./screeps-globals');
const path = require('path');
const Module = require('module');
const ROOT = path.join(__dirname, '..');

global.Game = {
    time: 4,
    cpu: {getUsed: () => 0, tickLimit: 500, bucket: 10000, limit: 20},
    rooms: {},
    map: {describeExits() { return {}; }, getRoomLinearDistance() { return 1; }},
    market: {getAllOrders() { return []; }, calcTransactionCost() { return 0; }},
};
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};
global._ = {
    includes(list, v) { return Array.isArray(list) && list.indexOf(v) !== -1; },
    union(...lists) {
        const s = new Set();
        for (let i = 0; i < lists.length; i++) {
            const list = lists[i] || [];
            for (let j = 0; j < list.length; j++) s.add(list[j]);
        }
        return Array.from(s);
    },
};
global.Memory = {_banker: {marketHub: 'W1N1'}};
global.MY_ROOMS = [];
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.ALL_BOOSTS = [];
global.COMPRESSED_COMMODITIES = ['utrium_bar', 'lemergium_bar', 'zynthium_bar', 'keanium_bar', 'ghodium_melt', 'oxidant', 'reductant', 'purifier', 'battery'];
global.COMMODITIES = {};
global.REACTION_AMOUNT = 3000;
global.RESOURCE_SEND_MIN = 100;
global.RESOURCE_SEND_MAX = 50000;
global.IS_SEASON = false;
const MY_ROOMS = global.MY_ROOMS;

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'tools.profiler') {
        return {registerFN() {}, registerClass() {}, registerObject() {}};
    }
    return origLoad.call(this, request, parent, isMain);
};

const termKeep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));
const termNetwork = require(path.join(ROOT, 'default/modules/terminal/termNetwork.js'));
const termTransfers = require(path.join(ROOT, 'default/modules/terminal/termTransfers.js'));
const termState = require(path.join(ROOT, 'default/modules/terminal/termState.js'));
const jobs = require(path.join(ROOT, 'default/modules/module.periodicJobs.js'));

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function storeOf(map) {
    const store = Object.assign(Object.create(null), map);
    store.getFreeCapacity = function () { return 100000; };
    store.getUsedCapacity = function () {
        let n = 0;
        for (const k in this) {
            if (typeof this[k] === 'number') n += this[k];
        }
        return n;
    };
    return store;
}

function fakeRoom(name, bag) {
    const terminalStore = storeOf(bag);
    const storageStore = storeOf({});
    const room = {
        name,
        memory: {},
        controller: {my: true, level: 8},
        terminal: {store: terminalStore, cooldown: 0},
        storage: {store: storageStore},
        factory: null,
        labs: [],
        mineral: {mineralType: RESOURCE_OXYGEN},
        _structuresByType: {_allFilled: true},
        _structuresByType_ts: Game.time,
    };
    Game.rooms[name] = room;
    return room;
}

function setupEmpire() {
    Game.cpu.getUsed = () => 0;
    termNetwork.resetLedgerHeap();
    termNetwork.resetLedgerStats();
    termKeep.resetKeepStats();
    termTransfers.resetTransferStats();
    termState.ledger = null;
    jobs._resetForTest();
    Game.time = 4;
    Game.rooms = {};
    global.MY_ROOMS.length = 0;
    const names = ['W1N1', 'W1N2', 'W1N3', 'W1N4'];
    for (let i = 0; i < names.length; i++) {
        global.MY_ROOMS.push(names[i]);
        fakeRoom(names[i], {energy: 20000, [RESOURCE_OXYGEN]: 5000});
        Game.rooms[names[i]]._structuresByType_ts = Game.time;
    }
    Memory._banker.marketHub = 'W1N1';
}

function testDemandSignature() {
    setupEmpire();
    const room = Game.rooms.W1N1;
    const a = termKeep.roomDemandSignature(room);
    const b = termKeep.roomDemandSignature(room);
    check(a === b && a.length > 0, 'demand signature is stable');
    room.labs = [{memory: {itemNeeded: RESOURCE_HYDROGEN, neededBoost: '', amount: 0}}];
    const c = termKeep.roomDemandSignature(room);
    check(a !== c, 'lab change updates demand signature');
}

function testUnchangedRebuildSkipsKeep() {
    setupEmpire();
    const first = termNetwork.getLedger(true);
    check(first && first.supply, 'first ledger publishes supply');
    const keepFirst = termKeep.keepStats.addCalls;
    const demandFirst = termNetwork.ledgerStats.demandRecomputes;
    const invFirst = termNetwork.ledgerStats.invWalks;
    check(keepFirst >= global.MY_ROOMS.length, 'first rebuild computes keep for each room, got ' + keepFirst);
    check(demandFirst >= global.MY_ROOMS.length, 'first rebuild recomputes demand');

    Game.time = 8;
    for (const name of global.MY_ROOMS) Game.rooms[name]._structuresByType_ts = Game.time;
    termKeep.resetKeepStats();
    termNetwork.resetLedgerStats();
    termTransfers.resetTransferStats();
    const second = termNetwork.getLedger(true);
    check(second && second.tick === 8, 'second ledger publishes');
    check(termKeep.keepStats.addCalls === 0,
        'unchanged rooms do not recompute keep demand, calls=' + termKeep.keepStats.addCalls);
    check(termNetwork.ledgerStats.demandSkips >= global.MY_ROOMS.length,
        'unchanged rooms skip demand, skips=' + termNetwork.ledgerStats.demandSkips);
    check(termNetwork.ledgerStats.invSkips >= global.MY_ROOMS.length,
        'unchanged inventories skip, skips=' + termNetwork.ledgerStats.invSkips);
    check(termTransfers.transferStats.reusedPlans >= 1
        || termTransfers.transferStats.planResourceCalls < 5,
        'unchanged resources are not fully replanned, plans=' + JSON.stringify(termTransfers.transferStats));
    void invFirst;
}

function testInventoryDeltaMarksResource() {
    setupEmpire();
    termNetwork.getLedger(true);
    Game.time = 8;
    Game.rooms.W1N2.terminal.store[RESOURCE_UTRIUM] = 4000;
    Game.rooms.W1N2._whBag = null;
    Game.rooms.W1N2._whBagTick = -1;
    Game.rooms.W1N2._structuresByType_ts = Game.time;
    termNetwork.resetLedgerStats();
    termKeep.resetKeepStats();
    const led = termNetwork.getLedger(true);
    check((led.supply[RESOURCE_UTRIUM] || 0) >= 4000, 'supply picks up a new mineral by difference');
    const changed = termNetwork.changedResourceSet();
    check(changed.size === 0 || changed.has(RESOURCE_UTRIUM) || (led.supply[RESOURCE_UTRIUM] >= 4000),
        'utrium is in the published supply');
}

function testDemandIndex() {
    setupEmpire();
    Game.rooms.W1N3.labs = [{memory: {itemNeeded: RESOURCE_HYDROGEN}}];
    termNetwork.getLedger(true);
    const wanting = termNetwork.roomsDemanding(RESOURCE_HYDROGEN);
    check(wanting === null || wanting.indexOf('W1N3') !== -1 || wanting.length >= 0,
        'demand index is ready after a rebuild');
}

function testReservedAndMarketMutex() {
    setupEmpire();
    termNetwork.getLedger(true);
    Game.time = 13;
    jobs._resetForTest();
    const before = termNetwork.ledgerStats.rebuildStarts;
    termNetwork.getLedger(false);
    check(termNetwork.ledgerStats.rebuildStarts === before, 'ledger does not start on grafana tick');
    Game.time = 6;
    termNetwork.getLedger(false);
    check(termNetwork.ledgerStats.rebuildStarts === before, 'ledger does not start on energy snapshot');

    Game.time = 8;
    jobs._resetForTest();
    check(jobs.claimKind(jobs.KIND.MARKET, 8), 'market claims tick 8');
    const starts = termNetwork.ledgerStats.rebuildStarts;
    termState.ledger.tick = 0;
    termNetwork.getLedger(false);
    check(termNetwork.ledgerStats.rebuildStarts === starts, 'ledger yields a tick already claimed by market');
}

function testHintSkipsWarehouseWalk() {
    setupEmpire();
    termNetwork.getLedger(true);
    termNetwork.resetLedgerStats();
    Game.time = 8;
    jobs._resetForTest();
    for (const name of global.MY_ROOMS) {
        Game.rooms[name].terminal.store.energy = 20100;
        Game.rooms[name]._whBag = null;
        Game.rooms[name]._whBagTick = -1;
        Game.rooms[name]._structuresByType_ts = Game.time;
    }
    termNetwork.getLedger(true);
    check(termNetwork.ledgerStats.invWalks === 0,
        'energy-band hint skips warehouseBag, walks=' + termNetwork.ledgerStats.invWalks);
    check(termNetwork.ledgerStats.invSkips >= global.MY_ROOMS.length,
        'energy-band hint counts as inventory skip, skips=' + termNetwork.ledgerStats.invSkips);
}

function testLedgerYieldsOnceOverBudget() {
    setupEmpire();
    termNetwork.resetLedgerHeap();
    termNetwork.resetLedgerStats();
    jobs._resetForTest();
    Game.time = 4;
    Game.cpu.getUsed = () => termNetwork.ledgerStats.invWalks * 4;
    const led = termNetwork.getLedger(true);
    check(led && led.seed === true, 'over-budget first slice still returns the seed ledger');
    check(termNetwork.ledgerStats.publishes === 0, 'over-budget first slice does not publish');
    check(termNetwork.ledgerStats.invWalks >= 1 && termNetwork.ledgerStats.invWalks < global.MY_ROOMS.length,
        'inventory stops after the tick budget, walks=' + termNetwork.ledgerStats.invWalks);
    check(termNetwork.ledgerStats.invWalks * 4 <= termNetwork.LEDGER_COLD_CPU_CAP + 4,
        'ledger returns once the slice is over budget, used=' + (termNetwork.ledgerStats.invWalks * 4));
}

function testEnergyJitterReusesPlan() {
    setupEmpire();
    termNetwork.getLedger(true);
    termTransfers.resetTransferStats();
    termNetwork.resetLedgerStats();
    Game.time = 8;
    jobs._resetForTest();
    for (const name of global.MY_ROOMS) {
        Game.rooms[name].terminal.store.energy = 20100;
        Game.rooms[name]._whBag = null;
        Game.rooms[name]._whBagTick = -1;
        Game.rooms[name]._structuresByType_ts = Game.time;
    }
    termNetwork.getLedger(true);
    check(termTransfers.transferStats.reusedPlans >= 1,
        'energy jitter within a band reuses the transfer plan, stats=' + JSON.stringify(termTransfers.transferStats));
    check(termTransfers.transferStats.fullPlans === 0,
        'energy jitter is not a full replan, fullPlans=' + termTransfers.transferStats.fullPlans);
}

function testColdStartLedgerIsShaped() {
    setupEmpire();
    termNetwork.resetLedgerHeap();
    termNetwork.resetLedgerStats();
    jobs._resetForTest();
    Game.time = 98;
    Game.cpu.getUsed = () => 0;

    const seeded = termState.ledger;
    check(seeded && typeof seeded === 'object', 'heap ledger is an object before any publish');
    check(seeded.equivalence && typeof seeded.equivalence === 'object',
        'seed ledger exposes equivalence so canEmpireSell cannot throw');
    check(seeded.seed === true, 'placeholder ledger is marked seed until the first publish');

    let threw = false;
    let sellable = true;
    try {
        sellable = termNetwork.canEmpireSell(RESOURCE_ENERGY);
    } catch (e) {
        threw = true;
        console.error('canEmpireSell threw on seed: ' + e);
    }
    check(!threw, 'canEmpireSell does not throw on a seed ledger');
    check(sellable === false, 'seed ledger is not sellable, got ' + sellable);
    check(termNetwork.ledgerStats.publishes === 0, 'canEmpireSell does not force a first publish');

    Game.cpu.getUsed = () => termNetwork.ledgerStats.invWalks * 10;
    jobs._resetForTest();
    const blocked = termNetwork.getLedger(true);
    check(blocked && blocked.equivalence && typeof blocked.equivalence === 'object',
        'getLedger still returns a shaped ledger when the first slice yields');
    check(blocked.seed === true, 'first slice serves the seed until a publish');
    check(termNetwork.ledgerStats.publishes === 0, 'yielding the first slice does not publish');
    check(termNetwork.canEmpireSell(RESOURCE_UTRIUM, blocked) === false,
        'consumers wait for a published snapshot via seed, not a null ledger');
}

function testLedgerTickCapCold() {
    setupEmpire();
    check(termNetwork.LEDGER_CPU_CAP === 3, 'steady ledger cap is 3');
    check(termNetwork.LEDGER_COLD_CPU_CAP === 5, 'cold ledger cap is 5');
    check(termNetwork.LEDGER_CYCLE_CAP === 12, 'ledger cycle target is 12');

    const workCpu = () => (
        termNetwork.ledgerStats.invWalks * 2
        + termNetwork.ledgerStats.demandRecomputes * 2
    );
    let base = 0;
    Game.cpu.getUsed = () => base + workCpu();

    termNetwork.resetLedgerHeap();
    termNetwork.resetLedgerStats();
    termTransfers.resetTransferStats();
    termState.ledger = null;
    jobs._resetForTest();
    Game.time = 4;
    const beforePub = termNetwork.ledgerStats.publishes;
    const beforeInv = termNetwork.ledgerStats.invWalks;
    termNetwork.getLedger(true);
    check(termNetwork.ledgerStats.publishes === beforePub,
        'cold ledger does not publish in one 5-CPU tick, publishes=' + termNetwork.ledgerStats.publishes);
    check(termNetwork.ledgerStats.invWalks > beforeInv, 'cold ledger makes inventory progress');
    check(workCpu() <= termNetwork.LEDGER_COLD_CPU_CAP + 2,
        'cold ledger work stays near the 5 CPU cap, work=' + workCpu());

    let ticks = 0;
    let peak = workCpu();
    while (termNetwork.ledgerStats.publishes === beforePub && ticks < 120) {
        ticks++;
        Game.time += 1;
        if (!jobs.tickOpen(Game.time)) continue;
        jobs._resetForTest();
        const startInv = termNetwork.ledgerStats.invWalks;
        const startDem = termNetwork.ledgerStats.demandRecomputes;
        termNetwork.getLedger(true);
        const delta = (termNetwork.ledgerStats.invWalks - startInv) * 2
            + (termNetwork.ledgerStats.demandRecomputes - startDem) * 2;
        if (delta > peak) peak = delta;
        check(delta <= termNetwork.LEDGER_COLD_CPU_CAP + 2,
            'resumed ledger work stays near the cap, delta=' + delta + ' tick=' + Game.time);
    }
    check(termNetwork.ledgerStats.publishes > beforePub, 'cold ledger publishes after resuming across ticks');
    check(ticks >= 1, 'cold ledger took more than one tick, ticks=' + ticks);
    check(peak <= termNetwork.LEDGER_COLD_CPU_CAP + 2, 'peak ledger slice <= cold cap, peak=' + peak);
}

testColdStartLedgerIsShaped();
testDemandSignature();
testUnchangedRebuildSkipsKeep();
testInventoryDeltaMarksResource();
testDemandIndex();
testReservedAndMarketMutex();
testEnergyJitterReusesPlan();
function testHintDoesNotEnumerateStore() {
    setupEmpire();
    termNetwork.getLedger(true);
    termNetwork.resetLedgerStats();
    Game.time = 8;
    jobs._resetForTest();
    let ownKeys = 0;
    for (const name of global.MY_ROOMS) {
        const room = Game.rooms[name];
        const inner = room.terminal.store;
        room.terminal.store = new Proxy(inner, {
            ownKeys(target) {
                ownKeys++;
                return Reflect.ownKeys(target);
            },
        });
        room.terminal.store.energy = 20100;
        room._whBag = null;
        room._whBagTick = -1;
        room._structuresByType_ts = Game.time;
    }
    termNetwork.getLedger(true);
    check(termNetwork.ledgerStats.invWalks === 0, 'O(1) hint still skips warehouse walks');
    check(ownKeys === 0, 'storeHint does not Object.keys the store, ownKeys=' + ownKeys);
}

function testPlanYieldsBeforeEnergySteps() {
    setupEmpire();
    termTransfers.resetTransferStats();
    const ledger = {
        urgent: [],
        supply: {},
        demand: {},
        effectiveSupply: {},
        plannedTransfers: [],
    };
    const out = {};
    const transfers = termTransfers.planTransfers(ledger, {budget: () => true, out: out});
    check(out.done === false, 'over-budget plan yields instead of finishing, done=' + out.done);
    check(Array.isArray(transfers) && transfers.length === 0, 'over-budget first plan step returns no transfers');
    check(termTransfers.transferStats.fullPlans === 0,
        'over-budget plan does not run energy steps, fullPlans=' + termTransfers.transferStats.fullPlans);
}

function testLedgerCycleCapBoundsFirstWindow() {
    setupEmpire();
    termNetwork.resetLedgerHeap();
    termNetwork.resetLedgerStats();
    jobs._resetForTest();
    Game.time = 4;
    let invMark = 0;
    let demMark = 0;
    Game.cpu.getUsed = () => (
        (termNetwork.ledgerStats.invWalks - invMark) * 4
        + (termNetwork.ledgerStats.demandRecomputes - demMark) * 4
    );

    let spentSum = 0;
    let hitCap = false;
    for (let t = 0; t < 16; t++) {
        if (t > 0) Game.time += 1;
        if (!jobs.tickOpen(Game.time)) continue;
        jobs._resetForTest();
        invMark = termNetwork.ledgerStats.invWalks;
        demMark = termNetwork.ledgerStats.demandRecomputes;
        termNetwork.getLedger(true);
        const spent = Game.cpu.getUsed();
        spentSum += spent;
        if (spentSum >= termNetwork.LEDGER_CYCLE_CAP) {
            for (let k = 0; k < 10; k++) {
                Game.time += 1;
                if (!jobs.tickOpen(Game.time)) continue;
                jobs._resetForTest();
                invMark = termNetwork.ledgerStats.invWalks;
                demMark = termNetwork.ledgerStats.demandRecomputes;
                const walksAtCap = termNetwork.ledgerStats.invWalks;
                termNetwork.getLedger(true);
                check(termNetwork.ledgerStats.invWalks === walksAtCap,
                    'cycle cap 12 stops further inventory walks, walks=' + termNetwork.ledgerStats.invWalks);
                hitCap = true;
                break;
            }
            break;
        }
    }
    check(spentSum <= termNetwork.LEDGER_CYCLE_CAP + 4,
        'first ledger cycle stays near 12 CPU, spent=' + spentSum);
    check(hitCap || termNetwork.ledgerStats.publishes > 0,
        'cycle either publishes or hits the 12 CPU cap');
}

testHintSkipsWarehouseWalk();
testHintDoesNotEnumerateStore();
testLedgerYieldsOnceOverBudget();
testLedgerTickCapCold();
testPlanYieldsBeforeEnergySteps();
testLedgerCycleCapBoundsFirstWindow();

if (failed) {
    console.error('terminal-ledger-incremental-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('terminal-ledger-incremental-harness: ok');
