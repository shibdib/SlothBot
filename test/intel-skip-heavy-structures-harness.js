'use strict';

// Regression harness: intel collection on an unowned SK/highway room with
// _intelSkipHeavy set must not issue a FIND_STRUCTURES scan against the room.
// Loads the real default/prototypes/prototype.room.js into a vm context with
// the standard Screeps constants preloaded.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
// Fills any standard Screeps global not listed below into every vm context.
require('./screeps-globals');

// The gate has no lodash package. These follow lodash 3 (the Screeps `_`) for
// every helper cacheRoomIntel calls.
const lodashMock = {
    max: (list, fn) => {
        let best = -Infinity;
        let bestScore = -Infinity;
        for (const value of Object.values(list || {})) {
            const score = fn ? fn(value) : value;
            if (score > bestScore) {
                best = value;
                bestScore = score;
            }
        }
        return best;
    },
    sum: (list) => Object.values(list || {}).reduce((total, value) => total + value, 0),
    uniq: (list) => Array.from(new Set(list || [])),
};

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
    FIND_EXIT_TOP: 1,
    FIND_EXIT_RIGHT: 3,
    FIND_EXIT_BOTTOM: 5,
    FIND_EXIT_LEFT: 7,
    FIND_EXIT: 10,
    FIND_CREEPS: 101,
    FIND_MY_CREEPS: 102,
    FIND_HOSTILE_CREEPS: 103,
    FIND_SOURCES: 104,
    FIND_SOURCES_ACTIVE: 105,
    FIND_DROPPED_RESOURCES: 106,
    FIND_MY_STRUCTURES: 108,
    FIND_HOSTILE_STRUCTURES: 109,
    FIND_FLAGS: 110,
    FIND_CONSTRUCTION_SITES: 111,
    FIND_MY_CONSTRUCTION_SITES: 112,
    FIND_HOSTILE_CONSTRUCTION_SITES: 113,
    FIND_MINERALS: 114,
    FIND_NUKES: 115,
    FIND_TOMBSTONES: 116,
    FIND_POWER_CREEPS: 117,
    FIND_MY_POWER_CREEPS: 118,
    FIND_HOSTILE_POWER_CREEPS: 119,
    FIND_RUINS: 120,
    FIND_DEPOSITS: 121,
    LOOK_CREEPS: 'creep',
    LOOK_ENERGY: 'energy',
    LOOK_RESOURCES: 'resource',
    LOOK_SOURCES: 'source',
    LOOK_MINERALS: 'mineral',
    LOOK_FLAGS: 'flag',
    LOOK_SITES: 'constructionSite',
    LOOK_POWER_CREEPS: 'powerCreep',
    LOOK_DEPOSITS: 'deposit',
    LOOK_TOMBSTONES: 'tombstone',
    LOOK_RUINS: 'ruin',
    LOOK_TERRAIN: 'terrain',
    RESOURCE_ENERGY: 'energy',
    RESOURCE_POWER: 'power',
    RESOURCE_HYDROGEN: 'H',
    RESOURCE_OXYGEN: 'O',
    RESOURCE_UTRIUM: 'U',
    RESOURCE_LEMERGIUM: 'L',
    RESOURCE_KEANIUM: 'K',
    RESOURCE_ZYNTHIUM: 'Z',
    RESOURCE_CATALYST: 'X',
    RESOURCE_GHODIUM: 'G',
    MOVE: 'move',
    WORK: 'work',
    CARRY: 'carry',
    ATTACK: 'attack',
    RANGED_ATTACK: 'ranged_attack',
    TOUGH: 'tough',
    HEAL: 'heal',
    CLAIM: 'claim',
    OK: 0,
    ERR_NOT_OWNER: -1,
    ERR_NO_PATH: -2,
    ERR_NAME_EXISTS: -3,
    ERR_BUSY: -4,
    ERR_NOT_FOUND: -5,
    ERR_NOT_ENOUGH_RESOURCES: -6,
    ERR_INVALID_TARGET: -7,
    ERR_FULL: -8,
    ERR_NOT_IN_RANGE: -9,
    ERR_INVALID_ARGS: -10,
    ERR_TIRED: -11,
    ERR_NO_BODYPART: -12,
    ERR_RCL_NOT_ENOUGH: -14,
    ERR_GCL_NOT_ENOUGH: -15,
    TERRAIN_MASK_WALL: 1,
    TERRAIN_MASK_SWAMP: 2,
    CREEP_CLAIM_LIFE_TIME: 500,
    CREEP_CORPSE_TIME: 5,
    CREEP_SPAWN_TIME: 3,
    SPAWN_ENERGY_CAPACITY: 300,
    HARVEST_POWER: 2,
    BUILD_POWER: 5,
    REPAIR_POWER: 100,
    DISMANTLE_POWER: 50,
    UPGRADE_CONTROLLER_POWER: 1,
    RANGED_ATTACK_POWER: 10,
    RANGED_HEAL_POWER: 4,
    HEAL_POWER: 12,
    CARRY_CAPACITY: 50,
    CONTROLLER_DOWNGRADE: [0, 20000, 50000, 100000, 200000, 200000, 200000, 200000, 200000],
    RAMPART_HITS_MAX: [0, 0, 10000, 100000, 300000, 1000000, 3000000, 10000000, 30000000],
    OBSTACLE_OBJECT_TYPES: ['spawn', 'extension', 'constructedWall', 'rampart', 'keeperLair', 'portal', 'link', 'tower', 'lab', 'extractor', 'nuker', 'factory', 'powerSpawn', 'observer', 'terminal', 'storage', 'invaderCore'],
    EFFECT_PICKUP: 3,
    EFFECT_EXPAND: 4,
    EFFECT_REGENERATION: 5,
};

