'use strict';
/*
 * Regression: alliedInMassRange must not rescan room.structures per creep.
 *
 * Four longbows sharing a room with 200 walls and no allied owners used to
 * iterate room.structures on every call. The per-tick cache scans it once.
 * Also checks that allied structures and creeps still count inside range 3.
 */
const fs = require('fs');
const path = require('path');
const assert = require('assert');

const COMBAT_FILE = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creepCombat.js');

const ROOM_NAME = 'W1N1';
const ME = 'Me';
const ALLY = 'Ally';

const CONSTS = {
    OK: 0,
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    HEAL: 'heal',
    MOVE: 'move',
    WORK: 'work',
    TOWER_ENERGY_COST: 10,
    RESOURCE_ENERGY: 'energy',
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    LOOK_STRUCTURES: 'structure',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_INVADER_CORE: 'invaderCore',
    STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_CONTROLLER: 'controller',
    STRUCTURE_POWER_BANK: 'powerBank',
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
};
Object.assign(globalThis, CONSTS);

class Creep {}
class Structure {}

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

Object.assign(globalThis, {
    Creep,
    Structure,
    RoomPosition,
    FRIENDLIES: [ALLY],
    MY_USERNAME: ME,
    MY_ROOMS: [],
    INTEL: {},
    Memory: {},
    Game: {time: 1000, rooms: {}, flags: {}, creeps: {}},
});

const noop = () => undefined;
const STUBS = {
    pathFormation: {stepInlandOffExit: () => false},
    pathMatrix: {skInShot: () => false, skStepOut: noop},
    pathUtils: {getShibSquadMove: () => null, clearShibSquadMove: noop},
    remoteMining: {remoteIsHeld: () => false, remoteOriginStillHot: () => false},
};
const requireStub = (name) => STUBS[name] || new Proxy({}, {get: () => noop});

function loadModule(file) {
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    new Function('require', 'module', 'exports', src)(requireStub, mod, mod.exports);
    return mod.exports;
}
loadModule(COMBAT_FILE);

// Room whose `structures` getter counts every read, so a per-creep scan shows up.
function makeRoom(structures) {
    const room = {name: ROOM_NAME, creeps: [], myCreeps: [], hostileCreeps: [], structureReads: 0};
    Object.defineProperty(room, 'structures', {
        enumerable: true,
        get() {
            room.structureReads++;
            return structures;
        },
    });
    return room;
}

function makeCreep(room, id, x, y, my = true, owner = undefined) {
    const c = Object.create(Creep.prototype);
    c.id = id;
    c.name = id;
    c.my = my;
    c.owner = owner ? {username: owner} : undefined;
    c.room = room;
    c.pos = new RoomPosition(x, y, room.name);
    c.body = [{type: RANGED_ATTACK, hits: 100}, {type: MOVE, hits: 100}];
    c.memory = {};
    c.hits = 1000;
    c.hitsMax = 1000;
    room.creeps.push(c);
    return c;
}

function makeStructure(x, y, structureType, owner = undefined) {
    return {
        id: `${structureType}-${x}-${y}`,
        structureType,
        my: false,
        owner: owner ? {username: owner} : undefined,
        pos: new RoomPosition(x, y, ROOM_NAME),
    };
}

let passed = 0;
function check(label, fn) {
    fn();
    passed++;
    console.log(`PASS ${label}`);
}

// 200 hostile walls, no allied owners anywhere in the room.
function wallRoom(extra = []) {
    const walls = [];
    for (let i = 0; i < 200; i++) {
        walls.push(makeStructure(i % 50, Math.floor(i / 50), 'constructedWall', 'Enemy'));
    }
    return makeRoom(walls.concat(extra));
}

check('four longbows, no allies: one room scan per tick, all false', () => {
    const room = wallRoom();
    const bows = [
        makeCreep(room, 'bow1', 10, 10),
        makeCreep(room, 'bow2', 20, 20),
        makeCreep(room, 'bow3', 30, 30),
        makeCreep(room, 'bow4', 40, 40),
    ];
    for (const bow of bows) {
        assert.strictEqual(bow.alliedInMassRange(), false);
    }
    assert.strictEqual(room.structureReads, 1, `room.structures read ${room.structureReads} times, expected 1`);

    Game.time += 1;
    assert.strictEqual(bows[0].alliedInMassRange(), false);
    assert.strictEqual(room.structureReads, 2, 'cache should rebuild once on a new tick');
    Game.time -= 1;
});

check('allied structure at range 3 counts', () => {
    const room = wallRoom([makeStructure(13, 10, 'tower', ALLY)]);
    const bow = makeCreep(room, 'bow1', 10, 10);
    assert.strictEqual(bow.alliedInMassRange(), true);
    assert.strictEqual(bow.alliedInMassRange(), true);
    assert.strictEqual(room.structureReads, 1);
});

check('allied structure at range 4 does not count', () => {
    const room = wallRoom([makeStructure(14, 10, 'tower', ALLY)]);
    const bow = makeCreep(room, 'bow1', 10, 10);
    assert.strictEqual(bow.alliedInMassRange(), false);
});

check('allied creep at range 2 counts', () => {
    const room = wallRoom();
    const bow = makeCreep(room, 'bow1', 10, 10);
    makeCreep(room, 'allyHealer', 12, 10, false, ALLY);
    assert.strictEqual(bow.alliedInMassRange(), true);
});

console.log(`rma-ally-cache-regression: ${passed} checks passed`);
