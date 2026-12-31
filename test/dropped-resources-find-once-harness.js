'use strict';
// Regression: mixed energy + mineral drops must share one FIND_DROPPED_RESOURCES
// per room per tick. Loads the real default/prototypes/prototype.room.js.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const PROTO = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js');
const code = fs.readFileSync(PROTO, 'utf8');

const FIND_CREEPS = 'FIND_CREEPS';
const FIND_DROPPED_RESOURCES = 'FIND_DROPPED_RESOURCES';

const CONSTANTS = {
    RESOURCE_ENERGY: 'energy',
    FIND_CREEPS,
    FIND_POWER_CREEPS: 'FIND_POWER_CREEPS',
    FIND_STRUCTURES: 'FIND_STRUCTURES',
    FIND_DROPPED_RESOURCES,
    FIND_SOURCES: 'FIND_SOURCES',
    FIND_MINERALS: 'FIND_MINERALS',
    FIND_DEPOSITS: 'FIND_DEPOSITS',
    FIND_NUKES: 'FIND_NUKES',
    FIND_TOMBSTONES: 'FIND_TOMBSTONES',
    FIND_RUINS: 'FIND_RUINS',
    FIND_MY_SPAWNS: 'FIND_MY_SPAWNS',
    FIND_CONSTRUCTION_SITES: 'FIND_CONSTRUCTION_SITES',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_PORTAL: 'portal',
    STRUCTURE_LINK: 'link',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_POWER_BANK: 'powerBank',
    STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_EXTRACTOR: 'extractor',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_INVADER_CORE: 'invaderCore',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_CONTROLLER: 'controller',
};

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }

    getRangeTo(target) {
        const p = target.pos || target;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
}

function Room() {}
function Creep() {}
function OwnedStructure() {}

const Game = {
    time: 1000,
    cpu: {getUsed: () => 0, limit: 20, tickLimit: 500},
    creeps: {},
    rooms: {},
    map: {},
};

const sandbox = Object.assign({}, CONSTANTS, {
    Room, Creep, OwnedStructure, RoomPosition, Game,
    Memory: {}, INTEL: {},
});
sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(code, sandbox, {filename: PROTO});

// Plain outer-realm array so assertions do not trip on cross-realm prototypes.
function amounts(list) {
    return Array.from(list, p => p.amount);
}

function types(list) {
    return Array.from(list, p => p.resourceType);
}

function pile(resourceType, amount, x, y, roomName) {
    return {resourceType, amount, pos: new RoomPosition(x, y, roomName)};
}

function creep(owner, x, y, roomName) {
    return {owner: {username: owner}, my: false, pos: new RoomPosition(x, y, roomName)};
}

function makeRoom(name, piles, creeps) {
    const room = Object.create(Room.prototype);
    const counter = {dropped: 0};
    room.name = name;
    room.controller = null;
    room._myCreeps = [];
    room.find = function (type) {
        if (type === FIND_DROPPED_RESOURCES) {
            counter.dropped++;
            return piles;
        }
        if (type === FIND_CREEPS) return creeps;
        return [];
    };
    return {room, counter};
}

const ROOM = 'W1N1';

// Keeper at (12,10), hostile at (40,40).
// Energy (10,10): range 2 of keeper -> excluded.
// Energy (38,40): range 2 of hostile -> excluded.
// Energy (20,20): safe -> included.
// Mineral U (39,40): near hostile, still in the non-energy list.
function scenario() {
    const keeper = creep('Source Keeper', 12, 10, ROOM);
    const hostile = creep('Enemy', 40, 40, ROOM);
    const piles = [
        pile('energy', 500, 10, 10, ROOM),
        pile('energy', 400, 38, 40, ROOM),
        pile('energy', 800, 20, 20, ROOM),
        pile('U', 300, 39, 40, ROOM),
    ];
    return makeRoom(ROOM, piles, [keeper, hostile]);
}

const tests = [];
function test(name, fn) {
    tests.push({name, fn});
}

