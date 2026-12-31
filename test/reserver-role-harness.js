'use strict';
/*
 * Behavioral harness: role.reserver.
 * Loads the real default/roles/role.reserver.js and drives one reserver creep
 * through its decisions:
 *  - adjacent to an unowned controller: reserves, signs once, marks stationary
 *  - a foreign (non-friendly) reservation is attacked, not reserved
 *  - a friendly reservation makes the reserver recycle
 *  - an owned controller makes the reserver recycle
 *  - no destination: recycle
 *  - remote economy suspended: recycle before doing anything else
 *  - outside the destination with no miner there: holds (bounded), then travels
 *  - outside the destination with a miner there: travels toward the destination
 *  - in the destination but not in place: walks to a free stand beside the controller
 *  - adjacent for >80 ticks while our reservation stays 0: recycles
 * Run: node -r ./test/screeps-resolve.js test/reserver-role-harness.js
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

class Pos {
    constructor(x, y, roomName) { this.x = x; this.y = y; this.roomName = roomName; }
    getRangeTo(o) {
        const p = o && o.pos ? o.pos : o;
        if (!p || (p.roomName && p.roomName !== this.roomName)) return Infinity;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }
    isNearTo(o) { return this.getRangeTo(o) <= 1; }
    isEqualTo(o) { const p = o && o.pos ? o.pos : o; return !!p && p.x === this.x && p.y === this.y; }
    checkForCreep() { return null; }
    checkForObstacleStructure() { return false; }
}
global.RoomPosition = Pos;

global.MY_USERNAME = 'me';
global.FRIENDLIES = ['ally'];
global.INTEL = {};
global.ROOM_REMOTE_TARGETS = {};
global.RESERVE_ROOM_SIGNS = ['sig'];
global._ = Object.assign({sample: (a) => a && a[0]}, global._ || {});
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};

const calls = {travel: []};
const stubs = {
    'tools.profiler': {registerClass() {}, registerFN: (fn) => fn},
    remoteMining: {
        getMiningRouteRooms: () => [],
        controllerReserveSlots: () => 1,
        civilianShouldFlee: () => false,
        remoteEconomySuspended: (dest) => dest === 'W9N9',
    },
    pathRoute: {
        travelRouteHops(creep, dest) { calls.travel.push(dest); },
    },
    spawnCounts: {
        getCreepCount: (a, role, dest) => (minerRooms.has(dest) ? 1 : 0),
    },
};
const minerRooms = new Set();

const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const RoleReserver = require(path.join(__dirname, '..', 'default', 'roles', 'role.reserver.js'));

function makeController(opts) {
    const o = opts || {};
    return {
        id: 'ctrl1',
        pos: new Pos(20, 20, 'W2N1'),
        owner: o.owner,
        reservation: o.reservation,
    };
}

function makeCreep(opts) {
    const o = opts || {};
    const roomName = o.roomName || 'W2N1';
    const controller = o.controller === undefined ? makeController() : o.controller;
    const room = {
        name: roomName,
        controller: roomName === 'W2N1' ? controller : undefined,
    };
    const creep = {
        name: 'res1',
        id: 'res1',
        my: true,
        room,
        pos: new Pos(o.x == null ? 21 : o.x, o.y == null ? 20 : o.y, roomName),
        memory: Object.assign({role: 'reserver', colony: 'W1N1', destination: 'W2N1'}, o.memory || {}),
        fatigue: 0,
        ticksToLive: 1000,
        calls: [],
        reserveController() { this.calls.push('reserve'); return o.reserveResult == null ? 0 : o.reserveResult; },
        attackController() { this.calls.push('attack'); return 0; },
        signController() { this.calls.push('sign'); return 0; },
        recycleCreep() { this.calls.push('recycle'); },
        fleeHome() { this.calls.push('flee'); },
        idleFor() { this.calls.push('idle'); },
        shibMove(target, opts2) { this.calls.push('move'); this.lastMove = {target, opts: opts2}; },
        skSafety() { this.calls.push('sk'); return false; },
    };
    return {creep, controller, room};
}

let failed = 0;
let passed = 0;
function test(name, fn) {
    global.Game = {
        time: 1001,
        creeps: {},
        rooms: {},
        getObjectById: () => null,
        map: {getRoomTerrain: () => ({get: () => 0})},
        cpu: {getUsed: () => 0},
    };
    calls.travel.length = 0;
    minerRooms.clear();
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.message));
    }
}

test('adjacent reserver reserves an unowned controller, signs once, and marks itself stationary', () => {
    const {creep} = makeCreep({memory: {inPlace: true}});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['reserve', 'sign']);
    assert.strictEqual(creep.memory.signed, true);
    assert.strictEqual(creep.memory.other.stationary, true);
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['reserve', 'sign', 'reserve'], 'signs only once');
});

test('a foreign reservation is attacked instead of reserved', () => {
    const {creep} = makeCreep({memory: {inPlace: true}, controller: makeController({reservation: {username: 'enemy', ticksToEnd: 1000}})});
    new RoleReserver(creep);
    assert.ok(creep.calls.includes('attack'), 'attackController called');
    assert.ok(!creep.calls.includes('reserve'), 'reserveController not called');
});

test('a friendly reservation makes the reserver recycle', () => {
    const {creep} = makeCreep({memory: {inPlace: true}, controller: makeController({reservation: {username: 'ally', ticksToEnd: 1000}})});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['recycle']);
});

test('an owned controller makes the reserver recycle', () => {
    const {creep} = makeCreep({memory: {inPlace: true}, controller: makeController({owner: {username: 'enemy'}})});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['recycle']);
});

test('a reserver with no destination recycles', () => {
    const {creep} = makeCreep({memory: {destination: undefined}});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['recycle']);
});

test('a reserver whose remote economy is suspended recycles', () => {
    const {creep} = makeCreep({roomName: 'W1N1', memory: {destination: 'W9N9'}});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['recycle']);
    assert.strictEqual(calls.travel.length, 0);
});

test('outside the destination with no miner there, the reserver holds, then travels after the hold cap', () => {
    const {creep} = makeCreep({roomName: 'W1N1', x: 10, y: 10});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['idle'], 'holds while the remote has no miner');
    assert.strictEqual(calls.travel.length, 0);
    Game.time += 149;
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['idle', 'idle'], 'still holding just before the cap');
    Game.time += 1;
    new RoleReserver(creep);
    assert.deepStrictEqual(calls.travel, ['W2N1'], 'travels once the hold cap passes');
});

test('outside the destination with a miner there, the reserver travels to the destination', () => {
    minerRooms.add('W2N1');
    const {creep} = makeCreep({roomName: 'W1N1', x: 10, y: 10});
    new RoleReserver(creep);
    assert.deepStrictEqual(calls.travel, ['W2N1']);
    assert.ok(!creep.calls.includes('idle'));
});

test('in the destination but not beside the controller, the reserver walks to a stand next to it', () => {
    const {creep, controller} = makeCreep({x: 30, y: 30});
    new RoleReserver(creep);
    assert.deepStrictEqual(creep.calls, ['move']);
    const t = creep.lastMove.target;
    assert.ok(t.getRangeTo(controller) <= 1, 'stand is beside the controller');
    assert.strictEqual(creep.lastMove.opts.range, 0);
    assert.strictEqual(creep.memory.controllerId, 'ctrl1');
});

test('arriving beside the controller marks the reserver in place', () => {
    const {creep} = makeCreep({x: 21, y: 21});
    new RoleReserver(creep);
    assert.strictEqual(creep.memory.inPlace, true);
    assert.deepStrictEqual(creep.calls, []);
});

test('adjacent for more than 80 ticks while our reservation stays 0: the reserver recycles', () => {
    const {creep} = makeCreep({memory: {inPlace: true}, controller: makeController({reservation: {username: 'me', ticksToEnd: 0}})});
    new RoleReserver(creep);
    assert.ok(!creep.calls.includes('recycle'), 'does not recycle on the first zero tick');
    Game.time += 81;
    creep.memory.inPlace = true;
    new RoleReserver(creep);
    assert.ok(creep.calls.includes('recycle'), 'recycles after 80 ticks of a reservation that never lands');
});

if (failed) {
    console.log(failed + ' failed');
    process.exitCode = 1;
} else {
    console.log('all ' + passed + ' reserver checks passed');
}
