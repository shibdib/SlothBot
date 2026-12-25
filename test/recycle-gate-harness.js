'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function loadCreepPrototype() {
    function Creep() {}
    const module = {exports: {}};
    const noop = function () {};
    const stub = new Proxy(function () {}, {
        get(target, prop) {
            if (prop === 'tickBag') return () => ({});
            return noop;
        },
    });
    const sandbox = {
        module,
        exports: module.exports,
        require: () => stub,
        console: {log() {}, error() {}},
        Creep,
        Game: {time: 1, creeps: {}, rooms: {}, getObjectById: () => null},
        Memory: {creeps: {}},
        INTEL: {},
        MY_ROOMS: [],
        MY_USERNAME: 'me',
        FRIENDLIES: [],
        CREEP_QUEUES: {},
        log: {d: noop, a: noop, e: noop},
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    const filename = path.join(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js');
    vm.runInContext(fs.readFileSync(filename, 'utf8'), sandbox, {filename});
    return Creep;
}

function makeCreep(Creep, role, spawning, ticksToLive) {
    const creep = Object.create(Creep.prototype);
    creep.name = role === 'drone' ? 'dro-test' : 'hau-test';
    creep.memory = {role};
    creep.spawning = spawning;
    creep.ticksToLive = ticksToLive;
    return creep;
}

function assertNoRecycleFlag(creep) {
    assert.strictEqual(creep.memory.recycling, undefined);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(creep.memory, 'recycling'), false);
}

const Creep = loadCreepPrototype();

// A newborn has no TTL yet. Neither it nor a preset flag may start a recycle.
const spawning = makeCreep(Creep, 'hauler', true, undefined);
assert.strictEqual(spawning.recycleCreep(), false);
assertNoRecycleFlag(spawning);

// The explicit drone path must use that same gate rather than bypassing it.
const spawningDrone = makeCreep(Creep, 'drone', true, undefined);
spawningDrone.memory.idleRecycle = true;
assert.strictEqual(spawningDrone.recycleCreep(), false);
assertNoRecycleFlag(spawningDrone);

// Missing TTL and a young body also fail closed.
const unknownTtl = makeCreep(Creep, 'hauler', false, undefined);
assert.strictEqual(unknownTtl.recycleCreep(), false);
assertNoRecycleFlag(unknownTtl);

const young = makeCreep(Creep, 'hauler', false, 1351);
assert.strictEqual(young.recycleCreep(), false);
assertNoRecycleFlag(young);

const boundary = makeCreep(Creep, 'hauler', false, 1350);
assert.strictEqual(boundary.canVoluntaryRecycle(), true);
assertNoRecycleFlag(boundary);

console.log('recycle-gate-harness: ok');
