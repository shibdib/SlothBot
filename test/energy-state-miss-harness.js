/*
 * energyState miss path: FIND_MY_SPAWNS instead of a full structure walk,
 * and one warehouseBag for energy + batteries.
 * Run: node test/energy-state-miss-harness.js
 */

'use strict';

require('./screeps-resolve');

const path = require('path');
const Module = require('module');
const origRequire = Module.prototype.require;

let bagCalls = 0;
const bags = Object.create(null);

const stubs = {
    remoteMining: {},
    planDoc: {getHub: function () { return null; }},
    termKeep: {
        warehouseAmount: function (room, resource) {
            const bag = this.warehouseBag(room);
            return (bag && bag[resource]) || 0;
        },
        warehouseBag: function (room) {
            bagCalls++;
            return bags[room.name] || {};
        },
    },
    'module.energyGovernor': {batteryUnpackYield: function () { return 10; }},
    'module.colonyProfile': {stockpileTarget: function () { return 100000; }},
    playerIntel: {noteBoost: function () {}},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global._ = {
    find: function (list, fn) {
        const arr = list || [];
        for (let i = 0; i < arr.length; i++) if (fn(arr[i])) return arr[i];
        return undefined;
    },
    filter: function (list, fn) {
        const out = [];
        const arr = list || [];
        for (let i = 0; i < arr.length; i++) if (fn(arr[i])) out.push(arr[i]);
        return out;
    },
    includes: function (list, v) { return !!(list && list.indexOf(v) !== -1); },
    round: function (n) { return Math.round(n); },
};
global.Game = {time: 50};
global.FIND_MY_SPAWNS = 112;
global.FIND_STRUCTURES = 107;
global.FIND_CREEPS = 108;
global.FIND_POWER_CREEPS = 109;
global.FIND_DROPPED_RESOURCES = 106;
global.FIND_SOURCES = 100;
global.FIND_MINERALS = 110;
global.FIND_DEPOSITS = 111;
global.FIND_NUKES = 113;
global.FIND_CONSTRUCTION_SITES = 114;
global.FIND_TOMBSTONES = 115;
global.FIND_RUINS = 116;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.SPAWN_ENERGY_CAPACITY = 300;
global.STORAGE_CAPACITY = 1000000;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_KEEPER_LAIR = 'keeperLair';
global.STRUCTURE_PORTAL = 'portal';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_POWER_BANK = 'powerBank';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_EXTRACTOR = 'extractor';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_INVADER_CORE = 'invaderCore';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_CONTROLLER = 'controller';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.OBSTACLE_OBJECT_TYPES = [];
global.FRIENDLIES = [];
global.HOSTILES = [];
global.THREATS = [];
global.MY_USERNAME = 'Me';
global.constructionCost = function () { return 0; };
global.OwnedStructure = function OwnedStructure() {};
global.Room = function Room(name) { this.name = name; };
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};

let roomMySpawnsCalls = 0;
global.roomMySpawns = function () {
    roomMySpawnsCalls++;
    return [];
};

require(path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function naiveState(energy, battery, target, yieldPer) {
    const total = energy + Math.floor(battery * yieldPer);
    if (total > target * 1.5) return 3;
    if (total >= target) return 2;
    if (total > target * 0.5) return 1;
    return 0;
}

function makeRoom(name, opts) {
    const spawn = {id: name + '-sp', structureType: 'spawn', my: true};
    const room = new Room(name);
    room.controller = {my: true, level: 8, progress: 0, progressTotal: 1};
    room.storage = {store: {energy: opts.energy || 0, battery: opts.battery || 0}};
    room.terminal = null;
    room.energyAvailable = 12900;
    room.energyCapacityAvailable = 12900;
    let findCalls = 0;
    room.find = function (kind) {
        if (kind === FIND_MY_SPAWNS) {
            findCalls++;
            return opts.noSpawn ? [] : [spawn];
        }
        return [];
    };
    room._findCalls = function () { return findCalls; };
    return room;
}

bags.W1 = {energy: 200000, battery: 0};
const W1 = makeRoom('W1', {energy: 200000, battery: 0});
bagCalls = 0;
roomMySpawnsCalls = 0;
assert(W1.energyState === naiveState(200000, 0, 100000, 10), '200k energy is state 3');
assert(W1._findCalls() === 1, 'miss uses FIND_MY_SPAWNS once (got ' + W1._findCalls() + ')');
assert(roomMySpawnsCalls === 0, 'miss does not walk all structures via roomMySpawns');
assert(bagCalls === 1, 'energy + batteries share one warehouseBag (got ' + bagCalls + ')');

bagCalls = 0;
assert(W1.energyState === 3, 'same-tick energyState is cached');
assert(W1._findCalls() === 1, 'same-tick hit does not find again');
assert(bagCalls === 0, 'same-tick hit does not rebuild the bag');

Game.time = 51;
bagCalls = 0;
assert(W1.energyState === 3, 'TTL hit still returns 3');
assert(W1._findCalls() === 2, 'TTL hit still checks spawn existence (got ' + W1._findCalls() + ')');
assert(bagCalls === 0, 'TTL hit does not rebuild the bag');
assert(roomMySpawnsCalls === 0, 'TTL hit does not call roomMySpawns');

bags.W2 = {energy: 40000, battery: 1000};
const W2 = makeRoom('W2', {energy: 40000, battery: 1000});
Game.time = 200;
bagCalls = 0;
const expected = naiveState(40000, 1000, 100000, 10);
assert(W2.energyState === expected, 'battery-padded wealth matches, got ' + W2.energyState + ' expected ' + expected);
assert(expected === 0, '40k + 10k battery is below half of 100k');
assert(bagCalls === 1, 'battery+energy still one bag (got ' + bagCalls + ')');

const W3 = makeRoom('W3', {noSpawn: true, energy: 200000});
bags.W3 = {energy: 200000};
Game.time = 300;
assert(W3.energyState === 2, 'no spawn is state 2 even with a full warehouse');
assert(W3._findCalls() === 1, 'no-spawn path uses FIND_MY_SPAWNS');

Game.time = 301;
assert(W3.energyState === 2, 'no spawn is still 2 the next tick');
assert(W3._findCalls() === 2, 'spawn absence is rechecked every tick');

if (failed) {
    process.exit(1);
}
console.log('energy-state-miss-harness: PASS');
process.exit(0);
