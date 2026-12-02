/*
 * Lab reaction cutoffs and staging maps are built once per Game.time.
 * Same inputs return the same numbers; MY_ROOMS / warehouseAmount are not
 * re-walked for a second call in the same tick.
 * Run: node test/lab-tick-memo-harness.js
 */

'use strict';

require('./screeps-resolve');

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

let warehouseCalls = 0;
const stock = Object.create(null);

function warehouseAmount(room, resource) {
    warehouseCalls++;
    if (!room || !resource) return 0;
    const bag = stock[room.name];
    return (bag && bag[resource]) || 0;
}

const termKeep = {
    warehouseBag: () => ({}),
    warehouseEmpireBag: () => ({}),
    warehouseEmpireAmount: () => 0,
    warehouseAmount,
    isCombatT3Boost: (resource) => resource === 'XLHO2' || resource === 'XGHO2',
    combatWorkingStock: (resource) => (resource === 'XLHO2' ? 4000 : 0),
    getOperationalProtectAmount: () => 0,
    getRoomKeepAmount: () => 0,
};

const siegeReserve = {
    HOLD_TICKS: 3000,
    HEAL_WAVE: 2000,
    activeStagingRoom: () => 'W1',
    combatPriorityActive: () => false,
    combatLeadList: () => ['XLHO2'],
    keepAmount: () => 0,
};

const stubs = {
    'tools.profiler': {registerClass() {}},
    termKeep,
    siegeReserve,
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.CREEP_LIFE_TIME = 1500;
global.RESOURCE_CATALYZED_LEMERGIUM_ALKALIDE = 'XLHO2';
global.RESOURCE_CATALYZED_GHODIUM_ALKALIDE = 'XGHO2';
global.BOOST_AMOUNT = function () { return 5000; };
global.WORKING_STOCK = 6000;
global.Memory = {};
global.Game = {time: 1000, rooms: {}};
global.MY_ROOMS = ['W1', 'W2', 'W3'];
global.log = {a() {}, e() {}, i() {}, w() {}, d() {}};
global.roomLink = (n) => n;

let roomReads = 0;
function cookRoom(name, labs) {
    return {
        name,
        terminal: {id: name + '-t'},
        controller: {my: true, level: 8},
        level: 8,
        labs: labs,
        memory: {},
        get mineral() { return {mineralType: 'X'}; },
    };
}

function installRooms() {
    const rooms = {
        W1: cookRoom('W1', [{id: 'l1'}, {id: 'l2'}]),
        W2: cookRoom('W2', [{id: 'l3'}, {id: 'l4'}]),
        W3: cookRoom('W3', []),
    };
    stock.W1 = {XLHO2: 500, XGHO2: 8000};
    Game.rooms = new Proxy(rooms, {
        get(target, prop) {
            if (prop in target) roomReads++;
            return target[prop];
        },
    });
}

installRooms();

const gov = require(path.join(ROOT, 'default/modules/module.reactionGovernor.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

roomReads = 0;
const n1 = gov.countLabRooms();
const readsFirst = roomReads;
const n2 = gov.countLabRooms();
assert(n1 === 2, 'two rooms can cook (got ' + n1 + ')');
assert(n2 === n1, 'countLabRooms is stable within the tick');
assert(roomReads === readsFirst, 'countLabRooms does not re-walk MY_ROOMS the same tick (got ' + roomReads + ' vs ' + readsFirst + ')');

const s1 = gov.setpoint('XLHO2');
const s2 = gov.setpoint('XLHO2');
assert(s1 === s2 && s1 > 0, 'setpoint is stable and positive for combat T3');
assert(gov.setpoint('UH') === 0, 'non-combat setpoint is 0');

warehouseCalls = 0;
const d1 = gov.stagingDeficits();
const stagingCalls = warehouseCalls;
const d2 = gov.stagingDeficits();
assert(d1 === d2, 'stagingDeficits returns the same object the same tick');
assert(d1.XLHO2 === 2000, 'staging heal wave is short (got ' + d1.XLHO2 + ')');
assert(warehouseCalls === stagingCalls, 'stagingDeficits does not re-read warehouses the same tick');

Game.time = 1001;
installRooms();
roomReads = 0;
const n3 = gov.countLabRooms();
assert(n3 === 2, 'next tick still counts two cook rooms');
assert(roomReads > 0, 'next tick rebuilds the lab-room count');

warehouseCalls = 0;
const d3 = gov.stagingDeficits();
assert(d3 !== d2, 'next tick builds a new staging map');
assert(d3.XLHO2 === 2000, 'next tick staging result matches');
assert(warehouseCalls > 0, 'next tick re-reads staging warehouses');

const LabManager = require(path.join(ROOT, 'default/modules/module.labController.js'));
const mgr = new LabManager(Game.rooms.W1);
mgr.room = Game.rooms.W1;

const c1 = mgr.getProductionCutoff('XLHO2');
const c2 = mgr.getProductionCutoff('XLHO2');
assert(c1 === c2 && c1 === s1, 'lab cutoff reuses the governor setpoint (got ' + c1 + ' vs ' + s1 + ')');

let amountCalls = 0;
const prevBoost = global.BOOST_AMOUNT;
global.BOOST_AMOUNT = function () {
    amountCalls++;
    return 5000;
};
const u1 = mgr.getProductionCutoff('UH');
const u2 = mgr.getProductionCutoff('UH');
assert(u1 === u2, 'non-combat cutoff is stable the same tick');
assert(amountCalls === 1, 'BOOST_AMOUNT runs once per room/boost the same tick (got ' + amountCalls + ')');
global.BOOST_AMOUNT = prevBoost;

Game.time = 1002;
amountCalls = 0;
global.BOOST_AMOUNT = function () {
    amountCalls++;
    return 5000;
};
mgr.getProductionCutoff('UH');
assert(amountCalls === 1, 'next tick recomputes the cutoff');
global.BOOST_AMOUNT = prevBoost;

if (failed) {
    process.exit(1);
}
console.log('lab-tick-memo-harness: PASS');
process.exit(0);
