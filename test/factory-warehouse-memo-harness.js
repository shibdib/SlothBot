'use strict';
// Harness for the per-tick warehouseAmount() memo in module.factoryController.js.
// Loads the real module with stubbed requires, then counts warehouseAmount()
// calls (the underlying store aggregation) per room and resource.

const fs = require('fs');
const path = require('path');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Store stub: every call is counted under "room|resource".
const calls = {};
const stock = {};
function warehouseAmount(room, resource) {
    const key = room.name + '|' + resource;
    calls[key] = (calls[key] || 0) + 1;
    return (stock[room.name] && stock[room.name][resource]) || 0;
}
function callsFor(roomName, resource) {
    return calls[roomName + '|' + resource] || 0;
}

// Game and constant globals referenced by the module.
global.Game = {time: 100, rooms: {}, map: {}};
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_GHODIUM = 'G';
global.REACTION_AMOUNT = 5;
global.log = {i() {}, w() {}, a() {}, e() {}};
global.roomLink = (name) => name;
global.DUMP_AMOUNT = 1000; // productionCap for non-minerals = 900
global.BASE_MINERALS = ['U', 'L', 'K', 'Z', 'X', 'O', 'H'];
global.COMMODITIES = {
    Q: {amount: 1, cooldown: 1, components: {X: 2}},
    R: {amount: 1, cooldown: 1, components: {X: 3}},
};

const stubs = {
    'tools.profiler': {registerClass() {}},
    hcReadiness: {empireOpsPaused: () => false},
    'module.colonyProfile': {energyTarget: () => 0, rawEnergyTarget: () => 0},
    spawnFlow: {
        roomCanBurnSurplus: () => true,
        usableEnergyState: () => 2,
        roomWantsNukerEnergy: () => false,
    },
    termKeep: {
        compressedSet: () => new Set(),
        warehouseAmount,
    },
    'module.reactionPlan': {
        listedSellPrice: () => 0,
        batchMargin: () => 0,
        commodityChain: () => [],
        bestChainTier: () => null,
        factoryConsumesReserved: () => false,
        markChainReagents: () => {},
    },
};

function stubRequire(name) {
    if (!Object.prototype.hasOwnProperty.call(stubs, name)) {
        throw new Error('unstubbed require: ' + name);
    }
    return stubs[name];
}

const modPath = path.join(__dirname, '..', 'default', 'modules', 'module.factoryController.js');
const src = fs.readFileSync(modPath, 'utf8');
const moduleObj = {exports: {}};
new Function('require', 'module', 'exports', src)(stubRequire, moduleObj, moduleObj.exports);
const FactoryControl = moduleObj.exports;
// shouldStopProduction is an instance method. Use the export when it is callable
// directly, otherwise construct the class.
const StopCtl = typeof FactoryControl.shouldStopProduction === 'function'
    ? FactoryControl
    : new FactoryControl();

function room(name) {
    return {name, memory: {}, rawEnergy: 0};
}

const W1 = room('W1');
const W2 = room('W2');
stock.W1 = {Q: 10, X: 10};
stock.W2 = {Q: 10, X: 10};

const memo = FactoryControl.memoWarehouseAmount;
assert(typeof memo === 'function', 'memo helper is exposed on the module for the harness');

// Tick 100: same room, same resource, twice.
const v1 = memo(W1, 'Q');
const v2 = memo(W1, 'Q');
assert(v1 === 10, 'W1 Q reads the store value (10)');
assert(v2 === v1, 'second same-tick lookup returns the same value');
assert(callsFor('W1', 'Q') === 1, 'same room/resource is aggregated once per tick (Q)');

// Tick 100: same room, different resource gets its own entry.
const x1 = memo(W1, 'X');
const x2 = memo(W1, 'X');
assert(x1 === 10 && x2 === 10, 'W1 X reads the store value (10)');
assert(callsFor('W1', 'X') === 1, 'component X is aggregated once per tick in W1');
const vR = memo(W1, 'R');
assert(vR === 0, 'R reads its own store value (0)');
assert(callsFor('W1', 'R') === 1, 'a different resource gets its own memo entry (R)');
assert(callsFor('W1', 'X') === 1, 'a memoized resource is not aggregated again for another resource');

// Tick 100: different room, same resource must be a separate entry.
const w2q = memo(W2, 'Q');
assert(w2q === 10, 'W2 Q reads its own store value (10)');
assert(callsFor('W2', 'Q') === 1, 'a different room gets its own memo entry (W2 Q)');
assert(callsFor('W1', 'Q') === 1, 'W1 Q memo is not disturbed by a lookup in W2');

// Advance Game.time: the memo must be dropped and the store re-read.
Game.time = 101;
memo(W1, 'Q');
memo(W1, 'X');
assert(callsFor('W1', 'Q') === 2, 'advancing Game.time invalidates the memo (W1 Q re-aggregated)');
assert(callsFor('W1', 'X') === 2, 'advancing Game.time invalidates the memo (W1 X re-aggregated)');

// shouldStopProduction cooldown memo. Battery reads are counted per room.
function stopRoom(name) {
    return {name, memory: {}, nukes: []};
}
function stopFactory(cooldown) {
    return {isActive: () => true, cooldown, level: 0, store: {}, memory: {producing: 'Q'}};
}

const cdRoom = stopRoom('W3');
stock.W3 = {Q: 10, X: 10};
const cdFactory = stopFactory(5);

Game.time = 200;
const cdFirst = StopCtl.shouldStopProduction(cdRoom, cdFactory);
const cdAfterFirst = callsFor('W3', RESOURCE_BATTERY);
Game.time = 201;
const cdSecond = StopCtl.shouldStopProduction(cdRoom, cdFactory);
assert(cdFirst === cdSecond, 'same cooldown window returns the same stop decision');
assert(callsFor('W3', RESOURCE_BATTERY) === cdAfterFirst,
    'same cooldown window skips the stop-decision work (no extra store reads)');

cdRoom.memory.dangerousAttack = true;
assert(StopCtl.shouldStopProduction(cdRoom, cdFactory) === true,
    'dangerousAttack stops immediately even mid-cooldown');
delete cdRoom.memory.dangerousAttack;

Game.time = 206;
cdFactory.cooldown = 0;
StopCtl.shouldStopProduction(cdRoom, cdFactory);
assert(callsFor('W3', RESOURCE_BATTERY) > cdAfterFirst,
    'cooldown reaching 0 recomputes the stop decision');

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exit(1);
}
console.log('factory-warehouse-memo-harness: all assertions passed');