const PROTOTYPE_PATH = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.room.js');

function buildContext(structures) {
    const findCalls = [];
    const context = {
        console,
        _: lodashMock,
        require: () => ({}),
        module: {exports: {}},
        Memory: {},
        Game: {
            time: 100,
            structures: {},
            creeps: {},
            powerCreeps: {},
            flags: {},
            spawns: {},
            constructionSites: {},
            map: {describeExits: () => ({})},
            gcl: {level: 1},
            cpu: {bucket: 10000, limit: 20, getUsed: () => 0},
        },
        Room: function Room() {},
        global: null,
        RoomPosition: function RoomPosition(x, y, roomName) {
            this.x = x;
            this.y = y;
            this.roomName = roomName;
        },
        INTEL: {},
        MY_USERNAME: 'test',
        PathFinder: {search: () => ({path: [], incomplete: true, cost: 0})},
    };
    context.RoomPosition.prototype.getRangeTo = function (other) {
        if (!other) return 999;
        const dx = Math.abs(this.x - other.x);
        const dy = Math.abs(this.y - other.y);
        return Math.max(dx, dy);
    };
    context.RoomPosition.prototype.isNearTo = function (other) {
        return !!other && this.getRangeTo(other) <= 1;
    };
    context.RoomPosition.prototype.isEqualTo = function (other) {
        return !!other && this.x === other.x && this.y === other.y;
    };
    Object.assign(context, STANDARD_CONSTANTS);
    context.global = context;

    const room = Object.create(context.Room.prototype);
    room.name = 'E1S1';
    room.controller = undefined;
    room.sources = [];
    room.memory = {};
    room._intelSkipHeavy = true;
    room.creeps = [];
    room.myCreeps = [];
    room.hostileCreeps = [];
    room.powerCreeps = [];
    room.myPowerCreeps = [];
    room.hostilePowerCreeps = [];
    room.constructionSites = [];
    room.myConstructionSites = [];
    room.hostileConstructionSites = [];
    room.minerals = [];
    room.deposits = [];
    room.tombstones = [];
    room.ruins = [];
    room.flags = [];
    room.droppedResources = [];
    room.nukes = [];
    room.lookForAt = () => [];
    room.lookForAtArea = () => [];
    room.findAtArea = () => [];
    room.getTerrainAt = () => 0;
    for (let i = 0; i < structures.length; i++) {
        const s = structures[i];
        if (s) {
            s.room = room;
            if (!s.id) s.id = 'structure' + i;
            // Like the engine, Game.structures holds only our own structures.
            if (s.my) context.Game.structures[s.id] = s;
            if (s.pos && !s.pos.roomName) s.pos.roomName = room.name;
        }
    }
    const nativeFind = function (type, opts) {
        findCalls.push({type, opts});
        let found = [];
        if (type === STANDARD_CONSTANTS.FIND_STRUCTURES) {
            found = structures;
        } else if (type === STANDARD_CONSTANTS.FIND_MY_STRUCTURES) {
            found = structures.filter(s => s.my === true);
        } else if (type === STANDARD_CONSTANTS.FIND_HOSTILE_STRUCTURES) {
            // Unowned structures (roads, containers) have no `my` property.
            found = structures.filter(s => s.my === false);
        }
        const filter = opts && opts.filter;
        if (!filter) return found;
        if (typeof filter === 'function') return found.filter(filter);
        return found.filter(s => Object.keys(filter).every(key => s[key] === filter[key]));
    };
    room.find = nativeFind;
    room.__nativeFind = nativeFind;
    // Mimic the real shared helper: it scans the room with an unfiltered
    // FIND_STRUCTURES. Skip-heavy intel must not call it (or room.find
    // with FIND_STRUCTURES at all); it asks for hostile structures instead.
    // This makes the regression test fail on dev, where the skip-heavy
    // path goes through _structuresOfType -> roomStructuresFromGame.
    const roomStructuresFromGameStub = function (r) {
        const targetRoom = r || room;
        if (targetRoom && typeof targetRoom.find === 'function') {
            targetRoom.find(STANDARD_CONSTANTS.FIND_STRUCTURES);
        }
        return structures;
    };
    context.roomStructuresFromGame = roomStructuresFromGameStub;
    context.global.roomStructuresFromGame = roomStructuresFromGameStub;

    const src = fs.readFileSync(PROTOTYPE_PATH, 'utf8');
    vm.createContext(context);
    vm.runInContext(src, context, {filename: PROTOTYPE_PATH});
    context.roomStructuresFromGame = roomStructuresFromGameStub;
    context.global.roomStructuresFromGame = roomStructuresFromGameStub;
    return {context, room, findCalls};
}

