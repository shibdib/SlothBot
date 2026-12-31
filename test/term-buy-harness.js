'use strict';
/*
 * Behavioral harness: termBuy.
 * Loads the real default/modules/terminal/termBuy.js.
 *  - roomWantsMarketEnergy: buys only when credits clear the buffer and the
 *    room is short of raw energy while the governor is off or liquid is low;
 *    batteries that cover the gap skip the buy; buy flag off never buys.
 *  - syncOwnAllyRequests: rebuilds our ally request rows from hub energy
 *    (below half the stockpile target), skips them when the hub is stocked,
 *    and clears them when there is no market hub.
 * Run: node -r ./test/screeps-resolve.js test/term-buy-harness.js
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

function ScreepsStub() {}
for (const n of ['RawMemory', 'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke',
    'OwnedStructure', 'PowerCreep', 'Resource', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'Tombstone', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad', 'StructureSpawn',
    'StructureStorage', 'StructureTerminal', 'StructureTower', 'StructureWall']) {
    if (global[n] == null) global[n] = ScreepsStub;
}
global.PathFinder = global.PathFinder || {CostMatrix: ScreepsStub, search() { return {path: [], ops: 0}; }};
if (typeof global.Room !== 'function') global.Room = function Room() {};
if (!global.Room.Terrain) global.Room.Terrain = ScreepsStub;
global.RoomPosition = function RoomPosition(x, y, r) { this.x = x; this.y = y; this.roomName = r; };
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.MY_ROOMS = ['W1N1'];
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};

const gov = {discretionary: true, recovery: false, unpack: 10};
const spend = {raw: 0, target: 100000, grade: 2};
const warehouse = {energy: 0, battery: 0};
let stockpile = 0;
let buyCandidates = [];

const stubs = {
    'module.energyGovernor': {
        discretionarySpendAllowed: () => gov.discretionary,
        batteryUnpackYield: () => gov.unpack,
        roomInEnergyRecovery: () => gov.recovery,
    },
    spawnFlow: {liquidSpend: () => spend},
    termKeep: {
        warehouseAmount: (room, res) => warehouse[res] || 0,
        empireHasSpareBoost: () => false,
        getRoomKeepAmount: () => 0,
        getPressureProtectAmount: () => 0,
        getOperationalProtectAmount: () => 0,
    },
    'module.colonyProfile': {stockpileTarget: () => stockpile},
    termNetwork: {
        getEffectiveSupply: () => 0,
        getEmpireBuyCandidates: () => buyCandidates,
    },
};
const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

global.Game = {time: 1000, rooms: {}, creeps: {}, market: {credits: 2000000}, cpu: {getUsed: () => 0}};
global.Memory = {};
const termBuy = require(path.join(__dirname, '..', 'default', 'modules', 'terminal', 'termBuy.js'));

function terminal() {
    return {room: {name: 'W1N1', terminal: {store: {getFreeCapacity: () => 100000}}}, store: {}};
}

let failed = 0;
let passed = 0;
function test(name, fn) {
    global.Game = {time: 1000, rooms: {}, creeps: {}, market: {credits: 2000000}, cpu: {getUsed: () => 0}};
    global.Memory = {};
    global.BUY_ENERGY = true;
    global.BUY_ENERGY_CREDIT_BUFFER = 500000;
    gov.discretionary = true;
    gov.recovery = false;
    gov.unpack = 10;
    spend.raw = 0;
    spend.target = 100000;
    spend.grade = 2;
    warehouse.energy = 0;
    warehouse.battery = 0;
    stockpile = 0;
    buyCandidates = [];
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.message));
    }
}

test('governor off and raw energy below target: the room wants market energy', () => {
    gov.discretionary = false;
    spend.raw = 20000;
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), true);
});

test('governor on and healthy liquid: the room does not buy energy', () => {
    gov.discretionary = true;
    spend.raw = 20000;
    spend.grade = 2;
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), false);
});

test('governor on but low liquid grade: the room still buys energy', () => {
    gov.discretionary = true;
    spend.raw = 20000;
    spend.grade = 1;
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), true);
});

test('credits at or below the credit buffer: no energy buy', () => {
    gov.discretionary = false;
    spend.raw = 20000;
    Game.market.credits = 500000;
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), false);
});

test('batteries that cover the raw energy gap skip the energy buy', () => {
    gov.discretionary = false;
    spend.raw = 20000;
    warehouse.battery = 8000; // 8000 * 10 = 80000 >= 80000 gap
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), false);
});

test('raw energy at or above target with healthy liquid: no energy buy', () => {
    gov.discretionary = false;
    spend.raw = 100000;
    spend.grade = 2;
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), false);
});

test('BUY_ENERGY off: never buys energy', () => {
    gov.discretionary = false;
    spend.raw = 0;
    global.BUY_ENERGY = false;
    assert.strictEqual(termBuy.roomWantsMarketEnergy(terminal()), false);
});

test('no terminal: no energy buy', () => {
    assert.strictEqual(termBuy.roomWantsMarketEnergy(null), false);
});

function allySetup(hubEnergy) {
    global.MY_USERNAME = 'me';
    global.ALLY_HELP_REQUESTS = {me: {requests: {resource: [{resourceType: 'stale'}]}}};
    Memory._banker = {marketHub: 'W1N1'};
    const room = {name: 'W1N1', terminal: {store: {getFreeCapacity: () => 100000}}};
    Game.rooms = {W1N1: room};
    warehouse.energy = hubEnergy;
    stockpile = 100000;
}

test('hub energy below half the stockpile target publishes an ally energy request', () => {
    allySetup(10000);
    termBuy.syncOwnAllyRequests();
    const rows = ALLY_HELP_REQUESTS.me.requests.resource;
    const energy = rows.find(r => r.resourceType === 'energy');
    assert.ok(energy, 'energy request present');
    assert.strictEqual(energy.amount, Math.round(100000 * 1.2 - 10000));
    assert.strictEqual(energy.roomName, 'W1N1');
    assert.ok(!rows.some(r => r.resourceType === 'stale'), 'stale rows are replaced');
});

test('hub energy at or above half the stockpile target publishes no energy request', () => {
    allySetup(60000);
    termBuy.syncOwnAllyRequests();
    const rows = ALLY_HELP_REQUESTS.me.requests.resource;
    assert.ok(!rows.some(r => r.resourceType === 'energy'));
});

test('batteries count toward hub stock when deciding the ally energy request', () => {
    allySetup(10000);
    warehouse.battery = 5000; // +50000 => 60000 >= half of 100000
    termBuy.syncOwnAllyRequests();
    const rows = ALLY_HELP_REQUESTS.me.requests.resource;
    assert.ok(!rows.some(r => r.resourceType === 'energy'));
});

test('no market hub clears our ally resource requests', () => {
    allySetup(10000);
    Memory._banker = {};
    termBuy.syncOwnAllyRequests();
    assert.deepStrictEqual(ALLY_HELP_REQUESTS.me.requests.resource, []);
});

if (failed) {
    console.log(failed + ' failed');
    process.exitCode = 1;
} else {
    console.log('all ' + passed + ' termBuy checks passed');
}
