/*
 * Power stock cap: new banks pause at 100k stock and resume below 50k;
 * at most 2 rooms run processPower. processPower is also paused while
 * energyGov is on or stock is at or above the 100k target, and the harvest
 * hysteresis flag survives a global reset. No Screeps VM.
 * Run: node test/power-stock-cap-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
const SPAWN_FLOW = path.join(ROOT, 'default/modules/spawning/spawnFlow.js');

let assignedPowerRooms = [];

Module.prototype.require = function (id) {
    if (id === 'powerSpec') {
        return {
            getRegenSourceOperatorForRoom: function () { return null; },
            getPowerProcessRoomNames: function () { return assignedPowerRooms.slice(); },
        };
    }
    if (id === 'bodyHelpers') return {};
    if (id === 'termKeep') return {warehouseAmount: function () { return 0; }};
    if (id === 'module.energyGovernor') {
        return {
            batteryUnpackYield: function () { return 10; },
            roomInEnergyRecovery: function () { return false; },
            discretionarySpendAllowed: function () { return false; },
            stepSpendGrade: function (prev, raw, target) { return 0; },
            stepDonate: function () { return false; },
            stepWant: function () { return false; },
        };
    }
    if (id === 'module.colonyProfile') {
        return {
            rawEnergyTarget: function () { return 0; },
            isFunnelRoom: function () { return false; },
            isCoreRoom: function () { return false; },
            pickFunnelRoom: function () { return null; },
        };
    }
    return origRequire.apply(this, arguments);
};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.RESOURCE_BATTERY = 'battery';
global.Game = {time: 1, rooms: {}};
global.Memory = {};
global.MY_ROOMS = [];

let stock = 0;
global.getResourceTotal = function () { return stock; };

const flow = require(SPAWN_FLOW);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeRoom(name, raw, state) {
    return {
        name: name,
        storage: {store: {energy: raw}},
        terminal: {store: {}},
        powerSpawn: {isActive: function () { return true; }},
        _spawnEnergyState: 3,
        _usableEnergyTick: Game.time,
        _usableEnergyState: state,
        _rawEnergyTick: Game.time,
        _rawEnergy: raw,
    };
}

assert(flow.POWER_SINK_CAP === 300000, 'per-sink warehouse cap stays 300k');
assert(flow.POWER_STOCK_TARGET === 100000, 'new power ops pause at 100k stock');
assert(flow.POWER_STOCK_RESUME === 50000, 'new power ops resume below 50k stock');

Game.time = 1;
stock = 100000;
assert(flow.empireNeedsPower() === false, '100k stock pauses new power banks');

Game.time = 2;
stock = 280000;
assert(flow.empireNeedsPower() === false, '280k stock stays paused');

Game.time = 3;
stock = 80000;
assert(flow.empireNeedsPower() === false, 'hysteresis: 80k stays paused after a pause');

Game.time = 4;
stock = 49999;
assert(flow.empireNeedsPower() === true, '49999 stock resumes new power banks');

Game.time = 10;
Game.rooms = {
    E1N1: makeRoom('E1N1', 900000, 3),
    E2N1: makeRoom('E2N1', 300000, 2),
    E3N1: makeRoom('E3N1', 700000, 3),
    E4N1: makeRoom('E4N1', 50000, 1),
};
assignedPowerRooms = ['E1N1', 'E2N1', 'E3N1', 'E4N1'];
global.MY_ROOMS = assignedPowerRooms.slice();

flow.refreshPowerSinks();
const processing = assignedPowerRooms.filter(function (n) {
    return flow.roomCanProcessPower(Game.rooms[n]);
});
assert(processing.length <= flow.POWER_PROCESS_ROOMS, 'at most 2 rooms run processPower');
assert(processing.length === 2, 'two rich rooms run processPower when 3+ are ready');
assert(processing.indexOf('E1N1') >= 0 && processing.indexOf('E3N1') >= 0,
    'the two richest liquid rooms are the ones processing');
assert(!flow.roomCanProcessPower(Game.rooms.E2N1), 'third ready station does not process');
assert(flow.roomIsPowerSink(Game.rooms.E2N1), 'third ready station still holds power');

// Governor on: no processPower and no fill, even with high usable energy and stock below target.
Game.time = 20;
stock = 10000;
Memory._energyGov = 1;
Game.rooms = {
    E1N1: makeRoom('E1N1', 900000, 3),
    E2N1: makeRoom('E2N1', 300000, 2),
};
assignedPowerRooms = ['E1N1', 'E2N1'];
global.MY_ROOMS = assignedPowerRooms.slice();
flow.refreshPowerSinks();
assert(!flow.roomCanProcessPower(Game.rooms.E1N1), 'governor on blocks processPower in a rich room');
assert(!flow.roomCanProcessPower(Game.rooms.E2N1), 'governor on blocks processPower in every station');
assert(flow.roomIsPowerSink(Game.rooms.E1N1), 'governor on keeps OPERATE_POWER assignment');
delete Memory._energyGov;

// Governor off, stock at the cap: burn and fill stop.
Game.time = 21;
stock = 100000;
Game.rooms = {
    E1N1: makeRoom('E1N1', 900000, 3),
    E2N1: makeRoom('E2N1', 300000, 2),
};
assignedPowerRooms = ['E1N1', 'E2N1'];
flow.refreshPowerSinks();
assert(!flow.roomCanProcessPower(Game.rooms.E1N1), 'stock at target blocks processPower');

// Both gates at once: governor on and stock at the target still blocks processPower.
Game.time = 23;
stock = 100000;
Memory._energyGov = 1;
Game.rooms = {
    E1N1: makeRoom('E1N1', 900000, 3),
    E2N1: makeRoom('E2N1', 300000, 2),
};
assignedPowerRooms = ['E1N1', 'E2N1'];
flow.refreshPowerSinks();
assert(!flow.roomCanProcessPower(Game.rooms.E1N1), 'governor on and stock at target blocks processPower');
delete Memory._energyGov;

// Governor off, stock below target: existing usable-energy rules still allow processing.
Game.time = 22;
stock = 40000;
Game.rooms = {
    E1N1: makeRoom('E1N1', 900000, 3),
    E2N1: makeRoom('E2N1', 300000, 2),
};
assignedPowerRooms = ['E1N1', 'E2N1'];
flow.refreshPowerSinks();
assert(flow.roomCanProcessPower(Game.rooms.E1N1), 'stock below target with usable energy still processes');

// Harvest hysteresis survives a global reset: the heap flag is rebuilt from
// Memory, and with no Memory flag the band [50k, 100k) defaults to paused.
function freshFlow() {
    delete require.cache[require.resolve(SPAWN_FLOW)];
    return require(SPAWN_FLOW);
}

Game.rooms = {};
global.MY_ROOMS = [];
assignedPowerRooms = [];
let resetTime = 100;

function resetWith(memory, s) {
    global.Memory = memory;
    stock = s;
    Game.time = ++resetTime;
    return freshFlow();
}

function step(f, s) {
    stock = s;
    Game.time = ++resetTime;
    return f.empireNeedsPower();
}

{
    const f = resetWith({_ed: {tick: 0, harvestOpen: 0}}, 80000);
    assert(f.empireNeedsPower() === false, 'reset with harvestOpen=0 at 80k stays closed');
    assert(step(f, 60000) === false, 'closed flag stays closed at 60k');
    assert(step(f, 49999) === true, 'closed flag opens below 50k');
}

{
    const f = resetWith({_ed: {tick: 0, harvestOpen: 0}}, 50000);
    assert(f.empireNeedsPower() === false, 'reset with harvestOpen=0 at exactly 50k stays closed');
}

{
    const f = resetWith({}, 99900);
    assert(f.empireNeedsPower() === false, 'reset with no Memory flag at 99900 stays closed');
    assert(step(f, 70000) === false, 'default-closed band stays closed at 70k');
}

{
    const f = resetWith({}, 40000);
    assert(f.empireNeedsPower() === true, 'reset with no flag below 50k opens');
    assert(step(f, 80000) === true, 'climbing back to 80k stays open');
    assert(step(f, 99999) === true, 'open stays open until 100000');
    assert(step(f, 100000) === false, '100000 closes');
    assert(step(f, 80000) === false, 'closed again at 80k after the pause');
}

{
    const f = resetWith({_ed: {tick: 0, harvestOpen: 1}}, 80000);
    assert(f.empireNeedsPower() === true, 'reset with harvestOpen=1 at 80k stays open');
    assert(step(f, 120000) === false, 'an open flag still pauses at 100k+');
}

{
    // Memory._ed is rebuilt every tick by other modules; the durable flag keeps the pause.
    const f1 = resetWith({}, 100000);
    assert(f1.empireNeedsPower() === false, 'pause at 100k');
    delete Memory._ed;
    const f2 = resetWith(Memory, 70000);
    assert(f2.empireNeedsPower() === false, 'a wiped Memory._ed still restores the pause');
}

if (failed) {
    console.error(failed + ' failed');
    console.error('power-stock-cap-harness: FAIL');
    process.exit(1);
}
console.log('power-stock-cap-harness: PASS');
process.exit(0);
