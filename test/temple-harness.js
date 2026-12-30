/*
 * Temple room mode regression harness.
 * Run: node test/temple-harness.js
 * Fails on origin/dev (no temple module / no isTempleRoom symbol).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

global.Memory = {rooms: {E1N1: {temple: true}, E2N2: {}}};
global.Game = {time: 100};

const temple = require('../default/modules/temple');
assert.strictEqual(typeof temple.isTempleRoom, 'function', 'isTempleRoom must exist');
assert.strictEqual(temple.isTempleRoom('E1N1'), true);
assert.strictEqual(temple.isTempleRoom('E2N2'), false);
assert.strictEqual(temple.isTempleRoom({name: 'E3N3', memory: {temple: true}}), true);
assert.strictEqual(temple.isTempleRoom({name: 'E4N4', memory: {}}), false);
assert.strictEqual(temple.isTempleRoom(null), false);
assert.strictEqual(temple.isTempleRoom(undefined), false);
if (typeof temple.templeRclCap === 'function') {
    assert.strictEqual(temple.templeRclCap('E1N1'), 7);
    assert.strictEqual(temple.templeRclCap('E2N2'), 8);
}

const root = path.join(__dirname, '..');

// ---- RCL hold -------------------------------------------------------------
function ctrl(level, ttd, progress, total) {
    return {level, ticksToDowngrade: ttd, progress: progress || 0, progressTotal: total || 0, my: true};
}
const holdRoom = (c, temple) => ({name: 'E1N1', memory: temple === false ? {} : {temple: true}, controller: c});
assert.strictEqual(temple.templeSafeModeLimit(7), 70000, 'RCL7 safe-mode floor is 150000/2 - 5000');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(7, 100000))), true, 'RCL7 temple holds while timer is healthy');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(7, 90000))), true, 'RCL7 temple holds above the restore line');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(7, 70000))), false, 'RCL7 temple at the safe-mode floor must spend');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(7, 75000))), false, 'RCL7 temple spends before the timer reaches the floor');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(7, 3000))), false, 'RCL7 temple spends to restore a low timer');

// Hysteresis: once restoring, the keeper keeps spending until the high line.
const hystRoom = holdRoom(ctrl(7, 75000));
assert.strictEqual(temple.templeUpgradeHeld(hystRoom), false, 'starts restoring below the low line');
assert.strictEqual(hystRoom.memory.templeRestore, true, 'restore latch is set');
hystRoom.controller.ticksToDowngrade = 90000;
assert.strictEqual(temple.templeUpgradeHeld(hystRoom), false, 'keeps spending between the low and high lines');
hystRoom.controller.ticksToDowngrade = 100000;
assert.strictEqual(temple.templeUpgradeHeld(hystRoom), true, 'holds again once the timer is healthy');
assert.strictEqual(hystRoom.memory.templeRestore, undefined, 'restore latch is cleared');
assert.strictEqual(temple.templeSafeModeReady(hystRoom), true, 'safe mode is available at a healthy timer');
assert.strictEqual(temple.templeSafeModeReady(holdRoom(ctrl(7, 60000))), false, 'safe mode is not available under the floor');

// Level-up point: never spent, reported on the room.
const capRoom = holdRoom(ctrl(7, 3000, 999999, 1000000));
assert.strictEqual(temple.templeUpgradeHeld(capRoom), true, 'never spends the level-up point');
assert.strictEqual(capRoom.memory.templeLevelCap, 100, 'level-up block is reported in room memory');
capRoom.controller.progress = 500000;
temple.templeUpgradeHeld(capRoom);
assert.strictEqual(capRoom.memory.templeLevelCap, undefined, 'report clears once progress drops');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(6, 100000))), false, 'below the cap nothing is held');
assert.strictEqual(temple.templeUpgradeHeld(holdRoom(ctrl(7, 100000), false)), false, 'non-temple is never held');

// ---- module stubs ---------------------------------------------------------
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.RESOURCE_OPS = 'ops';
global.OK = 0;
global.WORK = 'work';
global.CARRY = 'carry';
global.MOVE = 'move';
global.BODYPART_COST = {work: 100, carry: 50, move: 50};
global.TERMINAL_CAPACITY = 300000;
global.STORAGE_CAPACITY = 1000000;
global.MY_ROOMS = [];

function loose(over) {
    return new Proxy(over || {}, {
        get(t, k) {
            if (k in t) return t[k];
            if (k === 'then' || typeof k === 'symbol') return undefined;
            return function () {};
        },
    });
}

const pad = {link: null, container: null};
const stubs = {
    bodyHelpers: loose({
        colonyRoadsBuilt: () => false,
        liveControllerLink: () => pad.link,
        liveControllerContainer: () => pad.container,
        roomHasCriticalBuildSites: () => false,
        roomNeedsRcl3StructureDump: () => false,
        maxBodyNonMoveParts: () => 25,
        clampWorkCarryPair: (w, c) => ({work: w, carry: c}),
    }),
    powerSpec: loose(),
    harvestCpu: loose(),
    spawnFlow: loose({
        ENERGY_ACCRUAL_FLOOR: 1,
        RCL8_BARRIER_FLOOR: 10000000,
        usableEnergyState: () => 2,
        barrierEnergyState: () => 2,
        spawnEnergyHungry: () => false,
        upgraderFeedWorkCap: () => 0,
        rcl8SurplusUpgradeWork: () => 1,
        roomLowIncomeEconomy: () => false,
        liquidSpend: () => ({raw: 50000, target: 20000, grade: 3}),
    }),
    'module.colonyProfile': loose({isFunnelRoom: () => false}),
    'module.energyGovernor': loose({
        roomInEnergyRecovery: () => false,
        balanceExit: () => 5000,
        feeCapFor: () => 0.5,
    }),
    termState: loose({usedTerminals: {}}),
    termKeep: loose(),
    termCache: loose(),
    'module.factoryController': loose(),
    'tools.profiler': loose(),
    termNodes: loose(),
    termBudget: loose(),
};
const Module = require('module');
const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'temple') return temple;
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

global.Memory = {rooms: {E1N1: {temple: true}}};
global.Game = {time: 100, rooms: {}, map: {getRoomLinearDistance: () => 1}};

function templeUpgradeRoom() {
    return {
        name: 'E1N1',
        level: 7,
        memory: {temple: true},
        controller: {level: 7, my: true, ticksToDowngrade: 100000},
        energyCapacityAvailable: 2300,
        extensions: [],
        constructionSites: [],
        myCreeps: [],
        droppedEnergy: [],
        containers: [],
    };
}

// ---- upgrader count and body ----------------------------------------------
const eco = require('../default/modules/bodies/bodyEconomic');

pad.container = {id: 'c1', store: {energy: 0}};
let need = eco.planUpgraderNeed(templeUpgradeRoom(), {});
assert.strictEqual(need.count, 1, 'temple plans exactly one upgrader');
assert.strictEqual(need.maxWork, 1, 'temple keeper is 1 WORK');

let body = eco.build('upgrader', {room: templeUpgradeRoom(), energyAmount: 2300, level: 7, spareIncome: 50});
assert.deepStrictEqual([body.work, body.carry, body.move], [1, 1, 0],
    'temple keeper with a controller container is 0-MOVE (towed)');

pad.container = null;
body = eco.build('upgrader', {room: templeUpgradeRoom(), energyAmount: 2300, level: 7, spareIncome: 50});
assert.strictEqual(body.work, 1);
assert.strictEqual(body.carry, 1);
assert.ok(body.move <= 1, 'with no pad the keeper walks with at most 1 MOVE');

// ---- terminal energy: temple never exports, inbound planner is separate -----
const tt = require('../default/modules/terminal/termTransfers');
const tRoom = {name: 'E1N1', memory: {temple: true}};
const nRoom = {name: 'E2N2', memory: {}};
const tSpare = tt.energySpareAboveFloor(tRoom).spare;
assert.ok(tSpare < 5000, 'temple has no exportable energy');
assert.ok(tt.energySpareAboveFloor(nRoom).spare >= 5000, 'ordinary room keeps its surplus export');

let sent = 0;
const tempTerminal = {
    pos: {roomName: 'E1N1'},
    store: {energy: 60000},
    send() { sent++; return 0; },
};
tRoom.terminal = tempTerminal;
tempTerminal.room = tRoom;
global.Game.rooms = {
    E1N1: tRoom,
    E5N5: {name: 'E5N5', memory: {}, terminal: {store: {getFreeCapacity: () => 100000}}},
};
const refused = tt.executeTransfer(tempTerminal, {from: 'E1N1', to: 'E5N5', resource: 'energy', amount: 20000, kind: 'energy'});
assert.strictEqual(refused, false, 'executeTransfer refuses a temple energy export');
assert.strictEqual(sent, 0, 'no terminal.send from a temple');

Module._load = origLoad;
console.log('temple-harness: ok');
