'use strict';
// Regression test: mixed energy + mineral drops share one
// FIND_DROPPED_RESOURCES find per room per tick, regardless of whether
// droppedEnergy, droppedResources, or room.store() is accessed first.
// Loads the real default/prototypes/prototype.room.js.
const path = require('path');

function def(name, value) { global[name] = value; return value; }

const FIND_DROPPED_RESOURCES = def('FIND_DROPPED_RESOURCES', 'FIND_DROPPED_RESOURCES');
def('FIND_CREEPS', 'FIND_CREEPS');
def('FIND_POWER_CREEPS', 'FIND_POWER_CREEPS');
def('FIND_STRUCTURES', 'FIND_STRUCTURES');
def('FIND_SOURCES', 'FIND_SOURCES');
def('FIND_MINERALS', 'FIND_MINERALS');
def('FIND_DEPOSITS', 'FIND_DEPOSITS');
def('FIND_NUKES', 'FIND_NUKES');
def('FIND_TOMBSTONES', 'FIND_TOMBSTONES');
def('FIND_RUINS', 'FIND_RUINS');
def('FIND_CONSTRUCTION_SITES', 'FIND_CONSTRUCTION_SITES');
def('FIND_MY_SPAWNS', 'FIND_MY_SPAWNS');
def('FIND_HOSTILE_CREEPS', 'FIND_HOSTILE_CREEPS');
def('RESOURCE_ENERGY', 'energy');
def('RESOURCE_BATTERY', 'battery');
def('RESOURCE_POWER', 'power');
def('TERRAIN_MASK_WALL', 1);
def('TERRAIN_MASK_SWAMP', 2);
def('LOOK_STRUCTURES', 'structures');
def('LOOK_CONSTRUCTION_SITES', 'constructionSites');
def('LOOK_CREEPS', 'creeps');
def('TOWER_ENERGY_COST', 10);
def('TOWER_POWER_ATTACK', 600);
def('TOWER_OPTIMAL_RANGE', 5);
def('CREEP_LIFE_TIME', 1500);
def('SPAWN_ENERGY_CAPACITY', 300);
def('STORAGE_CAPACITY', 1000000);
def('NUKE_LAND_TIME', 50000);
def('TOP', 1); def('RIGHT', 2); def('BOTTOM', 3); def('LEFT', 4);
def('EFFECT_COLLAPSE_TIMER', 'collapseTimer');
def('EFFECT_INVULNERABILITY', 'invulnerability');
def('PWR_OPERATE_TOWER', 'operateTower');
def('POWER_INFO', { operateTower: { effect: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0] } });
def('OBSTACLE_OBJECT_TYPES', ['spawn', 'extension', 'tower', 'storage', 'terminal', 'lab', 'factory', 'powerSpawn', 'nuker', 'observer', 'extractor', 'link', 'constructedWall', 'rampart', 'keeperLair', 'invaderCore']);

const STRUCTURES = {
    STRUCTURE_SPAWN: 'spawn', STRUCTURE_EXTENSION: 'extension', STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall', STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_KEEPER_LAIR: 'keeperLair', STRUCTURE_PORTAL: 'portal', STRUCTURE_LINK: 'link',
    STRUCTURE_TOWER: 'tower', STRUCTURE_LAB: 'lab', STRUCTURE_CONTAINER: 'container',
    STRUCTURE_POWER_BANK: 'powerBank', STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_SPAWN: 'powerSpawn', STRUCTURE_EXTRACTOR: 'extractor',
    STRUCTURE_NUKER: 'nuker', STRUCTURE_INVADER_CORE: 'invaderCore',
    STRUCTURE_FACTORY: 'factory', STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal', STRUCTURE_CONTROLLER: 'controller'
};
for (const k in STRUCTURES) def(k, STRUCTURES[k]);

