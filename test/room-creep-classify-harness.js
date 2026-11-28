'use strict';
/**
 * One-pass hostile/friendly/allied/SK classification matches the previous
 * per-getter filters. Dropped energy / tombstones / ruins keep the same
 * range-3 hostile skip.
 *
 * Run: node test/room-creep-classify-harness.js
 */

require('./screeps-resolve');

const path = require('path');
const Module = require('module');
const origRequire = Module.prototype.require;
const stubs = {
    remoteMining: {},
    planDoc: {getHub: () => null},
    termKeep: {warehouseAmount: () => 0},
    'module.energyGovernor': {batteryUnpackYield: () => 10},
    'module.colonyProfile': {stockpileTarget: () => 100000},
    playerIntel: {noteBoost: () => {}},
};
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global._ = {
    includes: (list, v) => !!(list && list.indexOf(v) !== -1),
    filter: (list, fn) => {
        const out = [];
        for (let i = 0; i < list.length; i++) if (fn(list[i])) out.push(list[i]);
        return out;
    },
    find: (list, fn) => {
        for (let i = 0; i < list.length; i++) if (fn(list[i])) return list[i];
        return undefined;
    },
    round: (n) => Math.round(n),
};
global.Game = {time: 50};
global.FIND_SOURCES = 1;
global.FIND_DEPOSITS = 2;
global.FIND_NUKES = 3;
global.FIND_MINERALS = 4;
global.FIND_STRUCTURES = 5;
global.FIND_DROPPED_RESOURCES = 6;
global.FIND_CREEPS = 7;
global.FIND_POWER_CREEPS = 8;
global.FIND_CONSTRUCTION_SITES = 9;
global.FIND_TOMBSTONES = 10;
global.FIND_RUINS = 11;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.STRUCTURE_CONTROLLER = 'controller';
global.STRUCTURE_KEEPER_LAIR = 'keeperLair';
global.STRUCTURE_POWER_BANK = 'powerBank';
global.STRUCTURE_ROAD = 'road';
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_OBSERVER = 'observer';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_EXTRACTOR = 'extractor';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_INVADER_CORE = 'invaderCore';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_PORTAL = 'portal';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.OBSTACLE_OBJECT_TYPES = [];
global.FRIENDLIES = ['Alice', 'Bob'];
global.FRIENDLIES_SET = new Set(global.FRIENDLIES);
global.HOSTILES = ['Eve'];
global.HOSTILES_SET = new Set(global.HOSTILES);
global.THREATS = ['Eve'];
global.MY_USERNAME = 'Me';
global.Room = function Room(name) { this.name = name; };
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};
global.OwnedStructure = function OwnedStructure() {};

require(path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function creep(over) {
    const username = over.owner;
    return {
        id: over.id,
        my: username === 'Me',
        owner: username ? {username: username} : undefined,
        pos: {x: over.x || 10, y: over.y || 10, getRangeTo(other) {
            const p = other.pos || other;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        }},
    };
}

function naiveHostile(creeps, power) {
    const out = [];
    const isEnemy = (owner) => {
        if (!owner || owner === 'Source Keeper') return false;
        if (FRIENDLIES.indexOf(owner) !== -1 && HOSTILES.indexOf(owner) === -1) return false;
        return true;
    };
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const owner = c.owner && c.owner.username;
        if (!owner || c.my || !isEnemy(owner)) continue;
        out.push(c.id);
    }
    for (let i = 0; i < power.length; i++) {
        const c = power[i];
        const owner = c.owner && c.owner.username;
        if (!owner || c.my) continue;
        if (FRIENDLIES.indexOf(owner) !== -1 && HOSTILES.indexOf(owner) === -1) continue;
        out.push(c.id);
    }
    return out;
}

function naiveFriendly(creeps) {
    const out = [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const owner = c.owner && c.owner.username;
        if ((owner && FRIENDLIES.indexOf(owner) !== -1 || c.my) && (!owner || THREATS.indexOf(owner) === -1)) {
            out.push(c.id);
        }
    }
    return out;
}

function naiveAllied(creeps) {
    const out = [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        const owner = c.owner && c.owner.username;
        if (owner && !c.my && FRIENDLIES.indexOf(owner) !== -1 && THREATS.indexOf(owner) === -1) {
            out.push(c.id);
        }
    }
    return out;
}

function ids(list) {
    return list.map((c) => c.id).join(',');
}

const creeps = [
    creep({id: 'me', owner: 'Me', x: 5, y: 5}),
    creep({id: 'alice', owner: 'Alice', x: 6, y: 6}),
    creep({id: 'eve', owner: 'Eve', x: 20, y: 20}),
    creep({id: 'inv', owner: 'Invader', x: 21, y: 21}),
    creep({id: 'sk', owner: 'Source Keeper', x: 40, y: 40}),
    creep({id: 'stranger', owner: 'Carol', x: 22, y: 22}),
];
const power = [
    creep({id: 'p-eve', owner: 'Eve', x: 25, y: 25}),
    creep({id: 'p-alice', owner: 'Alice', x: 7, y: 7}),
];