test('droppedEnergy then droppedResources: one FIND_DROPPED_RESOURCES', () => {
    const {room, counter} = scenario();
    const energy = room.droppedEnergy;
    const all = room.droppedResources;
    assert.strictEqual(counter.dropped, 1);
    assert.deepStrictEqual(amounts(energy), [800]);
    assert.deepStrictEqual(types(all), ['U']);
});

test('droppedResources then droppedEnergy: one FIND_DROPPED_RESOURCES', () => {
    const {room, counter} = scenario();
    room.droppedResources;
    room.droppedEnergy;
    assert.strictEqual(counter.dropped, 1);
});

test('store(mineral) before and between getters: still one find, correct amount', () => {
    const {room, counter} = scenario();
    assert.strictEqual(room.store('U'), 300);
    room.droppedEnergy;
    assert.strictEqual(room.store('U'), 300);
    room.droppedResources;
    assert.strictEqual(room.store('U', false), 300);
    assert.strictEqual(counter.dropped, 1);
});

test('energy list excludes piles within range 3 of keeper or hostile, keeps safe ones', () => {
    const {room} = scenario();
    assert.deepStrictEqual(amounts(room.droppedEnergy), [800]);
});

test('mineral near hostile is still in the mineral list', () => {
    const {room} = scenario();
    assert.deepStrictEqual(types(room.droppedResources), ['U']);
});

test('next tick with fresh room object: finds again, no stale piles', () => {
    scenario();
    Game.time += 1;
    const {room, counter} = makeRoom(ROOM, [], []);
    assert.strictEqual(Array.from(room.droppedEnergy).length, 0);
    assert.strictEqual(Array.from(room.droppedResources).length, 0);
    assert.strictEqual(counter.dropped, 1);
});

let failed = 0;
for (const t of tests) {
    Game.time = 1000;
    try {
        t.fn();
        console.log('PASS ' + t.name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + t.name + ' - ' + e.message);
    }
}
if (failed) process.exitCode = 1;
console.log(failed ? failed + ' failed' : 'all passed');

// ---------------------------------------------------------------------------
// Consolidated duplicate harnesses (SB-300 audit). Each original file is kept
// verbatim under test/fixtures/consolidated/ (not a gate entry itself) and run
// here as its own node process from test/, exactly as the gate ran it before,
// so every original assertion still gates.
// ---------------------------------------------------------------------------
(function runConsolidatedHarnesses() {
    const __cPath = require('path');
    const __cSpawn = require('child_process').spawnSync;
    const __cNames = ["dropped-resources-shared-find-followup-harness.js","dropped-resources-shared-find-prototype-harness.js","dropped-resources-shared-find-regression-harness.js","dropped-resources-single-find-harness.js"];
    const __cPreload = __cPath.join(__dirname, 'screeps-resolve.js');
    const __cArgs = require('fs').existsSync(__cPreload) ? ['-r', __cPreload] : [];
    let __cFailed = 0;
    for (const __cName of __cNames) {
        const __cFile = __cPath.join(__dirname, 'fixtures', 'consolidated', __cName);
        const __cRunner = __cPath.join(__dirname, 'fixtures', 'consolidated', 'run-as-test.js');
        const __cRes = __cSpawn(process.execPath, __cArgs.concat([__cRunner, __cFile, __cName]), {
            cwd: __cPath.join(__dirname, '..'), encoding: 'utf8', timeout: 55000,
        });
        const __cOut = String(__cRes.stdout || '') + String(__cRes.stderr || '');
        if (__cOut.trim()) console.log(__cOut.replace(/\s+$/, ''));
        if (__cRes.status === 0 && !__cRes.error) {
            console.log('PASS consolidated ' + __cName);
        } else {
            __cFailed++;
            console.log('FAIL consolidated ' + __cName + ' (status ' + __cRes.status + (__cRes.error ? ', ' + __cRes.error.message : '') + ')');
        }
    }
    if (__cFailed) process.exitCode = 1;
    else console.log('consolidated harnesses ok (' + __cNames.length + ')');
})();
