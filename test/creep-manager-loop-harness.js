'use strict';
/*
 * Behavioral harness: the colony creepManager loop (default/main.colony.js).
 * Loads the real Colony class and calls creepManager with stubbed collaborators:
 *  - assignTowsForRoom runs once per distinct room the colony's creeps stand in,
 *    before any creep role runs, and a throwing tow assignment does not stop roles
 *  - every creep gets minionController, in sortCreepsForMovement order
 *  - a creep that throws is handed to creepFault and later creeps still run
 *  - a creep parked by creepFault is skipped
 *  - creepFault.prune runs on ticks where Game.time % 50 === 17
 *  - vacateSpawnExits runs after all roles
 * Run: node -r ./test/screeps-resolve.js test/creep-manager-loop-harness.js
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

function ScreepsStub() {}
for (const n of ['RawMemory', 'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke',
    'OwnedStructure', 'PowerCreep', 'Resource', 'RoomObject', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'Tombstone', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad', 'StructureSpawn',
    'StructureStorage', 'StructureTerminal', 'StructureTower', 'StructureWall']) {
    if (global[n] == null) global[n] = ScreepsStub;
}
global.PathFinder = global.PathFinder || {CostMatrix: ScreepsStub, search() { return {path: [], ops: 0}; }};
if (typeof global.Room !== 'function') global.Room = function Room() {};
if (!global.Room.Terrain) global.Room.Terrain = ScreepsStub;
if (typeof global.RoomPosition !== 'function') global.RoomPosition = function RoomPosition(x, y, r) { this.x = x; this.y = y; this.roomName = r; };
global.log = {a() {}, e() {}, w() {}, d() {}, i() {}};
global.Memory = {};

const events = [];
const towRooms = [];
let towThrows = false;
const parkedNames = new Set();
const faults = [];
let pruned = 0;
let reversed = false;

const stubs = {
    pathTraffic: {
        sortCreepsForMovement: (creeps) => reversed ? creeps.slice().reverse() : creeps.slice(),
        vacateSpawnExits: (room) => { events.push('vacate:' + room.name); },
    },
    pathTow: {
        assignTowsForRoom: (room) => {
            towRooms.push(room.name);
            events.push('tow:' + room.name);
            if (towThrows) throw new Error('tow boom');
        },
    },
    'module.creepFault': {
        parked: (name) => parkedNames.has(name),
        noteOk: (name) => { events.push('ok:' + name); },
        prune: () => { pruned++; },
        handleCreepFault: (creep, e) => { faults.push({name: creep.name, message: e && e.message}); },
    },
};
const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

global.Game = {time: 1000, rooms: {}, creeps: {}, cpu: {getUsed: () => 0}};
const Colony = require(path.join(__dirname, '..', 'default', 'main.colony.js'));

function creep(name, roomName, throws) {
    return {
        name,
        pos: {x: 10, y: 10, roomName},
        memory: {},
        throws,
    };
}

function colony(creeps) {
    const c = Object.create(Colony.prototype);
    c.room = {name: 'W1N1'};
    c.creeps = creeps;
    c.minionController = function (m) {
        events.push('role:' + m.name);
        if (m.throws) throw new Error('role boom ' + m.name);
    };
    return c;
}

function reset(time) {
    events.length = 0;
    towRooms.length = 0;
    faults.length = 0;
    parkedNames.clear();
    pruned = 0;
    towThrows = false;
    reversed = false;
    Game.time = time || 1000;
    Game.creeps = {};
    Game.rooms = {W1N1: {name: 'W1N1'}, W2N1: {name: 'W2N1'}};
}

let failed = 0;
let passed = 0;
function test(name, fn) {
    reset();
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.stack || e));
    }
}

test('tows are assigned once per distinct creep room, before any role runs', () => {
    const c = colony([creep('a', 'W1N1'), creep('b', 'W1N1'), creep('c', 'W2N1')]);
    c.creepManager();
    assert.deepStrictEqual(towRooms, ['W1N1', 'W2N1']);
    const firstRole = events.findIndex(e => e.startsWith('role:'));
    const lastTow = events.map(e => e.startsWith('tow:')).lastIndexOf(true);
    assert.ok(lastTow < firstRole, 'tow assignment precedes roles: ' + events.join(','));
});

test('a creep room that is not visible gets no tow assignment', () => {
    const c = colony([creep('a', 'W3N3')]);
    c.creepManager();
    assert.deepStrictEqual(towRooms, []);
    assert.ok(events.includes('role:a'), 'role still runs');
});

test('a throwing tow assignment is logged and does not stop creep roles', () => {
    towThrows = true;
    const c = colony([creep('a', 'W1N1'), creep('b', 'W1N1')]);
    c.creepManager();
    assert.ok(events.includes('role:a') && events.includes('role:b'));
});

test('every creep runs its role in sortCreepsForMovement order', () => {
    reversed = true;
    const c = colony([creep('a', 'W1N1'), creep('b', 'W1N1'), creep('c', 'W1N1')]);
    c.creepManager();
    assert.deepStrictEqual(events.filter(e => e.startsWith('role:')), ['role:c', 'role:b', 'role:a']);
    assert.deepStrictEqual(events.filter(e => e.startsWith('ok:')), ['ok:c', 'ok:b', 'ok:a']);
});

test('a creep whose role throws is reported to creepFault and later creeps still run', () => {
    const c = colony([creep('a', 'W1N1'), creep('bad', 'W1N1', true), creep('c', 'W1N1')]);
    c.creepManager();
    assert.deepStrictEqual(events.filter(e => e.startsWith('role:')), ['role:a', 'role:bad', 'role:c']);
    assert.deepStrictEqual(faults, [{name: 'bad', message: 'role boom bad'}]);
    assert.ok(!events.includes('ok:bad'), 'a throwing creep is not marked ok');
    assert.ok(events.includes('ok:c'));
});

test('a creep parked by creepFault is skipped', () => {
    parkedNames.add('b');
    const c = colony([creep('a', 'W1N1'), creep('b', 'W1N1'), creep('c', 'W1N1')]);
    c.creepManager();
    assert.deepStrictEqual(events.filter(e => e.startsWith('role:')), ['role:a', 'role:c']);
});

test('creepFault.prune runs on ticks where time % 50 === 17 and not otherwise', () => {
    reset(1017);
    colony([creep('a', 'W1N1')]).creepManager();
    assert.strictEqual(pruned, 1);
    reset(1018);
    colony([creep('a', 'W1N1')]).creepManager();
    assert.strictEqual(pruned, 0);
});

test('vacateSpawnExits runs for the colony room after every role', () => {
    const c = colony([creep('a', 'W1N1'), creep('b', 'W2N1')]);
    c.creepManager();
    assert.strictEqual(events[events.length - 1], 'vacate:W1N1', events.join(','));
});

if (failed) {
    console.log(failed + ' failed');
    process.exitCode = 1;
} else {
    console.log('all ' + passed + ' creepManager checks passed');
}