// Invader cores and power banks are not in Game.structures (our own only), so
// hostile-structure finds are expected. A FIND_STRUCTURES scan is not.
function assertNoStructureScan(findCalls) {
    const scans = findCalls.filter(c => c.type === STANDARD_CONSTANTS.FIND_STRUCTURES);
    assert.strictEqual(scans.length, 0, 'FIND_STRUCTURES called ' + scans.length + ' time(s)');
}

function tests() {
    const results = [];
    const invaderCore = {structureType: 'invaderCore', my: false, level: 0, effects: []};
    const powerBank = {
        structureType: 'powerBank',
        my: false,
        power: 2000,
        hits: 100000,
        ticksToDecay: 4000,
        pos: {x: 10, y: 10, countOpenTerrainAround: () => 3},
    };

    results.push(['collectInvaderCoreIntel issues no FIND_STRUCTURES scan with _intelSkipHeavy', () => {
        const {context, room, findCalls} = buildContext([invaderCore]);
        const roomIntel = {};
        context.collectInvaderCoreIntel(room, roomIntel);
        assertNoStructureScan(findCalls);
        assert.strictEqual(roomIntel.invaderCore, 100 + 1500);
    }]);

    results.push(['collectPowerBankIntel issues no FIND_STRUCTURES scan with _intelSkipHeavy', () => {
        const {context, room, findCalls} = buildContext([powerBank]);
        const roomIntel = {};
        const changed = context.collectPowerBankIntel(room, roomIntel);
        assert.strictEqual(changed, true);
        assertNoStructureScan(findCalls);
        assert.strictEqual(roomIntel.powerAmount, 2000);
        assert.strictEqual(roomIntel.powerX, 10);
    }]);

    results.push(['findStructuresOfType on skip-heavy room issues no FIND_STRUCTURES scan', () => {
        const core = {structureType: 'invaderCore', my: false, level: 1, effects: [], id: 'core-find'};
        const bank = {structureType: 'powerBank', my: false, power: 500, hits: 1, ticksToDecay: 10, id: 'bank-find', pos: {x: 1, y: 2, countOpenTerrainAround: () => 1}};
        const {context, room, findCalls} = buildContext([core, bank]);
        assert.strictEqual(typeof context.findStructuresOfType, 'function');
        const found = context.findStructuresOfType(room, 'invaderCore');
        assert.strictEqual(found.length, 1);
        assert.strictEqual(found[0], core);
        const structCalls = findCalls.filter(c => c.type === STANDARD_CONSTANTS.FIND_STRUCTURES);
        assert.strictEqual(structCalls.length, 0, 'FIND_STRUCTURES was called ' + structCalls.length + ' time(s)');
        const unfiltered = structCalls.filter(c => !(c.opts && c.opts.filter));
        assert.strictEqual(unfiltered.length, 0);
    }]);

    results.push(['cacheRoomIntel on unowned SK/highway with _intelSkipHeavy issues no unfiltered FIND_STRUCTURES', () => {
        const core = {structureType: 'invaderCore', my: false, level: 0, effects: [], id: 'core-cache'};
        const destination = {room: 'E11S11', shard: 'shard3'};
        const portal = {structureType: 'portal', destination, ticksToDecay: 500, id: 'portal-cache'};
        const {context, room, findCalls} = buildContext([core, portal]);
        context._intelSkipHeavy = true;
        const roomIntel = {};
        context.INTEL[room.name] = roomIntel;
        room.cacheRoomIntel();
        const unfiltered = findCalls.filter(c => c.type === STANDARD_CONSTANTS.FIND_STRUCTURES && !(c.opts && c.opts.filter));
        assert.strictEqual(unfiltered.length, 0, 'unfiltered FIND_STRUCTURES called ' + unfiltered.length + ' time(s)');
        assert.strictEqual(roomIntel.microUpdate, 100);
        assert.strictEqual(roomIntel.invaderCore, 100 + 1500);
        assert.strictEqual(roomIntel.portal, JSON.stringify({destination, until: 600}));
    }]);

    results.push(['cacheRoomIntel on SK room with _intelSkipHeavy looks up towers without a FIND_STRUCTURES scan', () => {
        const lair = {structureType: 'keeperLair', my: false, id: 'lair-cache', pos: {x: 20, y: 21}};
        const {context, room, findCalls} = buildContext([lair]);
        context._intelSkipHeavy = true;
        Object.defineProperty(room, 'mineral', {value: undefined, configurable: true});
        // SK rooms have sources; a room without any is a highway (portal lookup).
        room.sources = [{id: 'source-sk', pos: {x: 5, y: 6}}];
        const roomIntel = {};
        context.INTEL[room.name] = roomIntel;
        room.cacheRoomIntel();
        assertNoStructureScan(findCalls);
        assert.strictEqual(room._structures, undefined);
        assert.strictEqual(roomIntel.sources, 1);
        assert.strictEqual(roomIntel.skDangerPoints.length, 2);
        assert.strictEqual(roomIntel.sk, true);
        assert.strictEqual(roomIntel.towers, undefined);
        assert.strictEqual(roomIntel.microUpdate, 100);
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
        console.log(err.stack);
    }
}
if (failed) {
    process.exitCode = 1;
} else {
    console.log('all intel skip-heavy structure tests passed');
}
