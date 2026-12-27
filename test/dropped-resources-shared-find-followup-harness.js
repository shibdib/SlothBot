'use strict';

// The previous pass shipped the shared-find change without a regression harness,
// so the gate could not prove the getter-order and store() interactions.
// This harness loads the real prototype rather than copying its getter logic.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.join(__dirname, '..');
const SOURCE = path.join(ROOT, 'default', 'prototypes', 'prototype.room.js');
const MINERAL = 'H';

const sandbox = {
    console,
    Room: function Room() {},
    RoomPosition: function RoomPosition(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    },
    Creep: function Creep() {},
    OwnedStructure: function OwnedStructure() {},
    Game: {time: 1000, creeps: {}, rooms: {}},
    Memory: {},
    INTEL: {},
    MY_USERNAME: 'me',
    MY_ROOMS: [],
    FRIENDLIES: [],
    HOSTILES: [],
    THREATS: [],
    OBSTACLE_OBJECT_TYPES: [],
    FIND_CREEPS: 1,
    FIND_POWER_CREEPS: 2,
    FIND_STRUCTURES: 3,
    FIND_DROPPED_RESOURCES: 4,
    RESOURCE_ENERGY: 'energy',
    RESOURCE_BATTERY: 'battery',
    _: {
        filter: (list, fn) => (list || []).filter(fn),
        find: (list, fn) => (list || []).find(fn),
        sum: (list) => Object.values(list || {}).reduce((a, b) => a + b, 0),
        round: (value) => Math.round(value),
        uniq: (list) => Array.from(new Set(list || [])),
    },
};

[
    'SPAWN', 'EXTENSION', 'ROAD', 'WALL', 'RAMPART', 'KEEPER_LAIR',
    'PORTAL', 'LINK', 'TOWER', 'LAB', 'CONTAINER', 'POWER_BANK',
    'OBSERVER', 'POWER_SPAWN', 'EXTRACTOR', 'NUKER', 'INVADER_CORE',
    'FACTORY', 'STORAGE', 'TERMINAL', 'CONTROLLER',
].forEach((name) => {
    sandbox['STRUCTURE_' + name] = name;
});

sandbox.global = sandbox;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(SOURCE, 'utf8'), sandbox, {filename: SOURCE});

const Room = sandbox.Room;
const Game = sandbox.Game;

function position(x, y) {
    return {
        x,
        y,
        getRangeTo(other) {
            const p = other && other.pos ? other.pos : other;
            return Math.max(Math.abs(x - p.x), Math.abs(y - p.y));
        },
    };
}

function creep(username, x, y) {
    return {
        owner: {username},
        my: false,
        pos: position(x, y),
        body: [],
    };
}

function makeDrops() {
    return [
        {id: 'safe-energy', resourceType: 'energy', amount: 10, pos: position(5, 5)},
        {id: 'hostile-energy', resourceType: 'energy', amount: 20, pos: position(22, 20)},
        {id: 'keeper-energy', resourceType: 'energy', amount: 30, pos: position(30, 32)},
        {id: 'mineral', resourceType: MINERAL, amount: 7, pos: position(22, 21)},
    ];
}

function makeCreeps() {
    return [
        creep('enemy', 20, 20),
        creep('Source Keeper', 30, 30),
    ];
}

function makeRoom(piles = makeDrops(), visibleCreeps = makeCreeps()) {
    const room = Object.create(Room.prototype);
    room.name = 'W0N0';
    room.controller = null;
    room._creeps = visibleCreeps;
    room._powerCreeps = [];
    room._myCreeps = [];
    room._structures = [];
    room._structures_ts = Game.time;
    room.droppedFinds = 0;

    room.find = function (type) {
        if (type === sandbox.FIND_DROPPED_RESOURCES) {
            room.droppedFinds++;
            return piles.slice();
        }
        if (type === sandbox.FIND_CREEPS) return visibleCreeps;
        if (type === sandbox.FIND_POWER_CREEPS) return [];
        if (type === sandbox.FIND_STRUCTURES) return [];
        throw new Error('Unexpected room.find type: ' + type);
    };
    return room;
}

function ids(list) {
    return Array.from(list, (item) => item.id);
}

function assertOneFind(room, label) {
    assert.strictEqual(room.droppedFinds, 1, label + ' should share one dropped-resources find');
}

function assertLists(energy, minerals) {
    // Both dangerous energy piles are excluded; the nearby mineral remains.
    assert.deepStrictEqual(ids(energy), ['safe-energy']);
    assert.deepStrictEqual(ids(minerals), ['mineral']);
}

{
    const room = makeRoom();
    const energy = room.droppedEnergy;
    const minerals = room.droppedResources;
    assertOneFind(room, 'droppedEnergy then droppedResources');
    assertLists(energy, minerals);
}

{
    const room = makeRoom();
    const minerals = room.droppedResources;
    const energy = room.droppedEnergy;
    assertOneFind(room, 'droppedResources then droppedEnergy');
    assertLists(energy, minerals);
}

{
    const room = makeRoom();
    assert.strictEqual(room.store(MINERAL), 7);
    const energy = room.droppedEnergy;
    assert.strictEqual(room.store(MINERAL), 7);
    const minerals = room.droppedResources;
    assertOneFind(room, 'store() before and between getters');
    assertLists(energy, minerals);
}

{
    Game.time++;
    const room = makeRoom([], []);
    const energy = room.droppedEnergy;
    const minerals = room.droppedResources;
    assertOneFind(room, 'fresh room on the next tick');
    assert.deepStrictEqual(ids(energy), [], 'next tick returned stale energy piles');
    assert.deepStrictEqual(ids(minerals), [], 'next tick returned stale mineral piles');
}

console.log('dropped-resources-shared-find-followup-harness: ok');