def('MY_USERNAME', 'me');
def('FRIENDLIES', []);
def('HOSTILES', []);
def('THREATS', []);
def('FRIENDLIES_SET', new Set());
def('HOSTILES_SET', new Set());
def('MY_ROOMS', []);
def('MY_ROOM_SET', new Set());
def('INTEL', {});
def('ROOM_REMOTE_TARGETS', {});
def('Memory', { targetRooms: {} });
def('log', { a: function () {}, d: function () {}, e: function () {} });
def('_', {
    sum: function (o) { return Object.values(o || {}).reduce(function (a, b) { return a + b; }, 0); },
    filter: function (a, f) { return (a || []).filter(f); },
    find: function (a, f) { return (a || []).find(f); },
    some: function (a, f) { return (a || []).some(f); },
    includes: function (a, v) { return (a || []).indexOf(v) !== -1; },
    uniq: function (a) { return Array.from(new Set(a || [])); },
    max: function (a, f) { let b = null; for (const v of (a || [])) { if (!b || f(v) > f(b)) b = v; } return b; }
});

global.Game = {
    time: 1000,
    creeps: {},
    rooms: {},
    map: {
        getRoomTerrain: function () { return { get: function () { return 0; } }; },
        describeExits: function () { return {}; },
        getRoomLinearDistance: function () { return 0; }
    },
    cpu: { getUsed: function () { return 0; }, limit: 20, tickLimit: 500 }
};

global.Room = class Room {
    constructor(name) { this.name = name; }
    find() { return []; }
    lookForAt() { return []; }
    lookForAtArea() { return []; }
};
global.RoomPosition = class RoomPosition {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    getRangeTo(other) {
        const t = other && other.pos ? other.pos : other;
        if (!t || typeof t.x !== 'number') return Infinity;
        return Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y));
    }
};
global.Creep = class Creep {};
global.PowerCreep = class PowerCreep {};
global.OwnedStructure = class OwnedStructure {};

try {
    require(path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js'));
} catch (e) {
    console.error('FAIL loading prototype.room.js: ' + (e && e.stack ? e.stack : e));
    process.exit(2);
}

let failures = 0;
let checks = 0;
function check(cond, msg) {
    checks++;
    if (!cond) { failures++; console.error('FAIL ' + msg); }
    else { console.log('ok - ' + msg); }
}
function makePos(x, y) {
    return {
        x: x, y: y, roomName: 'W1N1',
        getRangeTo: function (other) {
            const t = other && other.pos ? other.pos : other;
            if (!t || typeof t.x !== 'number' || typeof t.y !== 'number') return Infinity;
            return Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y));
        }
    };
}
function makeRoom(opts) {
    const room = new Room('W1N1');
    room.controller = { my: true, level: 8, owner: { username: 'me' } };
    let droppedFinds = 0;
    const pileObjs = (opts.piles || []).map(function (p) {
        return { resourceType: p.resourceType, amount: p.amount, pos: makePos(p.x, p.y) };
    });
    const creepObjs = (opts.creeps || []).map(function (c) {
        return { owner: { username: c.username }, my: false, pos: makePos(c.x, c.y), body: [], ticksToLive: 100 };
    });
    room.find = function (type) {
        if (type === FIND_DROPPED_RESOURCES) { droppedFinds++; return pileObjs.slice(); }
        if (type === global.FIND_CREEPS) return creepObjs.slice();
        if (type === global.FIND_POWER_CREEPS) return [];
        if (type === global.FIND_STRUCTURES) return [];
        return [];
    };
    return { room: room, getFinds: function () { return droppedFinds; } };
}
function hasPile(list, resourceType, amount) {
    return (list || []).some(function (p) { return p.resourceType === resourceType && p.amount === amount; });
}
function freshTick(t) { global.Game.time = t; global.Game.creeps = {}; }

// Case 1: droppedEnergy, then droppedResources -> one find
freshTick(1000);
let ctx = makeRoom({ piles: [
    { resourceType: 'energy', amount: 100, x: 10, y: 10 },
    { resourceType: 'H', amount: 50, x: 20, y: 20 }
], creeps: [] });
let energy = ctx.room.droppedEnergy;
check(hasPile(energy, 'energy', 100) && !hasPile(energy, 'H', 50), 'energy-first: energy list has energy, excludes mineral');
let resources = ctx.room.droppedResources;
check(hasPile(resources, 'H', 50) && !hasPile(resources, 'energy', 100), 'energy-first: mineral list has mineral, excludes energy');
check(ctx.getFinds() === 1, 'energy-first: one FIND_DROPPED_RESOURCES call (got ' + ctx.getFinds() + ')');

