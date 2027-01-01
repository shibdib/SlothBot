'use strict';

// Regression harness: intel collection on an unowned SK/highway room with
// _intelSkipHeavy set must not issue a FIND_STRUCTURES scan against the room.
// Loads the real default/prototypes/prototype.room.js into a vm context with
// the standard Screeps constants preloaded.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const STANDARD_CONSTANTS = {
    FIND_STRUCTURES: 107,
    LOOK_STRUCTURES: 'structure',
    CREEP_LIFE_TIME: 1500,
    EFFECT_COLLAPSE_TIMER: 1,
    EFFECT_INVULNERABILITY: 2,
    STRUCTURE_ROAD: 'road',
    STRUCTURE_WALL: 'constructedWall',
    STRUCTURE_RAMPART: 'rampart',
    STRUCTURE_SPAWN: 'spawn',
    STRUCTURE_EXTENSION: 'extension',
    STRUCTURE_LINK: 'link',
    STRUCTURE_STORAGE: 'storage',
    STRUCTURE_TOWER: 'tower',
    STRUCTURE_OBSERVER: 'observer',
    STRUCTURE_POWER_SPAWN: 'powerSpawn',
    STRUCTURE_EXTRACTOR: 'extractor',
    STRUCTURE_LAB: 'lab',
    STRUCTURE_TERMINAL: 'terminal',
    STRUCTURE_CONTAINER: 'container',
    STRUCTURE_NUKER: 'nuker',
    STRUCTURE_FACTORY: 'factory',
    STRUCTURE_KEEPER_LAIR: 'keeperLair',
    STRUCTURE_PORTAL: 'portal',
    STRUCTURE_POWER_BANK: 'powerBank',
    STRUCTURE_INVADER_CORE: 'invaderCore',
};

const PROTOTYPE_PATH = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js');

function buildContext(structures) {
    const findCalls = [];
    const context = {
        console,
        require: () => ({}),
        module: {exports: {}},
        Memory: {},
        Game: {time: 100},
        Room: function Room() {},
        global: null,
        RoomPosition: function RoomPosition() {},
    };
    Object.assign(context, STANDARD_CONSTANTS);
    context.global = context;
    context.roomStructuresFromGame = () => structures;
    context.global.roomStructuresFromGame = context.roomStructuresFromGame;

    const room = Object.create(context.Room.prototype);
    room.name = 'E1S1';
    room.controller = undefined;
    room.sources = [];
    room.memory = {};
    room._intelSkipHeavy = true;
    const nativeFind = function (type, opts) {
        findCalls.push({type, opts});
        return structures;
    };
    room.find = nativeFind;
    room.__nativeFind = nativeFind;

    const src = fs.readFileSync(PROTOTYPE_PATH, 'utf8');
    vm.createContext(context);
    vm.runInContext(src, context, {filename: PROTOTYPE_PATH});
    return {context, room, findCalls};
}

function tests() {
    const results = [];
    const invaderCore = {structureType: 'invaderCore', level: 0, effects: []};
    const powerBank = {
        structureType: 'powerBank',
        power: 2000,
        hits: 100000,
        ticksToDecay: 4000,
        pos: {x: 10, y: 10, countOpenTerrainAround: () => 3},
    };

    results.push(['collectInvaderCoreIntel issues no FIND_STRUCTURES scan with _intelSkipHeavy', () => {
        const {context, room, findCalls} = buildContext([invaderCore]);
        const roomIntel = {};
        context.collectInvaderCoreIntel(room, roomIntel);
        assert.strictEqual(findCalls.length, 0, 'room.find was called ' + findCalls.length + ' time(s)');
        assert.strictEqual(roomIntel.invaderCore, 100 + 1500);
    }]);

    results.push(['collectPowerBankIntel issues no FIND_STRUCTURES scan with _intelSkipHeavy', () => {
        const {context, room, findCalls} = buildContext([powerBank]);
        const roomIntel = {};
        const changed = context.collectPowerBankIntel(room, roomIntel);
        assert.strictEqual(changed, true);
        assert.strictEqual(findCalls.length, 0, 'room.find was called ' + findCalls.length + ' time(s)');
        assert.strictEqual(roomIntel.powerAmount, 2000);
        assert.strictEqual(roomIntel.powerX, 10);
    }]);

    return results;
}

let failed = 0;
for (const [name, fn] of tests()) {
    try {
        fn();
        console.log('ok - ' + name);
    } catch (err) {
        failed++;
        console.log('not ok - ' + name + ': ' + err.message);
    }
}
if (failed) {
    process.exitCode = 1;
} else {
    console.log('all intel skip-heavy structure tests passed');
}
