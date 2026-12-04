/*
 * recyc1: recycleCreep / handleRenewing use a per-tick own-spawn list and
 * issue at most one deliver intent per tick.
 * No Screeps VM. Run: node test/recycle-cheap-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const STUB_IDS = ['pathTow', 'module.lowPower', 'pathUtils', 'pathTraffic', 'pathFormation',
    'pathMatrix', 'remoteMining', 'spawnFlow', 'bodySiegeBoosts', 'spawnHub', 'idleReuse',
    'skThreat'];

function noopModule() {
    return new Proxy({}, {get: (t, k) => (k in t ? t[k] : () => undefined)});
}

const stubs = {};
STUB_IDS.forEach(id => { stubs[id] = noopModule(); });

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.OK = 0;
global.ERR_BUSY = -4;
global.ERR_FULL = -8;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_NOT_ENOUGH_ENERGY = -6;
global.MOVE = 'move';
global.CARRY = 'carry';
global.Game = {time: 1000, rooms: {}};
global.MY_ROOMS = [];
global.log = {d() {}, e() {}, w() {}};
global.Creep = function Creep() {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};

require(path.join(ROOT, 'default/prototypes/prototype.creep.js'));
const P = global.Creep.prototype;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let seq = 0;
function nextTick() {
    Game.time += 1;
}

function makeSpawn(x, y, my, opts) {
    const o = opts || {};
    return {
        x: x,
        y: y,
        my: my,
        spawning: o.spawning || null,
        recycled: 0,
        renewed: 0,
        recycleCreep() { this.recycled++; return OK; },
        renewCreep() { this.renewed++; return OK; },
    };
}

function makeRoom(name, spawns, extra) {
    const room = Object.assign({name: name, terminal: null, storage: null}, extra || {});
    room.spawnReads = 0;
    Object.defineProperty(room, 'spawns', {
        get() { room.spawnReads++; return spawns; },
        configurable: true,
    });
    return room;
}

function makeCreep(o) {
    const opts = Object.assign({
        x: 12,
        y: 12,
        room: null,
        resources: {},
        memory: {role: 'upgrader'},
        ticksToLive: 1000,
        body: [MOVE],
        transferResult: () => OK,
    }, o);
    const store = Object.assign({}, opts.resources);
    Object.defineProperty(store, 'getUsedCapacity', {
        value() { return Object.keys(this).reduce((n, k) => n + this[k], 0); },
        enumerable: false,
    });
    const creep = {
        name: 'creep' + (++seq),
        x: opts.x,
        y: opts.y,
        room: opts.room,
        memory: opts.memory,
        ticksToLive: opts.ticksToLive,
        body: opts.body,
        store: store,
        transferCalls: [],
        moves: [],
        suicided: 0,
        pos: null,
        transfer(target, res) {
            this.transferCalls.push(res);
            return opts.transferResult(res, this.transferCalls.length);
        },
        shibMove(target) { this.moves.push(target); },
        hasActiveBodyparts(type) { return this.body.indexOf(type) >= 0; },
        clearBoostLabs() {},
        suicide() { this.suicided++; return 'suicided'; },
    };
    creep.pos = {
        x: creep.x,
        y: creep.y,
        isNearTo() { return false; },
        findClosestByRange(list) {
            let best = null;
            let bestD = Infinity;
            for (const t of list) {
                const d = Math.max(Math.abs(this.x - t.x), Math.abs(this.y - t.y));
                if (d < bestD) {
                    best = t;
                    bestD = d;
                }
            }
            return best;
        },
    };
    return creep;
}

// (a) multi-resource creep: one OK transfer and at most one move per tick.
nextTick();
let spawn = makeSpawn(10, 10, true);
let room = makeRoom('W1N1', [spawn], {terminal: {id: 'term'}});
let creep = makeCreep({
    room: room,
    resources: {energy: 50, H: 10, O: 5},
    memory: {role: 'upgrader', colony: 'W1N1'},
    transferResult: (r, n) => (n === 1 ? OK : ERR_FULL),
});
let ret = P.recycleCreep.call(creep);
assert(ret === true, 'a: multi-resource deliver returns true');
assert(creep.transferCalls.length === 1, 'a: stops after first OK transfer');
assert(creep.moves.length === 0, 'a: no move when transfer succeeds');
assert(spawn.recycled === 0, 'a: no spawn recycle while delivering');

// (a2) ERR_NOT_IN_RANGE: one shibMove, no further transfers.
nextTick();
spawn = makeSpawn(10, 10, true);
room = makeRoom('W1N1b', [spawn], {terminal: {id: 'term'}});
creep = makeCreep({
    room: room,
    resources: {energy: 50, H: 10, O: 5},
    memory: {role: 'upgrader', colony: 'W1N1b'},
    transferResult: () => ERR_NOT_IN_RANGE,
});
ret = P.recycleCreep.call(creep);
assert(ret === true, 'a2: not-in-range deliver returns true');
assert(creep.transferCalls.length === 1, 'a2: stops after first not-in-range transfer');
assert(creep.moves.length === 1, 'a2: exactly one shibMove');
assert(creep.moves[0] === room.terminal, 'a2: moves toward terminal');

// (a3) every transfer fails with ERR_FULL: all tried, no move, still busy.
nextTick();
room = makeRoom('W1N1c', [makeSpawn(10, 10, true)], {terminal: {id: 'term'}});
creep = makeCreep({
    room: room,
    resources: {energy: 50, H: 10, O: 5},
    memory: {role: 'upgrader', colony: 'W1N1c'},
    transferResult: () => ERR_FULL,
});
ret = P.recycleCreep.call(creep);
assert(ret === true, 'a3: failed deliver returns true');
assert(creep.transferCalls.length === 3, 'a3: tries each resource when all fail');
assert(creep.moves.length === 0, 'a3: no move when nothing is in range');

// Single resource type: one OK transfer.
nextTick();
room = makeRoom('W1N1d', [makeSpawn(10, 10, true)], {terminal: {id: 'term'}});
creep = makeCreep({room: room, resources: {energy: 50}, memory: {role: 'upgrader', colony: 'W1N1d'}});
ret = P.recycleCreep.call(creep);
assert(ret === true && creep.transferCalls.length === 1, 'a4: one resource, one transfer');

// Empty store: goes straight to recycling the spawn.
nextTick();
spawn = makeSpawn(10, 10, true);
room = makeRoom('W1N1e', [spawn]);
creep = makeCreep({room: room, memory: {role: 'upgrader', colony: 'W1N1e'}});
ret = P.recycleCreep.call(creep);
assert(ret === true, 'a5: empty creep recycle returns true');
assert(spawn.recycled === 1, 'a5: empty creep is recycled at spawn');
assert(creep.transferCalls.length === 0, 'a5: no transfer for empty store');

// (a6) Labs are released on the first recycle tick only (or when a claim
// record comes back), not every tick for every recycling creep.
nextTick();
spawn = makeSpawn(10, 10, false);
room = makeRoom('W1N1r', [spawn]);
creep = makeCreep({room: room, memory: {role: 'upgrader', colony: 'W1N1r'}});
creep.cleared = 0;
creep.clearBoostLabs = function () { this.cleared++; this.memory.boostAttempt = true; };
P.recycleCreep.call(creep);
assert(creep.cleared === 1, 'a6: first recycle tick releases labs');
nextTick();
P.recycleCreep.call(creep);
assert(creep.cleared === 1, 'a6: later recycle ticks skip the lab walk');
creep.memory.boosts = {labs: {}};
nextTick();
P.recycleCreep.call(creep);
assert(creep.cleared === 2, 'a6: a claim record that came back is released');

// (b) same spawn as the old closest-own-spawn choice.
nextTick();
const spA = makeSpawn(10, 10, true);
const spB = makeSpawn(40, 40, true);
const spC = makeSpawn(13, 13, false);
room = makeRoom('W2N2', [spA, spB, spC]);
creep = makeCreep({x: 12, y: 12, room: room, memory: {role: 'upgrader', colony: 'W2N2'}});
P.recycleCreep.call(creep);
assert(spA.recycled === 1, 'b: near creep recycles at closest own spawn');
assert(spC.recycled === 0, 'b: not-mine spawn is never used');
creep = makeCreep({x: 38, y: 38, room: room, memory: {role: 'upgrader', colony: 'W2N2'}});
P.recycleCreep.call(creep);
assert(spB.recycled === 1, 'b: far-corner creep recycles at the other own spawn');

// (c) own-spawn list built once per room per tick.
nextTick();
const spD = makeSpawn(10, 10, true);
const spE = makeSpawn(30, 30, true);
room = makeRoom('W3N3', [spD, spE]);
for (let i = 0; i < 3; i++) {
    creep = makeCreep({x: 11 + i, y: 11, room: room, memory: {role: 'upgrader', colony: 'W3N3'}});
    P.recycleCreep.call(creep);
}
assert(room.spawnReads === 1, 'c: own-spawn list built once for several creeps in one tick');
nextTick();
creep = makeCreep({x: 11, y: 11, room: room, memory: {role: 'upgrader', colony: 'W3N3'}});
P.recycleCreep.call(creep);
assert(room.spawnReads === 2, 'c: own-spawn list rebuilt after Game.time advances');

// (d) no-spawn path unchanged.
nextTick();
room = makeRoom('W4N4', []);
creep = makeCreep({room: room, memory: {role: 'upgrader', colony: 'W5N5'}});
ret = P.recycleCreep.call(creep);
assert(ret === true, 'd: no spawn, remote colony returns true');
assert(creep.moves.length === 1 && creep.moves[0].roomName === 'W5N5', 'd: moves toward colony');
assert(creep.suicided === 0, 'd: remote creep does not suicide');
nextTick();
room = makeRoom('W6N6', []);
creep = makeCreep({room: room, memory: {role: 'upgrader', colony: 'W6N6'}});
ret = P.recycleCreep.call(creep);
assert(ret === 'suicided' && creep.suicided === 1, 'd: no spawn in colony suicides');

// (e) drone and no-MOVE paths unchanged.
nextTick();
spawn = makeSpawn(10, 10, true);
room = makeRoom('W7N7', [spawn]);
creep = makeCreep({room: room, memory: {role: 'drone', recycling: true}});
ret = P.recycleCreep.call(creep);
assert(ret === false, 'e: drone returns false');
assert(creep.memory.role === 'drone', 'e: drone keeps its role');
assert(creep.memory.recycling === undefined, 'e: drone clears recycling flag');
assert(spawn.recycled === 0 && room.spawnReads === 0, 'e: drone never touches spawns');
nextTick();
spawn = makeSpawn(10, 10, true);
room = makeRoom('W8N8', [spawn]);
creep = makeCreep({room: room, body: [CARRY], memory: {role: 'hauler'}});
ret = P.recycleCreep.call(creep);
assert(ret === 'suicided' && creep.suicided === 1, 'e: no-MOVE creep outside own rooms suicides');
assert(spawn.recycled === 0, 'e: no-MOVE creep is not recycled at spawn');

// (f) handleRenewing picks the same spawn as before.
nextTick();
const rA = makeSpawn(10, 10, true);
const rB = makeSpawn(11, 11, true, {spawning: {}});
const rC = makeSpawn(11, 12, false);
room = makeRoom('W9N9', [rA, rB, rC]);
creep = makeCreep({x: 11, y: 12, room: room, ticksToLive: 100, memory: {role: 'upgrader'}});
ret = P.handleRenewing.call(creep, 200);
assert(ret === true, 'f: handleRenewing returns true when renewing');
assert(rA.renewed === 1, 'f: renews at the closest idle own spawn');
assert(rB.renewed === 0 && rC.renewed === 0, 'f: spawning and not-mine spawns are skipped');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('OK recycle-cheap');