const room = new Room('W1N1');
room.find = function (kind) {
    if (kind === FIND_CREEPS) return creeps;
    if (kind === FIND_POWER_CREEPS) return power;
    if (kind === FIND_DROPPED_RESOURCES) {
        return [
            {id: 'e1', resourceType: 'energy', amount: 100, pos: {x: 5, y: 5, getRangeTo(o) {
                const p = o.pos || o;
                return Math.max(Math.abs(5 - p.x), Math.abs(5 - p.y));
            }}},
            {id: 'e2', resourceType: 'energy', amount: 50, pos: {x: 20, y: 20, getRangeTo(o) {
                const p = o.pos || o;
                return Math.max(Math.abs(20 - p.x), Math.abs(20 - p.y));
            }}},
            {id: 'm1', resourceType: 'U', amount: 10, pos: {x: 1, y: 1, getRangeTo() { return 99; }}},
        ];
    }
    if (kind === FIND_TOMBSTONES) {
        return [
            {id: 't1', pos: {x: 5, y: 5, getRangeTo(o) {
                const p = o.pos || o;
                return Math.max(Math.abs(5 - p.x), Math.abs(5 - p.y));
            }}},
            {id: 't2', pos: {x: 20, y: 20, getRangeTo(o) {
                const p = o.pos || o;
                return Math.max(Math.abs(20 - p.x), Math.abs(20 - p.y));
            }}},
        ];
    }
    if (kind === FIND_RUINS) {
        return [
            {id: 'r1', pos: {x: 8, y: 8, getRangeTo(o) {
                const p = o.pos || o;
                return Math.max(Math.abs(8 - p.x), Math.abs(8 - p.y));
            }}},
        ];
    }
    return [];
};

assert(ids(room.hostileCreeps) === naiveHostile(creeps, power).join(','),
    'hostile ids match, got ' + ids(room.hostileCreeps));
assert(ids(room.friendlyCreeps) === naiveFriendly(creeps).join(','),
    'friendly ids match, got ' + ids(room.friendlyCreeps));
assert(ids(room.alliedCreeps) === naiveAllied(creeps).join(','),
    'allied ids match, got ' + ids(room.alliedCreeps));
assert(room.hostileCreeps.some((c) => c.id === 'p-eve'), 'hostile power creep is included');
assert(!room.hostileCreeps.some((c) => c.id === 'p-alice'), 'friendly power creep is not hostile');
assert(!room.hostileCreeps.some((c) => c.id === 'sk'), 'Source Keeper is not hostile');
assert(!room.friendlyCreeps.some((c) => c.id === 'p-alice'), 'friendly list is creeps only');
assert(room._skCreeps && room._skCreeps.length === 1 && room._skCreeps[0].id === 'sk',
    'SK list is filled on the same walk');

const energyIds = room.droppedEnergy.map((r) => r.id).join(',');
assert(energyIds === 'e1', 'energy next to Eve is skipped, got ' + energyIds);
const lootIds = room.droppedResources.map((r) => r.id).join(',');
assert(lootIds === 'm1', 'non-energy drops still listed, got ' + lootIds);
const tombIds = room.tombstones.map((r) => r.id).join(',');
assert(tombIds === 't1', 'tomb next to Eve is skipped, got ' + tombIds);
const ruinIds = room.ruins.map((r) => r.id).join(',');
assert(ruinIds === 'r1', 'ruin away from hostiles is kept, got ' + ruinIds);

const peaceful = new Room('W2N2');
const onlyMine = [creep({id: 'me2', owner: 'Me', x: 10, y: 10})];
peaceful.find = function (kind) {
    if (kind === FIND_CREEPS) return onlyMine;
    if (kind === FIND_POWER_CREEPS) return [];
    if (kind === FIND_DROPPED_RESOURCES) {
        return [{id: 'pe', resourceType: 'energy', amount: 20, pos: {x: 10, y: 10, getRangeTo() { return 0; }}}];
    }
    if (kind === FIND_TOMBSTONES) return [{id: 'pt', pos: {x: 1, y: 1, getRangeTo() { return 0; }}}];
    if (kind === FIND_RUINS) return [{id: 'pr', pos: {x: 2, y: 2, getRangeTo() { return 0; }}}];
    return [];
};
assert(ids(peaceful.hostileCreeps) === '', 'empty hostiles in a peaceful room');
assert(peaceful.droppedEnergy.map((r) => r.id).join(',') === 'pe', 'peaceful dropped energy is unfiltered');
assert(peaceful.tombstones.map((r) => r.id).join(',') === 'pt', 'peaceful tombs are unfiltered');

if (failed) {
    console.error('room-creep-classify-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('room-creep-classify-harness: all assertions passed');
