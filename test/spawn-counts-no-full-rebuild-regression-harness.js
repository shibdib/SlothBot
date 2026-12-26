/*
 * Regression harness for bug-20261224-104346010 / PR #759 rollback.
 *
 * PR #759 moved count entries onto a shared prototype with getters via
 * Object.create(COUNT_ENTRY_PROTO). That allocated a prototype-chained
 * entry on every recompute and regressed the CPU bucket below its steady
 * floor (6834 < 7000), so it was rolled back.
 *
 * This harness asserts the fixed behavior:
 *  - count entries are plain data objects (Object.prototype, no own or
 *    inherited minTTL/minTTLAtDest getters) and are reused in place;
 *  - a consecutive-tick (and a skipped-tick) update does NOT call
 *    fullRebuildCreepCountCache;
 *  - the per-tick path does NOT iterate `counts` (no ownKeys trap);
 *  - explicit invalidation still does exactly one full rebuild.
 *
 * Run: node test/spawn-counts-no-full-rebuild-regression-harness.js
 */
'use strict';

const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'module.bodyGenerator') {
        return class FakeBodyGenerator {
            generateBody() { return {body: [{type: 'MOVE'}]}; }
        };
    }
    if (request === 'hcCombatAdapt') {
        return {
            launchPull: () => 0,
            decayLevel: (level, at) => ({level: level, at: at})
        };
    }
    if (request === 'remoteMining') {
        return {
            getMiningRouteRooms: () => null,
            skGuardReplaceLead: (bodyLen, travel, fallback) => fallback,
            skMeasuredTravel: () => 0,
            skReplacementInFlight: () => false,
            SK_GUARD_BODY_PARTS: 50
        };
    }
    return originalLoad.apply(this, arguments);
};

let failures = 0;
function assert(cond, msg) {
    if (cond) {
        console.log('ok   - ' + msg);
    } else {
        failures++;
        console.error('FAIL - ' + msg);
    }
}

global.CARRY = 'CARRY';
global.CARRY_CAPACITY = 50;
global.MAX_LEVEL = 8;
global.world = undefined;
global.Memory = {};
global.Game = {
    time: 1000,
    cpu: {getUsed: () => 0},
    creeps: {},
    map: {getRoomLinearDistance: () => 0},
    getObjectById: () => undefined
};

function makeCreep(name, ttl) {
    return {
        name: name,
        id: name + '_id',
        my: true,
        spawning: false,
        ticksToLive: ttl,
        body: [{type: 'MOVE'}, {type: 'WORK'}],
        room: {name: 'W1N1'},
        memory: {role: 'harvester', colony: 'W1N1', destination: 'W1N1'}
    };
}

function decayAll(by) {
    for (const name in global.Game.creeps) {
        global.Game.creeps[name].ticksToLive -= by;
    }
}

global.Game.creeps = {
    c1: makeCreep('c1', 100),
    c2: makeCreep('c2', 120),
    c3: makeCreep('c3', 140)
};

const spawnCountsPath = require.resolve('../default/modules/spawning/spawnCounts.js');
delete require.cache[spawnCountsPath];
const mod = require(spawnCountsPath);
const cache = mod._cacheForTest();
const stats = mod._testStatsForTest();
const sampleKey = 'harvester_W1N1_noDest_noOp';

// First prime: exactly one full rebuild, plain-data entries.
mod.primeCreepCounts();
assert(stats.fullRebuilds === 1, 'first prime performs one full rebuild');
assert(mod.getCreepCount('W1N1', 'harvester') === 3, 'count is 3 after prime');

const sample = cache.counts[sampleKey];
assert(!!sample && sample.count === 3, 'sample count entry exists with count 3');
assert(Object.getPrototypeOf(sample) === Object.prototype,
    'count entry is a plain object, not Object.create(prototype) (PR #759)');
assert(!Object.prototype.hasOwnProperty.call(sample, 'minTTL')
    && !Object.prototype.hasOwnProperty.call(sample, 'minTTLAtDest'),
    'count entry has no per-entry minTTL getters');
assert(sample.minTTL === undefined && sample.minTTLAtDest === undefined,
    'count entry has no prototype minTTL getters (plain data only)');

// Wrap counts so any iteration (ownKeys) on the per-tick path is visible.
let ownKeysCalls = 0;
const origCounts = cache.counts;
cache.counts = new Proxy(origCounts, {
    ownKeys(target) {
        ownKeysCalls++;
        return Reflect.ownKeys(target);
    }
});

// Consecutive tick: no full rebuild, no counts iteration.
global.Game.time = 1001;
decayAll(1);
ownKeysCalls = 0;
const rebuildsBeforeConsecutive = stats.fullRebuilds;
mod.primeCreepCounts();
assert(stats.fullRebuilds === rebuildsBeforeConsecutive,
    'consecutive-tick update does not call fullRebuildCreepCountCache');
assert(ownKeysCalls === 0, 'consecutive-tick update does not iterate counts');
assert(mod.getCreepCount('W1N1', 'harvester') === 3, 'count still 3 on consecutive tick');
assert(ownKeysCalls === 0, 'getCreepCount on same tick does not iterate counts');

// Skipped tick: still incremental, no full rebuild, no counts iteration.
global.Game.time = 1006;
decayAll(5);
ownKeysCalls = 0;
const rebuildsBeforeSkipped = stats.fullRebuilds;
mod.primeCreepCounts();
assert(stats.fullRebuilds === rebuildsBeforeSkipped,
    'skipped-tick update does not call fullRebuildCreepCountCache');
assert(ownKeysCalls === 0, 'skipped-tick update does not iterate counts');

// Dirty tick (a creep dies): entry is reused in place, not reallocated.
const entryBefore = cache.counts[sampleKey];
delete global.Game.creeps.c3;
global.Game.time = 1007;
decayAll(1);
ownKeysCalls = 0;
const rebuildsBeforeDirty = stats.fullRebuilds;
mod.primeCreepCounts();
assert(stats.fullRebuilds === rebuildsBeforeDirty,
    'dirty-tick update does not call fullRebuildCreepCountCache');
assert(ownKeysCalls === 0, 'dirty-tick update does not iterate counts');
assert(mod.getCreepCount('W1N1', 'harvester') === 2, 'count drops to 2 after a creep dies');
const entryAfter = cache.counts[sampleKey];
assert(entryAfter === entryBefore,
    'recompute reuses the existing plain entry in place (no per-recompute allocation)');
assert(Object.getPrototypeOf(entryAfter) === Object.prototype
    && entryAfter.minTTL === undefined,
    'reused entry remains plain data with no prototype getters');

// Sanity: explicit invalidation still triggers exactly one full rebuild,
// proving the counter above would catch an unwanted rebuild.
mod.invalidateCreepCountCache();
const rebuildsBeforeInvalidate = stats.fullRebuilds;
mod.primeCreepCounts();
assert(stats.fullRebuilds === rebuildsBeforeInvalidate + 1,
    'explicit invalidation performs exactly one full rebuild');
assert(mod.getCreepCount('W1N1', 'harvester') === 2, 'count still correct after full rebuild');

if (failures) {
    console.error(failures + ' failure(s)');
    process.exit(1);
}
console.log('all regression checks passed');
