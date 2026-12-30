'use strict';

// Rebuild escort + drone withdrawal. The solo escort is spawned directly (never
// queued), and drones hold at home while an armed hostile has no cover.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const root = path.join(__dirname, '..', 'default');
const index = Object.create(null);
(function walk(dir) {
    const entries = fs.readdirSync(dir, {withFileTypes: true});
    for (let i = 0; i < entries.length; i++) {
        const full = path.join(dir, entries[i].name);
        if (entries[i].isDirectory()) walk(full);
        else if (entries[i].name.endsWith('.js')) index[entries[i].name.slice(0, -3)] = full;
    }
})(root);

const REAL = {hcAuxiliaryOps: true, spawnGlobal: true};
const cleared = [];
const STUBS = {
    spawnQueue: {
        queueCreepIfNeeded() {},
        pruneQueueCache() {},
        clearOpQueueRole(role, key, operation) {
            cleared.push(`${role}:${key}:${operation}`);
        },
    },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (STUBS[request]) return STUBS[request];
    if (REAL[request]) return origLoad.call(this, index[request], parent, isMain);
    if (request.startsWith('.') || path.isAbsolute(request) || Module.builtinModules.includes(request)) {
        return origLoad.call(this, request, parent, isMain);
    }
    return {};
};

global.Game = {time: 1000, creeps: {}, rooms: {}, map: {getRoomLinearDistance: (a, b) => (a === b ? 0 : 1)}};
global.Memory = {auxiliaryTargets: {W0N2: {type: 'rebuild'}}};
global.INTEL = {W0N2: {threatLevel: 1, hostilePower: 300, friendlyPower: 0}};
global.MY_ROOMS = ['W0N1'];
global.RANGED_ATTACK = 'ranged_attack';
global.ATTACK = 'attack';
global.MOVE = 'move';
global.BODYPART_COST = {ranged_attack: 150, move: 50};
global.OK = 0;
global.CREEP_LIFE_TIME = 1500;
global.FIND_HOSTILE_CREEPS = 103;
global.TOWER_ENERGY_COST = 10;
global.RESOURCE_ENERGY = 'energy';
global.log = {a() {}, d() {}, e() {}};
global.roomLink = (n) => n;

const spawnGlobal = require('spawnGlobal');
const aux = require('hcAuxiliaryOps');
Module._load = origLoad;

// Direct spawn
const calls = [];
const spawn = {
    id: 'sp1',
    my: true,
    spawning: null,
    spawnCreep(body, name, opts) {
        calls.push({body, name, opts});
        return 0;
    },
};
Game.rooms.W0N1 = {name: 'W0N1', spawns: [spawn], energyAvailable: 300};
spawn.room = Game.rooms.W0N1;

spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 1, 'escort is spawned directly, not queued');
assert.deepStrictEqual(calls[0].body, ['ranged_attack', 'move']);
assert.strictEqual(calls[0].opts.memory.role, 'longbow');
assert.strictEqual(calls[0].opts.memory.operation, 'rebuild');
assert.strictEqual(calls[0].opts.memory.destination, 'W0N2');
assert.strictEqual(calls[0].opts.memory.colony, 'W0N1');

// A live or spawning escort suppresses another one.
Game.creeps.esc = {memory: calls[0].opts.memory};
Game.time++;
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 1, 'no duplicate escort');

// Busy spawn: nothing is reserved, nothing spawned.
delete Game.creeps.esc;
spawn.spawning = {name: 'x'};
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 1, 'busy spawn is skipped');
spawn.spawning = null;
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 2, 'retries when the spawn frees up');

// Queued rebuild escorts (legacy longbow, leftover duo) are cleared for a solo plan.
assert(cleared.includes('longbow:W0N2:rebuild'), 'queued rebuild longbow cleared');
assert(cleared.includes('longbowSquad:W0N2:rebuild'), 'queued rebuild duo cleared');

// A spawn already ordered this tick (colony spawn path) is not overwritten.
Game.time++;
spawnGlobal.noteSpawnOrder(spawn, ['move']);
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 2, 'spawn already used this tick is skipped');
Game.time++;
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 3, 'spawns on a later tick');

// Energy already committed this tick is not available to the escort.
Game.time++;
const spawn2 = {
    id: 'sp2',
    my: true,
    spawning: null,
    room: Game.rooms.W0N1,
    spawnCreep(body, name, opts) {
        calls.push({body, name, opts});
        return 0;
    },
};
Game.rooms.W0N1.spawns = [spawn, spawn2];
spawnGlobal.noteSpawnOrder(spawn, ['move', 'move', 'move']);
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, 3, 'committed energy leaves too little for the escort');
Game.rooms.W0N1.spawns = [spawn];

// Two rebuild ops cannot both claim the one free spawn.
Game.time++;
Memory.auxiliaryTargets.W0N3 = {type: 'rebuild'};
INTEL.W0N3 = {threatLevel: 1, hostilePower: 300, friendlyPower: 0};
const beforeTwo = calls.length;
spawnGlobal.reconcileRebuildEscorts();
assert.strictEqual(calls.length, beforeTwo + 1, 'second op does not overwrite the first escort order');
delete Memory.auxiliaryTargets.W0N3;

// Drone withdrawal
const armedHostile = {body: [{type: 'ranged_attack', hits: 100}]};
const rebuildRoom = {
    find: () => [armedHostile],
    towers: [],
    myCreeps: [],
};
Game.rooms.W0N2 = rebuildRoom;
Game.time++;
assert.strictEqual(aux.rebuildDroneTravel('W0N2'), 'wait', 'armed hostile without cover holds drones');

rebuildRoom.myCreeps = [{
    spawning: false,
    memory: {role: 'longbow'},
    getActiveBodyparts: () => 1,
}];
Game.time++;
assert.strictEqual(aux.rebuildDroneTravel('W0N2'), 'go', 'escort in the room covers the drones');

rebuildRoom.myCreeps = [];
Memory.auxiliaryTargets.W0N2.cannotHold = Game.time;
Game.time++;
assert.strictEqual(aux.rebuildDroneTravel('W0N2'), 'flee', 'unholdable room sends drones home');

rebuildRoom.find = () => [];
Game.time++;
assert.strictEqual(aux.rebuildDroneTravel('W0N2'), 'go', 'no armed hostile means travel');

console.log('rebuild-escort-harness: ok');
