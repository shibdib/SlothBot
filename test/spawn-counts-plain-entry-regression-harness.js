'use strict';
/*
 * Regression for the PR #759 CPU rollback (bug-20261224-104346010).
 *
 * Count entries must stay plain data (no shared prototype, no TTL getters),
 * recomputing a key must reuse its entry in place, and a consecutive-tick
 * update must neither call fullRebuildCreepCountCache nor enumerate `counts`.
 * Run: node test/spawn-counts-plain-entry-regression-harness.js
 */

const path = require('path');
const Module = require('module');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('ok   - ' + msg);
    } else {
        failed++;
        console.error('FAIL - ' + msg);
    }
}

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'module.bodyGenerator') {
        return class BodyGenerator {
            generateBody() { return {body: []}; }
        };
    }
    if (request === 'hcCombatAdapt') {
        return {
            launchPull: () => 0,
            decayLevel: (level, at) => ({level: level, at: at}),
        };
    }
    return origLoad.apply(this, arguments);
};

global.CARRY = 'carry';
global.CARRY_CAPACITY = 50;
global.MAX_LEVEL = 8;
global.findClosestOwnedRoom = () => undefined;
global.abilityPower = () => 0;
global.log = {d() {}, a() {}, e() {}};

const BASE_TICK = 100;
const BASE_TTL = 1000;
const NAMES = ['h1', 'h2', 'h3'];

function makeCreep(name, ttl) {
    return {
        name: name,
        id: name,
        my: true,
        spawning: false,
        ticksToLive: ttl,
        body: [{type: 'work'}, {type: 'move'}],
        room: {name: 'W1N1'},
        memory: {role: 'harvester', colony: 'W1N1'},
    };
}

// Absolute expiry is constant for an unchanged creep: ttl falls as time rises.
function creepsAt(time, names) {
    const out = {};
    for (const n of names) out[n] = makeCreep(n, BASE_TTL - (time - BASE_TICK));
    return out;
}

function setTime(time, creeps) {
    global.Game = {
        time: time,
        cpu: {getUsed: () => 0},
        map: {getRoomLinearDistance: () => 1},
        creeps: creeps,
        getObjectById: () => null,
    };
}

setTime(BASE_TICK, creepsAt(BASE_TICK, NAMES));
global.Memory = {};

const mod = require(path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnCounts.js'));
const stats = mod._testStatsForTest();
const cache = mod._cacheForTest();
const KEY = 'harvester_W1N1_noDest_noOp';

mod.primeCreepCounts();
check(stats.fullRebuilds === 1, 'first prime performs exactly one full rebuild');
check(mod.getCreepCount('W1N1', 'harvester') === 3, 'harvester count is 3 after prime');

const entry = cache.counts[KEY];
check(!!entry && Object.getPrototypeOf(entry) === Object.prototype,
    'count entry is a plain object, not a prototype-chained entry (PR #759)');
check(!!entry && !('minTTL' in entry) && !('minTTLAtDest' in entry),
    'count entry has no minTTL/minTTLAtDest getters');

// Trap enumeration of counts: the per-tick path must not iterate it.
let ownKeysCalls = 0;
const rawCounts = cache.counts;
cache.counts = new Proxy(rawCounts, {
    ownKeys(target) {
        ownKeysCalls++;
        return Reflect.ownKeys(target);
    },
});

// Consecutive tick with no membership change.
const rebuildsBeforeConsecutive = stats.fullRebuilds;
setTime(BASE_TICK + 1, creepsAt(BASE_TICK + 1, NAMES));
ownKeysCalls = 0;
mod.primeCreepCounts();
check(stats.fullRebuilds === rebuildsBeforeConsecutive,
    'consecutive-tick update does not call fullRebuildCreepCountCache');
check(ownKeysCalls === 0, 'consecutive-tick update does not iterate counts');
check(mod.getCreepCount('W1N1', 'harvester') === 3, 'count still 3 on the consecutive tick');

// A creep dies: the key is recomputed and its entry is reused in place.
const before = cache.counts[KEY];
const rebuildsBeforeDirty = stats.fullRebuilds;
setTime(BASE_TICK + 2, creepsAt(BASE_TICK + 2, ['h1', 'h2']));
ownKeysCalls = 0;
mod.primeCreepCounts();
check(stats.fullRebuilds === rebuildsBeforeDirty,
    'dirty-tick update does not call fullRebuildCreepCountCache');
check(ownKeysCalls === 0, 'dirty-tick update does not iterate counts');
check(mod.getCreepCount('W1N1', 'harvester') === 2, 'count drops to 2 after a creep dies');
check(cache.counts[KEY] === before, 'recompute reuses the existing entry in place');
check(Object.getPrototypeOf(cache.counts[KEY]) === Object.prototype,
    'reused entry remains plain data');

cache.counts = rawCounts;

// Explicit invalidation is still the one path to a full rebuild.
mod.invalidateCreepCountCache();
const rebuildsBeforeInvalidate = stats.fullRebuilds;
mod.primeCreepCounts();
check(stats.fullRebuilds === rebuildsBeforeInvalidate + 1,
    'explicit invalidation performs exactly one full rebuild');

Module._load = origLoad;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn-counts-plain-entry-regression-harness ok');
