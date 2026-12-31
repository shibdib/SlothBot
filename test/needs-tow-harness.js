'use strict';

/*
 * Harness for the tow scan gate (towNeedCandidate) used by assignTowsForRoom.
 * Run with: node test/needs-tow-harness.js
 */

const path = require('path');
const assert = require('assert');

global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.CLAIM = 'claim';
global.Game = {time: 100};

const pathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));
const {needsTow, towNeedCandidate} = pathUtils;

let bodyCalls = 0;
let idSeq = 0;

function makeCreep(parts, memory, extra) {
    const body = parts.map(type => ({type, hits: 100}));
    const count = type => body.filter(p => p.type === type).length;
    return Object.assign({
        id: 'c' + (++idSeq),
        name: 'test' + idSeq,
        body,
        memory: memory || {},
        className: undefined,
        getActiveBodyparts(type) { return count(type); },
        hasActiveBodyparts(type) { bodyCalls++; return count(type) > 0; },
    }, extra || {});
}

const WORK_15 = Array(15).fill('work');
const DEST = {x: 10, y: 10, roomName: 'W1N1'};

// [label, body parts, memory, extra]
const fixtures = [
    ['hauler carry only', ['carry', 'carry', 'carry'], {role: 'hauler'}, {}],
    ['hauler carry+move', ['carry', 'carry', 'move'], {role: 'hauler'}, {}],
    ['travelling 15W1C1M harvester', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester'}, {}],
    ['15W1C1M harvester onContainer', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', onContainer: true}, {}],
    ['15W1C1M harvester inPlace', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', inPlace: true}, {}],
    ['15W1C1M harvester inPosition', [...WORK_15, 'carry', 'move'], {role: 'stationaryHarvester', inPosition: true}, {}],
    ['5W1C3M harvester', ['work', 'work', 'work', 'work', 'work', 'carry', 'move', 'move', 'move'], {role: 'stationaryHarvester'}, {}],
    ['HEAL creep no MOVE', [...WORK_15, 'carry', 'heal'], {role: 'stationaryHarvester'}, {}],
    ['power creep no MOVE', ['carry', 'carry'], {role: 'powerHauler'}, {className: 'operator'}],
    ['empty body', [], {role: 'hauler'}, {}],
];

function oldAccepted(creep) {
    // Original loop: needsTow(creep) && memory.towDestination
    return needsTow(creep) && !!creep.memory.towDestination;
}

function withDest(mem, dest) {
    const out = Object.assign({}, mem);
    if (dest) out.towDestination = Object.assign({}, DEST);
    return out;
}

function test(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
        return true;
    } catch (e) {
        console.log('FAIL ' + name + ': ' + e.message);
        return false;
    }
}

// Mirrors the assignTowsForRoom scan: busyTrucks from memory.trailer, then gate.
function collect(creeps, gate) {
    const busy = [];
    const trailers = [];
    for (const creep of creeps) {
        if (creep.memory.trailer) busy.push(creep.id);
        if (!gate(creep)) continue;
        trailers.push(creep.id);
    }
    return {busy: busy.sort(), trailers: trailers.sort()};
}

const results = [];

results.push(test('towNeedCandidate matches old needsTow + towDestination on every fixture', () => {
    for (const [label, parts, mem, extra] of fixtures) {
        for (const dest of [false, true]) {
            const creep = makeCreep(parts, withDest(mem, dest), extra);
            assert.strictEqual(towNeedCandidate(creep), oldAccepted(creep),
                `${label} dest=${dest}`);
        }
    }
}));

results.push(test('known tow decisions', () => {
    const travelling = makeCreep([...WORK_15, 'carry', 'move'], withDest({role: 'stationaryHarvester'}, true));
    assert.strictEqual(towNeedCandidate(travelling), true);
    const parked = makeCreep([...WORK_15, 'carry', 'move'], withDest({role: 'stationaryHarvester', onContainer: true}, true));
    assert.strictEqual(towNeedCandidate(parked), false);
    const hauler = makeCreep(['carry', 'carry', 'carry'], withDest({role: 'hauler'}, true));
    assert.strictEqual(towNeedCandidate(hauler), true);
    const power = makeCreep(['carry', 'carry'], withDest({role: 'powerHauler'}, true), {className: 'operator'});
    assert.strictEqual(towNeedCandidate(power), false);
}));

results.push(test('no body check for creeps without towDestination', () => {
    const before = bodyCalls;
    for (const [, parts, mem, extra] of fixtures) {
        towNeedCandidate(makeCreep(parts, withDest(mem, false), extra));
    }
    assert.strictEqual(bodyCalls, before, 'hasActiveBodyparts was called');
}));

results.push(test('body check still runs for creeps with towDestination', () => {
    const before = bodyCalls;
    towNeedCandidate(makeCreep(['carry', 'carry'], withDest({role: 'hauler'}, true)));
    assert.ok(bodyCalls > before);
}));

results.push(test('scan collects same trailers and busyTrucks as old loop', () => {
    const creeps = [];
    for (const [, parts, mem, extra] of fixtures) {
        for (const dest of [false, true]) {
            creeps.push(makeCreep(parts, withDest(mem, dest), extra));
        }
    }
    // A truck already paired with a trailer.
    const paired = makeCreep(['carry', 'move'], {role: 'hauler', trailer: 'x'});
    creeps.push(paired);

    const oldRes = collect(creeps, oldAccepted);
    const newRes = collect(creeps, towNeedCandidate);
    assert.deepStrictEqual(newRes.trailers, oldRes.trailers);
    assert.deepStrictEqual(newRes.busy, oldRes.busy);
    assert.ok(newRes.trailers.length > 0, 'expected at least one trailer');
    assert.ok(newRes.busy.includes(paired.id), 'paired truck should be busy');
}));

// ---------------------------------------------------------------------------
// Per-room, per-tick tow truck pool (pathTow.js roomTowTruckPool).
// Drives the real assignTowsForRoom with mock creeps and counts how often
// room.myCreeps is read.
// ---------------------------------------------------------------------------
const fs = require('fs');
const vm = require('vm');

global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_BUSY = -4;

const poolRegistry = Object.create(null);
global.Game.getObjectById = function (id) { return poolRegistry[id] || null; };

function PoolPos(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
PoolPos.prototype.getRangeTo = function (other) {
    const p = other && other.pos ? other.pos : other;
    if (!p || p.roomName !== this.roomName) return Infinity;
    return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
};
PoolPos.prototype.isNearTo = function (other) { return this.getRangeTo(other) <= 1; };
PoolPos.prototype.isEqualTo = function (other) {
    const p = other && other.pos ? other.pos : other;
    return !!p && p.x === this.x && p.y === this.y && p.roomName === this.roomName;
};
PoolPos.prototype.getDirectionTo = function () { return 1; };
PoolPos.prototype.checkForCreep = function () { return null; };
global.RoomPosition = PoolPos;

function loadPathTow() {
    const dir = path.join(__dirname, '..', 'default', 'modules', 'pathFinder');
    const file = path.join(dir, 'pathTow.js');
    const src = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(mod.exports, (name) => {
        if (name === 'pathUtils') return pathUtils;
        if (name === 'pathRoute') return {exitDirToNeighbor() { return 0; }, cardinalToward() { return 0; }};
        throw new Error('unexpected require ' + name);
    }, mod, file, dir);
    return mod.exports;
}

const {assignTowsForRoom} = loadPathTow();

let poolTick = 1000;
function poolNextTick() {
    poolTick++;
    while (poolTick % 50 === 0) poolTick++;
    global.Game.time = poolTick;
}

let poolIdSeq = 0;

function poolRoom(name) {
    const room = {name, list: [], walks: 0};
    Object.defineProperty(room, 'myCreeps', {
        get() {
            room.walks++;
            return room.list;
        },
    });
    return room;
}

function poolCreep(room, parts, memory, x, y, extra) {
    const id = 'pool' + (++poolIdSeq);
    const body = parts.map(type => ({type, hits: 100}));
    const count = type => body.filter(p => p.type === type).length;
    const creep = Object.assign({
        id,
        name: id,
        my: true,
        spawning: false,
        fatigue: 0,
        body,
        memory,
        room,
        pos: new PoolPos(x, y, room.name),
        store: {getUsedCapacity() { return 0; }},
        pulls: [],
        getActiveBodyparts(type) { return count(type); },
        hasActiveBodyparts(type) { return count(type) > 0; },
        pull(target) {
            this.pulls.push(target.id);
            return global.OK;
        },
        move() { return global.OK; },
        shibMove() { return global.OK; },
    }, extra || {});
    room.list.push(creep);
    poolRegistry[id] = creep;
    return creep;
}

function poolTrailer(room, x, y, extra) {
    const mem = Object.assign({
        role: 'drone',
        towDestination: {x: 45, y: 45, roomName: room.name},
        towOptions: {range: 1},
    }, extra || {});
    return poolCreep(room, ['carry'], mem, x, y);
}

function poolTruck(room, x, y, extra) {
    return poolCreep(room, ['move', 'move'], Object.assign({role: 'drone'}, extra || {}), x, y);
}

function poolScenario(n) {
    poolNextTick();
    const room = poolRoom('W1N1');
    const trailers = [];
    const trucks = [];
    for (let i = 0; i < n; i++) {
        const y = 2 + i * 10;
        trailers.push(poolTrailer(room, 2, y));
        trucks.push(poolTruck(room, 3, y + 1));
    }
    assignTowsForRoom(room);
    return {room, trailers, trucks};
}

results.push(test('two trailers in one room reuse one pool and one myCreeps walk', () => {
    const s = poolScenario(3);
    for (let i = 0; i < 3; i++) {
        assert.strictEqual(s.trailers[i].memory.towCreep, s.trucks[i].id, 'trailer ' + i + ' truck');
        assert.strictEqual(s.trucks[i].memory.trailer, s.trailers[i].id, 'truck ' + i + ' trailer');
    }
    const pool = s.room._towPool;
    assert.ok(Array.isArray(pool), 'pool is built');
    assert.strictEqual(s.room._towPoolTick, global.Game.time, 'pool is stamped with this tick');
    assert.strictEqual(pool.length, 3, 'pool holds the three trucks, got ' + pool.length);
    const truckIds = s.trucks.map(t => t.id);
    for (const creep of pool) {
        assert.ok(truckIds.includes(creep.id), 'only trucks are pooled, got ' + creep.id);
    }

    const walks = s.room.walks;
    assignTowsForRoom(s.room);
    assert.strictEqual(s.room._towPool, pool, 'same tick keeps the same pool object');
    // assignTowsForRoom reads myCreeps twice itself (length guard + scan).
    // A pool rebuild would add a third read.
    assert.strictEqual(s.room.walks, walks + 2, 'second pass only does the scan reads, not a pool rescan');

    const two = poolScenario(2);
    const four = poolScenario(4);
    assert.strictEqual(two.room.walks, four.room.walks,
        'walks with 2 trailers (' + two.room.walks + ') equal walks with 4 (' + four.room.walks + ')');
    assert.ok(four.room.walks <= 3, 'at most 3 myCreeps reads per tick, got ' + four.room.walks);
}));

results.push(test('a new tick rebuilds the pool', () => {
    poolNextTick();
    const room = poolRoom('W2N2');
    poolTrailer(room, 2, 2);
    poolTruck(room, 3, 3);
    assignTowsForRoom(room);
    const first = room._towPool;
    const firstTick = room._towPoolTick;
    assert.ok(first, 'first tick builds a pool');

    poolNextTick();
    const late = poolTruck(room, 3, 23);
    const waiting = poolTrailer(room, 2, 22);
    assignTowsForRoom(room);
    assert.notStrictEqual(room._towPool, first, 'a new tick builds a new pool object');
    assert.ok(room._towPoolTick > firstTick, 'pool tick advances');
    assert.strictEqual(waiting.memory.towCreep, late.id, 'a truck added on the new tick is found');
}));

results.push(test('busy and ineligible creeps are never assigned', () => {
    poolNextTick();
    const room = poolRoom('W3N3');
    const trailer = poolTrailer(room, 2, 2);
    const busy = poolTruck(room, 3, 3, {trailer: 'someone-else'});
    const combat = poolCreep(room, ['move', 'attack'], {role: 'drone'}, 3, 2);
    const parked = poolTruck(room, 2, 3, {other: {stationary: true}});
    const spawning = poolTruck(room, 3, 4);
    spawning.spawning = true;
    const free = poolTruck(room, 30, 30);

    assignTowsForRoom(room);

    assert.strictEqual(trailer.memory.towCreep, free.id, 'the only eligible truck is taken');
    assert.strictEqual(free.memory.trailer, trailer.id);
    assert.strictEqual(busy.memory.trailer, 'someone-else', 'busy truck is untouched');
    assert.ok(!combat.memory.trailer, 'combat creep is not a truck');
    assert.ok(!parked.memory.trailer, 'parked creep is not a truck');
    assert.ok(!spawning.memory.trailer, 'spawning creep is not a truck');
    assert.deepStrictEqual(busy.pulls.concat(combat.pulls, parked.pulls, spawning.pulls), [],
        'no ineligible creep pulled');
    const pooled = room._towPool.map(c => c.id);
    assert.ok(!pooled.includes(busy.id), 'busy truck is not in the pool');
    assert.ok(!pooled.includes(combat.id), 'combat creep is not in the pool');
    assert.ok(!pooled.includes(parked.id), 'parked creep is not in the pool');
    assert.ok(!pooled.includes(spawning.id), 'spawning creep is not in the pool');
}));

results.push(test('a truck freed in the tick is considered for a later trailer', () => {
    poolNextTick();
    const room = poolRoom('W4N4');
    const arrived = poolTrailer(room, 44, 45);
    const truck = poolTruck(room, 43, 44);
    arrived.memory.towCreep = truck.id;
    truck.memory.trailer = arrived.id;
    const later = poolTrailer(room, 20, 20);
    // Nearer to the waiting trailer, but not allowed to tow.
    const decoy = poolCreep(room, ['move', 'attack'], {role: 'drone'}, 21, 21);

    assignTowsForRoom(room);

    assert.ok(!arrived.memory.towCreep, 'arrived trailer is released');
    assert.strictEqual(later.memory.towCreep, truck.id, 'the freed truck serves the later trailer');
    assert.strictEqual(truck.memory.trailer, later.id);
    assert.ok(!decoy.memory.trailer, 'the ineligible decoy is skipped');
    assert.deepStrictEqual(truck.pulls, [later.id], 'freed truck pulls the later trailer once');
}));

results.push(test('settled-on-work-tile trailer releases its truck for another trailer', () => {
    poolNextTick();
    const room = poolRoom('W4N4');
    const settled = poolTrailer(room, 2, 2, {inPosition: true});
    const truck = poolTruck(room, 3, 3);
    settled.memory.towCreep = truck.id;
    truck.memory.trailer = settled.id;
    const other = poolTrailer(room, 4, 4);

    assignTowsForRoom(room);
    assert.ok(!settled.memory.towCreep, 'settled trailer lets go of the truck');
    assert.strictEqual(other.memory.towCreep, truck.id, 'the freed truck serves the other trailer');
    assert.strictEqual(truck.memory.trailer, other.id);
}));

results.push(test('two trailers in one room get their own trucks', () => {
    const s = poolScenario(2);
    for (let i = 0; i < 2; i++) {
        assert.strictEqual(s.trailers[i].memory.towCreep, s.trucks[i].id, 'trailer ' + i + ' truck');
        assert.strictEqual(s.trucks[i].memory.trailer, s.trailers[i].id, 'truck ' + i + ' trailer');
        assert.deepStrictEqual(s.trucks[i].pulls, [s.trailers[i].id], 'truck ' + i + ' pulled once');
    }
}));

results.push(test('busy trucks and paired trailers stay excluded', () => {
    poolNextTick();
    const room = poolRoom('W5N5');
    const paired = poolTrailer(room, 2, 2);
    const pairedTruck = poolTruck(room, 3, 3);
    paired.memory.towCreep = pairedTruck.id;
    pairedTruck.memory.trailer = paired.id;

    const busy = poolTruck(room, 3, 22, {trailer: 'someone-else'});
    const free = poolTruck(room, 20, 40);
    const waiting = poolTrailer(room, 2, 21);

    assignTowsForRoom(room);
    assert.strictEqual(paired.memory.towCreep, pairedTruck.id, 'paired trailer keeps its truck');
    assert.strictEqual(pairedTruck.memory.trailer, paired.id, 'paired truck keeps its trailer');
    assert.strictEqual(busy.memory.trailer, 'someone-else', 'busy truck is untouched');
    assert.strictEqual(waiting.memory.towCreep, free.id, 'waiting trailer takes the free truck, not the nearer busy one');
    assert.strictEqual(free.memory.trailer, waiting.id);
}));

results.push(test('existing pairs persist across a new tick and late trucks are found', () => {
    poolNextTick();
    const room = poolRoom('W6N6');
    const t1 = poolTrailer(room, 2, 2);
    const a = poolTruck(room, 3, 3);
    assignTowsForRoom(room);
    assert.strictEqual(t1.memory.towCreep, a.id, 'first tick pairs the first truck');

    poolNextTick();
    const t2 = poolTrailer(room, 2, 22);
    const c = poolTruck(room, 3, 23);
    assignTowsForRoom(room);
    assert.strictEqual(t1.memory.towCreep, a.id, 'existing pair is kept');
    assert.strictEqual(t2.memory.towCreep, c.id, 'a truck added on the new tick is found');
    assert.strictEqual(c.memory.trailer, t2.id);
}));

const failures = results.filter(ok => !ok).length;
if (failures) {
    console.log(failures + ' test(s) failed');
    process.exit(1);
}
console.log('All ' + results.length + ' tests passed');

// ---------------------------------------------------------------------------
// Consolidated duplicate harnesses (SB-300 audit). Each original file is kept
// verbatim under test/fixtures/consolidated/ (not a gate entry itself) and run
// here as its own node process from test/, exactly as the gate ran it before,
// so every original assertion still gates.
// ---------------------------------------------------------------------------
(function runConsolidatedHarnesses() {
    const __cPath = require('path');
    const __cSpawn = require('child_process').spawnSync;
    const __cNames = ["tow-truck-pool-harness.js"];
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