// Case 2: reverse order -> one find
freshTick(1000);
ctx = makeRoom({ piles: [
    { resourceType: 'energy', amount: 100, x: 10, y: 10 },
    { resourceType: 'H', amount: 50, x: 20, y: 20 }
], creeps: [] });
resources = ctx.room.droppedResources;
check(hasPile(resources, 'H', 50), 'resources-first: mineral list has mineral');
energy = ctx.room.droppedEnergy;
check(hasPile(energy, 'energy', 100), 'resources-first: energy list has energy');
check(ctx.getFinds() === 1, 'resources-first: one FIND_DROPPED_RESOURCES call (got ' + ctx.getFinds() + ')');

// Case 3: room.store(mineral) before getters -> one find, correct amount
freshTick(1000);
ctx = makeRoom({ piles: [
    { resourceType: 'energy', amount: 100, x: 10, y: 10 },
    { resourceType: 'H', amount: 50, x: 20, y: 20 }
], creeps: [] });
check(ctx.room.store('H') === 50, 'store-before: store(H) === 50');
energy = ctx.room.droppedEnergy;
resources = ctx.room.droppedResources;
check(hasPile(energy, 'energy', 100) && hasPile(resources, 'H', 50), 'store-before: getters correct after store');
check(ctx.getFinds() === 1, 'store-before: one FIND_DROPPED_RESOURCES call (got ' + ctx.getFinds() + ')');

// Case 4: room.store(mineral) between getters -> one find, correct amount
freshTick(1000);
ctx = makeRoom({ piles: [
    { resourceType: 'energy', amount: 100, x: 10, y: 10 },
    { resourceType: 'H', amount: 50, x: 20, y: 20 }
], creeps: [] });
energy = ctx.room.droppedEnergy;
check(ctx.room.store('H') === 50, 'store-between: store(H) === 50');
resources = ctx.room.droppedResources;
energy = ctx.room.droppedEnergy;
check(hasPile(energy, 'energy', 100) && hasPile(resources, 'H', 50), 'store-between: getters correct after store');
check(ctx.getFinds() === 1, 'store-between: one FIND_DROPPED_RESOURCES call (got ' + ctx.getFinds() + ')');

// Case 5: energy within range 3 of keeper/hostile excluded; mineral near hostile kept
freshTick(1000);
ctx = makeRoom({ piles: [
    { resourceType: 'energy', amount: 100, x: 30, y: 30 },
    { resourceType: 'energy', amount: 200, x: 11, y: 10 },
    { resourceType: 'H', amount: 75, x: 11, y: 11 }
], creeps: [
    { username: 'Source Keeper', x: 12, y: 10 },
    { username: 'Enemy', x: 10, y: 12 }
] });
energy = ctx.room.droppedEnergy;
check(hasPile(energy, 'energy', 100), 'hostile-filter: safe energy pile included');
check(!hasPile(energy, 'energy', 200), 'hostile-filter: energy within range 3 of keeper/hostile excluded');
resources = ctx.room.droppedResources;
check(hasPile(resources, 'H', 75), 'hostile-filter: mineral near hostile still in mineral list');
check(ctx.getFinds() === 1, 'hostile-filter: one FIND_DROPPED_RESOURCES call (got ' + ctx.getFinds() + ')');

// Case 6: next tick, fresh room object -> finds again, no stale piles
freshTick(1000);
ctx = makeRoom({ piles: [{ resourceType: 'energy', amount: 100, x: 10, y: 10 }], creeps: [] });
check(ctx.room.droppedEnergy.length === 1, 'next-tick: first room sees pile');
freshTick(1001);
ctx = makeRoom({ piles: [], creeps: [] });
energy = ctx.room.droppedEnergy;
resources = ctx.room.droppedResources;
check(energy.length === 0 && resources.length === 0, 'next-tick: fresh room returns no stale piles');
check(ctx.getFinds() === 1, 'next-tick: fresh room finds again once (got ' + ctx.getFinds() + ')');

if (failures) {
    console.error('FAIL ' + failures + ' of ' + checks + ' checks failed');
    process.exit(1);
}
console.log('PASS dropped-resources-single-find (' + checks + ' checks)');
