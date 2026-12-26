'use strict';

const path = require('path');
const Module = require('module');

let passed = 0;
let failed = 0;

function check(cond, msg) {
    if (cond) {
        passed++;
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Stub the bare-specifier requires used by spawnCounts.js.
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'module.bodyGenerator') {
        return class {
            constructor() {}
            generateBody() { return {body: []}; }
        };
    }
    if (request === 'hcCombatAdapt') {
        return {
            launchPull: () => 0,
            decayLevel: () => ({level: 0, at: 0}),
        };
    }
    if (request === 'remoteMining') {
        throw new Error('remoteMining not available in harness');
    }
    return origLoad.apply(this, arguments);
};

// Minimal globals the module reads.
global.CARRY = 'carry';
global.CARRY_CAPACITY = 50;
global.MAX_LEVEL = 8;
global.findClosestOwnedRoom = () => undefined;
global.abilityPower = () => 0;
global.log = {d() {}, a() {}, e() {}};
delete global.world;

const BASE_TICK = 100;
const BASE_TTL = 1000;

function makeCreep(name, role, roomName) {
    const creep = {
        name: name,
        my: true,
        spawning: false,
        body: [{type: 'work'}, {type: 'move'}],
        room: {name: roomName},
        memory: {role: role, colony: roomName},
    };
    // Model real Screeps: ticksToLive decrements each tick, so the absolute
    // expiry (Game.time + ttl) stays constant for an unchanged creep.
    Object.defineProperty(creep, 'ticksToLive', {
        enumerable: true,
        get() { return BASE_TTL - (Game.time - BASE_TICK); },
    });
    return creep;
}

global.Game = {
    time: BASE_TICK,
    cpu: {getUsed: () => 0},
    map: {getRoomLinearDistance: () => 1},
    creeps: {
        'h1': makeCreep('h1', 'harvester', 'W1N1'),
        'h2': makeCreep('h2', 'harvester', 'W1N1'),
        'u1': makeCreep('u1', 'upgrader', 'W1N1'),
    },
};
global.Memory = {};

const spawnCounts = require(path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnCounts.js'));

// First prime: one full rebuild.
spawnCounts.primeCreepCounts();
const stats = spawnCounts._testStatsForTest();
check(stats.fullRebuilds === 1, 'first prime performs exactly one full rebuild');
const scansAfterPrime = stats.countsScans;

// Wrap the counts object so any enumeration (ownKeys) is detected. The
// incremental path may read/write individual keys but must never iterate.
const cache = spawnCounts._cacheForTest();
let ownKeysCalls = 0;
cache.counts = new Proxy(cache.counts, {
    ownKeys(target) {
        ownKeysCalls++;
        return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
        return Object.getOwnPropertyDescriptor(target, prop);
    },
});

// Consecutive tick: must stay incremental.
Game.time = BASE_TICK + 1;
spawnCounts.primeCreepCounts();

check(stats.fullRebuilds === 1, 'consecutive tick does not call fullRebuildCreepCountCache');
check(stats.countsScans === scansAfterPrime, 'per-tick path does not run the counts integrity scan');
check(ownKeysCalls === 0, 'per-tick path does not iterate counts');

// Count entries must be plain data: no own getters and no prototype getters.
// (PR #759 moved minTTL/minTTLAtDest onto a shared prototype and regressed the
// CPU bucket; the hot path derives TTL from minExpiry - Game.time instead.)
const sampleCounts = cache.counts;
const sampleKey = Object.keys(sampleCounts)[0];
const sample = sampleCounts[sampleKey];
check(!!sample, 'counts has at least one entry after the consecutive tick');
check(sample && !Object.prototype.hasOwnProperty.call(sample, 'minTTL')
    && !Object.prototype.hasOwnProperty.call(sample, 'minTTLAtDest'),
    'count entries have no own minTTL/minTTLAtDest getters');
check(sample && Object.getPrototypeOf(sample) === Object.prototype,
    'count entries are plain objects (no shared prototype getters)');

// Sanity: the count is still readable and correct.
check(spawnCounts.getCreepCount('W1N1', 'harvester') === 2, 'harvester count survives the consecutive tick');

Module._load = origLoad;

if (failed) {
    console.error(failed + ' failed, ' + passed + ' passed');
    process.exit(1);
}
console.log(passed + ' passed');
