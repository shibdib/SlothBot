'use strict';
/*
 * Behavioral harness: role.siegeDuo.
 * Loads the real default/roles/role.siegeDuo.js and drives siege duo creeps:
 *  - an unpaired attacker and healer for the same destination pair up; the
 *    attacker becomes the leader and the healer copies its operation
 *  - creeps bound for different destinations do not pair
 *  - a paired leader whose partner is not nearby waits to assemble and holds
 *  - a paired leader with its partner nearby and no operation walks toward the destination
 *  - a follower steps onto the leader's previous tile when beside it
 *  - a follower whose leader already hopped this tick does not move again
 *  - a creep whose partner died drops the stale partner and goes solo
 *  - an unpaired creep recycles only after more than 300 solo ticks
 *  - an unpaired creep standing in its destination stages back out
 * Run: node -r ./test/screeps-resolve.js test/siege-duo-role-harness.js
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
}
global.RoomPosition = Pos;
global.log = global.log || {a() {}, e() {}, w() {}, d() {}, i() {}};

const stubs = {
    'tools.profiler': {registerClass() {}, registerFN: (fn) => fn},
    bodyHelpers: {
        creepBodyHas: (creep, part) => (creep.body || []).some(p => (p.type || p) === part),
    },
};
const origLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return origLoad.apply(this, arguments);
};

const RoleSiegeDuo = require(path.join(__dirname, '..', 'default', 'roles', 'role.siegeDuo.js'));

const objects = {};
let seq = 0;
function makeCreep(kind, opts) {
    const o = opts || {};
    const id = kind + (++seq);
    const roomName = o.roomName || 'W1N1';
    const creep = {
        id,
        name: id,
        my: true,
        spawning: false,
        ticksToLive: 1400,
        body: kind === 'atk' ? [{type: 'attack'}, {type: 'move'}] : [{type: 'heal'}, {type: 'move'}],
        room: {name: roomName, level: 8, hostileCreeps: [], hostileStructures: []},
        pos: new Pos(o.x == null ? 25 : o.x, o.y == null ? 25 : o.y, roomName),
        memory: Object.assign({role: 'siegeDuo', destination: 'W5N5', colony: 'W1N1'}, o.memory || {}),
        calls: [],
        hasActiveBodyparts(part) { return this.body.some(p => p.type === part); },
        tryToBoost() { return false; },
        healInRange() { this.calls.push('heal'); },
        recycleCreep() { this.calls.push('recycle'); },
        fleeHome() { this.calls.push('flee'); },
        findDefensivePosition() { this.calls.push('defend'); return true; },
        idleFor() { this.calls.push('idle'); },
        moveToRoomExit(toward) { this.calls.push('exit:' + toward); },
        handleMilitaryCreep() { this.calls.push('military'); return false; },
        handleRenewing() { return false; },
        shibMove(target, opts2) { this.calls.push('move'); this.lastMove = {target, opts: opts2}; },
        denyRoom() { this.calls.push('deny'); },
        strongholdAttack() { this.calls.push('stronghold'); },
        scorchedEarth() { return true; },
    };
    objects[id] = creep;
    Game.creeps[creep.name] = creep;
    return creep;
}

function resetWorld(time) {
    for (const k of Object.keys(objects)) delete objects[k];
    global.world = undefined;
    global.Game = {
        time: time || 1001,
        creeps: {},
        rooms: {},
        map: {describeExits: () => ({}), getRoomTerrain: () => ({get: () => 0}), getRoomLinearDistance: () => 4},
        cpu: {getUsed: () => 0},
        getObjectById: (id) => objects[id] || null,
    };
}

let tickSeq = 0;
let failed = 0;
let passed = 0;
function test(name, fn) {
    resetWorld(1000 + (++tickSeq) * 10);
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + (e && e.message));
    }
}

test('an unpaired attacker and healer for the same destination pair up, attacker leads, healer copies operation', () => {
    const atk = makeCreep('atk', {memory: {operation: 'roomDenial'}});
    const heal = makeCreep('heal', {x: 26});
    new RoleSiegeDuo(atk);
    assert.strictEqual(atk.memory.partner, heal.id, 'attacker paired with healer');
    assert.strictEqual(heal.memory.partner, atk.id, 'healer paired with attacker');
    assert.strictEqual(atk.memory.leader, true, 'attacker is the leader');
    assert.ok(!heal.memory.leader, 'healer is not the leader');
    assert.strictEqual(heal.memory.operation, 'roomDenial', 'operation copied to the healer');
});

test('the healer side can initiate the pairing too', () => {
    const atk = makeCreep('atk');
    const heal = makeCreep('heal', {x: 26});
    new RoleSiegeDuo(heal);
    assert.strictEqual(heal.memory.partner, atk.id);
    assert.strictEqual(atk.memory.leader, true);
});

test('unpaired siege duos bound for different destinations do not pair', () => {
    const atk = makeCreep('atk', {memory: {destination: 'W5N5'}});
    const heal = makeCreep('heal', {x: 26, memory: {destination: 'W6N6'}});
    new RoleSiegeDuo(atk);
    assert.strictEqual(atk.memory.partner, undefined);
    assert.strictEqual(heal.memory.partner, undefined);
    assert.ok(atk.memory.soloSince, 'unpaired attacker starts its solo timer');
});

test('a paired leader whose partner is far away waits to assemble and holds position', () => {
    const atk = makeCreep('atk', {x: 10, y: 10, memory: {boostAttempt: true}});
    const heal = makeCreep('heal', {x: 30, y: 30, memory: {boostAttempt: true}});
    // Threatened room: the leader must not drift away from a partner that is not adjacent.
    atk.room.hostileCreeps = [{id: 'enemy'}];
    heal.room.hostileCreeps = [{id: 'enemy'}];
    
    atk.memory.partner = heal.id;
    atk.memory.leader = true;
    heal.memory.partner = atk.id;
    new RoleSiegeDuo(atk);
    assert.strictEqual(atk.memory.waitingToAssemble, true);
    assert.ok(atk.calls.includes('defend'), 'holds defensively while waiting');
    assert.ok(!atk.calls.includes('move'), 'does not walk off without its partner');
});

test('a paired leader with its boosted partner beside it walks toward the destination', () => {
    const atk = makeCreep('atk', {x: 10, y: 10, memory: {boostAttempt: true}});
    const heal = makeCreep('heal', {x: 11, y: 10, memory: {boostAttempt: true}});
    atk.memory.partner = heal.id;
    atk.memory.leader = true;
    heal.memory.partner = atk.id;
    new RoleSiegeDuo(atk);
    assert.strictEqual(atk.memory.waitingToAssemble, undefined);
    assert.strictEqual(atk.memory.initialFormUp, true);
    assert.ok(atk.calls.includes('move'), 'leader moves');
    assert.strictEqual(atk.lastMove.target.roomName, 'W5N5');
    assert.deepStrictEqual(atk.memory.lastPos, {x: 10, y: 10, roomName: 'W1N1'});
});

test('a follower beside its leader steps onto the tile the leader just left', () => {
    const atk = makeCreep('atk', {x: 11, y: 10});
    const heal = makeCreep('heal', {x: 10, y: 11});
    atk.memory.partner = heal.id;
    atk.memory.leader = true;
    atk.memory.lastPos = {x: 10, y: 10, roomName: 'W1N1'};
    heal.memory.partner = atk.id;
    new RoleSiegeDuo(heal);
    assert.ok(heal.calls.includes('move'), 'follower moves');
    assert.strictEqual(heal.lastMove.target.x, 10);
    assert.strictEqual(heal.lastMove.target.y, 10);
    assert.strictEqual(heal.lastMove.opts.range, 0);
});

test('a follower whose leader already hopped this tick does not move again', () => {
    const atk = makeCreep('atk', {x: 11, y: 10});
    const heal = makeCreep('heal', {x: 10, y: 10});
    atk.memory.partner = heal.id;
    atk.memory.leader = true;
    atk.memory.duoHopTick = Game.time;
    heal.memory.partner = atk.id;
    new RoleSiegeDuo(heal);
    assert.ok(!heal.calls.includes('move'), 'follower does not move');
});

test('a creep whose partner died clears the stale partner and runs solo', () => {
    const atk = makeCreep('atk');
    atk.memory.partner = 'dead-id';
    atk.memory.leader = true;
    new RoleSiegeDuo(atk);
    assert.strictEqual(atk.memory.partner, undefined);
    assert.strictEqual(atk.memory.leader, undefined);
    assert.strictEqual(atk.memory.soloSince, Game.time);
});

test('an unpaired creep recycles only after more than 300 solo ticks', () => {
    const atk = makeCreep('atk', {memory: {soloSince: 1001}});
    Game.time = 1001 + 300;
    new RoleSiegeDuo(atk);
    assert.ok(!atk.calls.includes('recycle'), 'not recycled at 300 ticks');
    Game.time = 1001 + 301;
    new RoleSiegeDuo(atk);
    assert.ok(atk.calls.includes('recycle'), 'recycled after 300 solo ticks');
});

test('an unpaired creep standing in its destination stages back out instead of fighting alone', () => {
    const atk = makeCreep('atk', {roomName: 'W5N5', memory: {colony: 'W1N1'}});
    new RoleSiegeDuo(atk);
    assert.strictEqual(atk.memory.holdPortal, true);
    assert.deepStrictEqual(atk.calls, ['exit:W1N1']);
});

if (failed) {
    console.log(failed + ' failed');
    process.exitCode = 1;
} else {
    console.log('all ' + passed + ' siege duo checks passed');
}
