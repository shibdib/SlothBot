'use strict';

// Regression: mixed energy + mineral drops in one room must share a single
// FIND_DROPPED_RESOURCES call per tick, whatever order the getters are read in.
// Loads the real default/prototypes/prototype.room.js (not a copy of its logic).

const vm = require('vm');
const fs = require('fs');
const path = require('path');

const SRC_FILE = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js');
const SRC = fs.readFileSync(SRC_FILE, 'utf8');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

class FakePos {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }

    getRangeTo(o) {
        const p = o.pos || o;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
}

class FakeRoom {
    constructor(name) {
        this.name = name;
        this.controller = null;
        this.dropped = [];
        this.creeps = [];
        this.findCalls = 0;
    }

    find(type) {
        if (type === 'find:DROPPED_RESOURCES') {
            this.findCalls++;
            return this.dropped.slice();
        }
        if (type === 'find:CREEPS') return this.creeps;
        return [];
    }
}

const STRUCTS = [
    'NUKER', 'TOWER', 'SPAWN', 'EXTENSION', 'STORAGE', 'TERMINAL', 'FACTORY',
    'CONTAINER', 'LAB', 'LINK', 'POWER_SPAWN', 'ROAD', 'WALL', 'RAMPART',
    'KEEPER_LAIR', 'PORTAL', 'POWER_BANK', 'OBSERVER', 'EXTRACTOR',
    'INVADER_CORE', 'CONTROLLER',
];
const FINDS = [
    'DROPPED_RESOURCES', 'CREEPS', 'POWER_CREEPS', 'STRUCTURES', 'SOURCES',
    'MINERALS', 'MY_SPAWNS', 'DEPOSITS', 'NUKES', 'TOMBSTONES', 'RUINS',
    'CONSTRUCTION_SITES',
];

const game = {
    time: 100,
    cpu: {getUsed: () => 0, limit: 20, tickLimit: 500},
    creeps: {},
    map: {},
};

const ctx = {console, Game: game, Room: FakeRoom, RoomPosition: FakePos};
ctx.global = ctx;
for (const s of STRUCTS) ctx['STRUCTURE_' + s] = 'structure:' + s.toLowerCase();
for (const f of FINDS) ctx['FIND_' + f] = 'find:' + f;
ctx.RESOURCE_ENERGY = 'energy';
ctx.RESOURCE_BATTERY = 'battery';
ctx.TERRAIN_MASK_WALL = 1;
ctx.TERRAIN_MASK_SWAMP = 2;
ctx.OBSTACLE_OBJECT_TYPES = [];
ctx.FRIENDLIES = [];
ctx.MY_USERNAME = 'me';
ctx.OwnedStructure = class {};
ctx._ = {
    filter: (a, f) => (a || []).filter(f),
    find: (a, f) => (a || []).find(f),
    sum: (a) => (a || []).reduce((x, y) => x + y, 0),
    round: (v) => Math.round(v),
    uniq: (a) => Array.from(new Set(a || [])),
    max: (a, f) => {
        let best = null;
        for (const v of (a || [])) if (!best || f(v) > f(best)) best = v;
        return best;
    },
};
vm.createContext(ctx);
vm.runInContext(SRC, ctx, {filename: SRC_FILE});

function pile(resourceType, amount, x, y) {
    return {resourceType, amount, pos: new FakePos(x, y, 'W1N1')};
}

function creep(owner, x, y) {
    return {owner: {username: owner}, my: false, pos: new FakePos(x, y, 'W1N1'), store: {}, body: []};
}

// Energy 500 at (20,20) sits 2 from the keeper at (20,22): excluded.
// Energy 400 at (40,40) is safe: included.
// Mineral U 300 at (30,30) sits 1 from the hostile at (30,31): still listed.
function standardPiles() {
    return [
        pile('energy', 500, 20, 20),
        pile('energy', 400, 40, 40),
        pile('U', 300, 30, 30),
    ];
}

function standardCreeps() {
    return [
        creep('Source Keeper', 20, 22),
        creep('Enemy', 30, 31),
    ];
}

function freshRoom(name) {
    const room = new FakeRoom(name || 'W1N1');
    room.dropped = standardPiles();
    room.creeps = standardCreeps();
    return room;
}

// Case 1: energy then resources, fresh room.
{
    const room = freshRoom();
    const energy = room.droppedEnergy;
    const minerals = room.droppedResources;
    check(room.findCalls === 1, 'energy then resources: one FIND_DROPPED_RESOURCES call');
    check(energy.length === 1 && energy[0].amount === 400,
        'energy list excludes pile near keeper and keeps safe pile');
    check(minerals.length === 1 && minerals[0].resourceType === 'U',
        'mineral list still includes mineral near hostile');
}

// Case 2: resources then energy, fresh room.
{
    const room = freshRoom();
    const minerals = room.droppedResources;
    const energy = room.droppedEnergy;
    check(room.findCalls === 1, 'resources then energy: one FIND_DROPPED_RESOURCES call');
    check(energy.length === 1 && energy[0].amount === 400,
        'reverse order: energy list unchanged');
    check(minerals.length === 1 && minerals[0].resourceType === 'U',
        'reverse order: mineral list unchanged');
}

// Case 3: store() before and between the getters.
{
    const room = freshRoom();
    const mineralBefore = room.store('U');
    room.droppedEnergy;
    room.droppedResources;
    check(room.findCalls === 1 && mineralBefore === 300,
        'store(mineral) before getters: one call, amount 300');
}
{
    const room = freshRoom();
    room.droppedEnergy;
    const mineralBetween = room.store('U');
    room.droppedResources;
    check(room.findCalls === 1 && mineralBetween === 300,
        'store(mineral) between getters: one call, amount 300');
}

// Case 4: next tick, fresh room object, no stale piles.
{
    const before = freshRoom();
    before.droppedEnergy;
    check(before.findCalls === 1, 'tick 100: one call');

    game.time = 101;
    const next = new FakeRoom('W1N1');
    next.dropped = [pile('energy', 400, 40, 40)];
    next.creeps = [];
    const energy = next.droppedEnergy;
    check(next.findCalls === 1, 'tick 101: fresh room finds again');
    check(energy.length === 1 && energy[0].amount === 400,
        'tick 101: no stale piles returned');
    game.time = 100;
}

if (failed) {
    console.error(failed + ' check(s) failed');
    process.exitCode = 1;
} else {
    console.log('All dropped-resources shared-find checks passed');
}
