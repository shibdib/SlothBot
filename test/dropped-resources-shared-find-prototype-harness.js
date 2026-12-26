'use strict';
// Regression test for bug-20261225-111431847-3:
// mixed energy + mineral drops must share exactly one
// room.find(FIND_DROPPED_RESOURCES) per tick across droppedEnergy,
// droppedResources and room.store(), in either getter order.
// Loads the real default/prototypes/prototype.room.js (not a copy).
// Fails on the pre-sharing code (each consumer did its own find)
// and passes once all consumers route through droppedRawForTick.
const path = require('path');

let failed = 0;
function check(name, cond) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + name);
    } else {
        console.log('ok ' + name);
    }
}

// Globals required at load time by prototype.room.js.
global.Game = {
    time: 1000,
    creeps: {},
    rooms: {},
    map: {
        getRoomTerrain: () => ({get: () => 0}),
        describeExits: () => ({}),
        getRoomLinearDistance: () => 0,
    },
};
global.Memory = {};
global.RoomPosition = class RoomPosition {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    getRangeTo(other) {
        const p = other && other.pos ? other.pos : other;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
};
global.Room = class Room { constructor(name) { this.name = name; } };
global.Creep = class Creep {};
global.OwnedStructure = class OwnedStructure {};
global.IS_SEASON = false;
global.MY_USERNAME = 'me';
global.FRIENDLIES = [];
global.HOSTILES = [];
global.THREATS = [];
global.FRIENDLIES_SET = new Set();
global.HOSTILES_SET = new Set();
global.OBSTACLE_OBJECT_TYPES = [];
global._ = {
    filter: (list, fn) => (list || []).filter(fn),
    some: (list, fn) => (list || []).some(fn),
    find: (list, fn) => (list || []).find(fn),
    includes: (list, v) => (list || []).indexOf(v) !== -1,
    sum: (list, fn) => (list || []).reduce((a, b) => a + (fn ? fn(b) : b), 0),
    uniq: (list) => Array.from(new Set(list || [])),
    max: (list, fn) => (list || []).reduce((best, v) => (!best || (fn ? fn(v) > fn(best) : v > best) ? v : best), undefined),
};
const FIND_DROPPED_RESOURCES = 'FIND_DROPPED_RESOURCES';
const FIND_CREEPS = 'FIND_CREEPS';
const FIND_POWER_CREEPS = 'FIND_POWER_CREEPS';
global.FIND_DROPPED_RESOURCES = FIND_DROPPED_RESOURCES;
global.FIND_CREEPS = FIND_CREEPS;
global.FIND_POWER_CREEPS = FIND_POWER_CREEPS;
global.FIND_SOURCES = 'FIND_SOURCES';
global.FIND_DEPOSITS = 'FIND_DEPOSITS';
global.FIND_NUKES = 'FIND_NUKES';
global.FIND_MINERALS = 'FIND_MINERALS';
global.FIND_STRUCTURES = 'FIND_STRUCTURES';
global.FIND_CONSTRUCTION_SITES = 'FIND_CONSTRUCTION_SITES';
global.FIND_TOMBSTONES = 'FIND_TOMBSTONES';
global.FIND_RUINS = 'FIND_RUINS';
global.FIND_MY_SPAWNS = 'FIND_MY_SPAWNS';
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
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
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_CONTROLLER = 'controller';
global.TERRAIN_MASK_WALL = 1;
global.TERRAIN_MASK_SWAMP = 2;
global.TOP = 1;
global.RIGHT = 2;
global.BOTTOM = 3;
global.LEFT = 4;
delete global.roomStructuresFromGame;
delete global.roomConstructionSitesFromGame;
delete global.collectRoomBarriers;

require(path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js'));

const RoomCtor = global.Room;

function makePos(x, y) {
    return {
        x: x, y: y, roomName: 'W1N1',
        getRangeTo(other) {
            const p = other && other.pos ? other.pos : other;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        },
    };
}
function makePile(resourceType, amount, x, y) {
    return {resourceType: resourceType, amount: amount, pos: makePos(x, y)};
}
function makeCreep(username, x, y) {
    return {
        owner: {username: username}, my: false, pos: makePos(x, y),
        body: [], store: {}, hasActiveBodyparts: () => false,
    };
}
function makeRoom(name, piles, creeps) {
    const room = new RoomCtor(name);
    room._testPiles = piles || [];
    room._testCreeps = creeps || [];
    room._droppedFinds = 0;
    room.controller = null;
    room.find = function (type) {
        if (type === FIND_DROPPED_RESOURCES) {
            this._droppedFinds++;
            return this._testPiles.slice();
        }
        if (type === FIND_CREEPS) return this._testCreeps.slice();
        if (type === FIND_POWER_CREEPS) return [];
        return [];
    };
    return room;
}
function standardPiles() {
    return [makePile('energy', 100, 10, 10), makePile('H', 50, 11, 10)];
}

// Case 1: droppedEnergy, then droppedResources (fresh room) -> one find.
global.Game.time = 1000;
let room = makeRoom('W1N1', standardPiles(), []);
let energy = room.droppedEnergy;
let resources = room.droppedResources;
check('energy-then-mineral: one FIND_DROPPED_RESOURCES', room._droppedFinds === 1);
check('energy-then-mineral: energy list has safe energy only',
    energy.length === 1 && energy[0].resourceType === 'energy' && energy[0].amount === 100);
check('energy-then-mineral: mineral list has mineral only',
    resources.length === 1 && resources[0].resourceType === 'H' && resources[0].amount === 50);

// Case 2: reverse order (fresh room) -> one find.
global.Game.time++;
room = makeRoom('W1N1', standardPiles(), []);
resources = room.droppedResources;
energy = room.droppedEnergy;
check('mineral-then-energy: one FIND_DROPPED_RESOURCES', room._droppedFinds === 1);
check('mineral-then-energy: energy list has safe energy only',
    energy.length === 1 && energy[0].resourceType === 'energy' && energy[0].amount === 100);
check('mineral-then-energy: mineral list has mineral only',
    resources.length === 1 && resources[0].resourceType === 'H' && resources[0].amount === 50);

// Case 3: room.store(mineral) before and between the getters -> one find.
global.Game.time++;
room = makeRoom('W1N1', standardPiles(), []);
check('store-before: correct mineral amount', room.store('H') === 50);
energy = room.droppedEnergy;
check('store-between: correct mineral amount', room.store('H') === 50);
resources = room.droppedResources;
check('store-before-and-between: one FIND_DROPPED_RESOURCES', room._droppedFinds === 1);
check('store-before-and-between: energy list correct',
    energy.length === 1 && energy[0].amount === 100);
check('store-before-and-between: mineral list correct',
    resources.length === 1 && resources[0].amount === 50);

// Case 3b: store() between getters without a prior store() -> one find.
global.Game.time++;
room = makeRoom('W1N1', standardPiles(), []);
energy = room.droppedEnergy;
check('store-between-only: correct mineral amount', room.store('H') === 50);
resources = room.droppedResources;
check('store-between-only: one FIND_DROPPED_RESOURCES', room._droppedFinds === 1);
check('store-between-only: lists correct',
    energy.length === 1 && resources.length === 1 && resources[0].amount === 50);

// Case 4: energy within range 3 of hostile/keeper excluded; safe energy
// included; mineral near the same hostile still in the mineral list.
global.Game.time++;
room = makeRoom('W1N1', [
    makePile('energy', 100, 10, 10),
    makePile('energy', 200, 20, 20),
    makePile('energy', 300, 30, 31),
    makePile('H', 50, 21, 20),
], [
    makeCreep('Enemy', 20, 22),
    makeCreep('Source Keeper', 30, 30),
]);
energy = room.droppedEnergy;
resources = room.droppedResources;
check('hostile/keeper: one FIND_DROPPED_RESOURCES', room._droppedFinds === 1);
check('hostile/keeper: only safe energy included',
    energy.length === 1 && energy[0].amount === 100);
check('hostile/keeper: mineral near hostile still included',
    resources.length === 1 && resources[0].resourceType === 'H' && resources[0].amount === 50);

// Case 5: next tick, fresh room object -> finds again, no stale piles.
global.Game.time++;
room = makeRoom('W1N1', [], []);
energy = room.droppedEnergy;
resources = room.droppedResources;
check('next-tick fresh room: one FIND_DROPPED_RESOURCES', room._droppedFinds === 1);
check('next-tick fresh room: no stale piles', energy.length === 0 && resources.length === 0);

global.Game.time++;
room = makeRoom('W1N1', [makePile('energy', 7, 5, 5)], []);
energy = room.droppedEnergy;
resources = room.droppedResources;
check('next-tick fresh room: new pile only, one find',
    room._droppedFinds === 1 && energy.length === 1 && energy[0].amount === 7 && resources.length === 0);

if (failed) {
    console.error(failed + ' failure(s)');
    process.exit(1);
}
console.log('PASS dropped-resources-shared-find-prototype-harness');
