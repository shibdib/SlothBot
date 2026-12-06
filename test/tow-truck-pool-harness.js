'use strict';

/*
 * Harness for the per-room, per-tick tow truck pool in pathTow.js.
 * Drives the real assignTowsForRoom with mock creeps and counts how often
 * room.myCreeps is read. No Screeps VM.
 * Run with: node test/tow-truck-pool-harness.js
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.CLAIM = 'claim';
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_BUSY = -4;

let registry = Object.create(null);
global.Game = {
    time: 1000,
    getObjectById(id) { return registry[id] || null; },
};

function MockPos(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
MockPos.prototype.getRangeTo = function (other) {
    const p = other && other.pos ? other.pos : other;
    if (!p || p.roomName !== this.roomName) return Infinity;
    return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
};
MockPos.prototype.isNearTo = function (other) {
    return this.getRangeTo(other) <= 1;
};
MockPos.prototype.isEqualTo = function (other) {
    const p = other && other.pos ? other.pos : other;
    return !!p && p.x === this.x && p.y === this.y && p.roomName === this.roomName;
};
MockPos.prototype.getDirectionTo = function () { return 1; };
MockPos.prototype.checkForCreep = function () { return null; };
global.RoomPosition = MockPos;

const ROOT = path.resolve(__dirname, '..');
const PATH_DIR = path.join(ROOT, 'default/modules/pathFinder');
const pathUtils = require(path.join(PATH_DIR, 'pathUtils.js'));
const pathRouteStub = {
    exitDirToNeighbor() { return 0; },
    cardinalToward() { return 0; },
};

function loadTow() {
    const file = path.join(PATH_DIR, 'pathTow.js');
    const src = fs.readFileSync(file, 'utf8');
    const module = {exports: {}};
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, (name) => {
        if (name === 'pathUtils') return pathUtils;
        if (name === 'pathRoute') return pathRouteStub;
        throw new Error('unexpected require ' + name);
    }, module, file, path.dirname(file));
    return module.exports;
}

const {assignTowsForRoom} = loadTow();

let tick = 1000;
function nextTick() {
    tick++;
    while (tick % 50 === 0) tick++;
    global.Game.time = tick;
}

let idSeq = 0;

function makeRoom(name) {
    const room = {name, list: [], walks: 0};
    Object.defineProperty(room, 'myCreeps', {
        get() {
            room.walks++;
            return room.list;
        },
    });
    return room;
}

function addCreep(room, parts, memory, x, y) {
    const id = 'tp' + (++idSeq);
    const body = parts.map(type => ({type, hits: 100}));
    const count = type => body.filter(p => p.type === type).length;
    const creep = {
        id,
        name: id,
        my: true,
        spawning: false,
        fatigue: 0,
        body,
        memory,
        room,
        pos: new MockPos(x, y, room.name),
        store: {getUsedCapacity() { return 0; }},
        pulls: [],
        getActiveBodyparts(type) { return count(type); },
        hasActiveBodyparts(type) { return count(type) > 0; },
        pull(target) {
            this.pulls.push(target.id);
            return OK;
        },
        move() { return OK; },
        shibMove() { return OK; },
    };
    room.list.push(creep);
    registry[id] = creep;
    return creep;
}

const DEST = {x: 45, y: 45};

function addTrailer(room, x, y, extra) {
    const mem = Object.assign({
        role: 'drone',
        towDestination: {x: DEST.x, y: DEST.y, roomName: room.name},
        towOptions: {range: 1},
    }, extra || {});
    return addCreep(room, ['carry'], mem, x, y);
}

function addTruck(room, x, y, extra) {
    return addCreep(room, ['move', 'move'], Object.assign({role: 'drone'}, extra || {}), x, y);
}

function scenario(n) {
    nextTick();
    const room = makeRoom('W1N1');
    const trailers = [];
    const trucks = [];
    for (let i = 0; i < n; i++) {
        const y = 2 + i * 10;
        trailers.push(addTrailer(room, 2, y));
        trucks.push(addTruck(room, 3, y + 1));
    }
    assignTowsForRoom(room);
    return {room, trailers, trucks};
}

let failures = 0;
function test(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failures++;
        console.log('FAIL ' + name + ': ' + e.message);
    }
}

test('two trailers in one room get their own trucks', () => {
    const s = scenario(2);
    for (let i = 0; i < 2; i++) {
        assert.strictEqual(s.trailers[i].memory.towCreep, s.trucks[i].id, 'trailer ' + i + ' truck');
        assert.strictEqual(s.trucks[i].memory.trailer, s.trailers[i].id, 'truck ' + i + ' trailer');
        assert.deepStrictEqual(s.trucks[i].pulls, [s.trailers[i].id], 'truck ' + i + ' pulled once');
    }
});

test('room.myCreeps is not rescanned per trailer', () => {
    const two = scenario(2);
    const four = scenario(4);
    for (let i = 0; i < 4; i++) {
        assert.strictEqual(four.trailers[i].memory.towCreep, four.trucks[i].id, 'trailer ' + i + ' truck');
    }
    assert.strictEqual(two.room.walks, four.room.walks,
        'walks with 2 trailers (' + two.room.walks + ') equal walks with 4 (' + four.room.walks + ')');
    assert.ok(four.room.walks <= 3, 'at most 3 myCreeps reads per tick, got ' + four.room.walks);
});

test('a new Game.time rebuilds the candidate list', () => {
    nextTick();
    const room = makeRoom('W2N2');
    const t1 = addTrailer(room, 2, 2);
    const a = addTruck(room, 3, 3);
    assignTowsForRoom(room);
    assert.strictEqual(t1.memory.towCreep, a.id, 'first tick pairs the first truck');

    nextTick();
    const t2 = addTrailer(room, 2, 22);
    const c = addTruck(room, 3, 23);
    assignTowsForRoom(room);
    assert.strictEqual(t1.memory.towCreep, a.id, 'existing pair is kept');
    assert.strictEqual(t2.memory.towCreep, c.id, 'a truck added on the new tick is found');
    assert.strictEqual(c.memory.trailer, t2.id);
});

test('busy trucks and paired trailers stay excluded', () => {
    nextTick();
    const room = makeRoom('W3N3');
    const paired = addTrailer(room, 2, 2);
    const pairedTruck = addTruck(room, 3, 3);
    paired.memory.towCreep = pairedTruck.id;
    pairedTruck.memory.trailer = paired.id;

    const busy = addTruck(room, 3, 22, {trailer: 'someone-else'});
    const free = addTruck(room, 20, 40);
    const waiting = addTrailer(room, 2, 21);

    assignTowsForRoom(room);
    assert.strictEqual(paired.memory.towCreep, pairedTruck.id, 'paired trailer keeps its truck');
    assert.strictEqual(pairedTruck.memory.trailer, paired.id, 'paired truck keeps its trailer');
    assert.strictEqual(busy.memory.trailer, 'someone-else', 'busy truck is untouched');
    assert.strictEqual(waiting.memory.towCreep, free.id, 'waiting trailer takes the free truck, not the nearer busy one');
    assert.strictEqual(free.memory.trailer, waiting.id);
});

test('settled-on-work-tile trailer releases its truck for another trailer', () => {
    nextTick();
    const room = makeRoom('W4N4');
    const settled = addTrailer(room, 2, 2, {inPosition: true});
    const truck = addTruck(room, 3, 3);
    settled.memory.towCreep = truck.id;
    truck.memory.trailer = settled.id;
    const other = addTrailer(room, 4, 4);

    assignTowsForRoom(room);
    assert.ok(!settled.memory.towCreep, 'settled trailer lets go of the truck');
    assert.strictEqual(other.memory.towCreep, truck.id, 'the freed truck serves the other trailer');
    assert.strictEqual(truck.memory.trailer, other.id);
});

test('arrived trailer hands its truck on within the same tick', () => {
    nextTick();
    const room = makeRoom('W5N5');
    const arrived = addTrailer(room, 44, 45);
    const truck = addTruck(room, 43, 44);
    arrived.memory.towCreep = truck.id;
    truck.memory.trailer = arrived.id;
    const other = addTrailer(room, 20, 20);

    assignTowsForRoom(room);
    assert.ok(!arrived.memory.towCreep, 'arrived trailer is released');
    assert.strictEqual(other.memory.towCreep, truck.id, 'the freed truck is picked from the pool');
    assert.strictEqual(truck.memory.trailer, other.id);
});

if (failures) {
    console.log(failures + ' test(s) failed');
    process.exit(1);
}
console.log('tow truck pool harness ok');
