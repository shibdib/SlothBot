/*
 * Regression coverage for consecutive-tick count updates and the PR #759 CPU
 * rollback. Run directly with:
 * node test/spawn-counts-steady-state-regression-harness.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function assert(condition, message) {
    if (!condition) throw new Error(message);
}

const Game = {
    time: 1,
    cpu: {getUsed: () => 0},
    creeps: {},
    getObjectById: () => null,
    map: {getRoomLinearDistance: () => 0}
};
const Memory = {targetRooms: {}};

function makeCreep(ttl) {
    return {
        name: 'harvester-1',
        id: 'harvester-1',
        my: true,
        spawning: false,
        ticksToLive: ttl,
        body: [{type: 'move'}, {type: 'work'}],
        room: {name: 'W1N1'},
        memory: {role: 'harvester', colony: 'W1N1', misc: {}}
    };
}

Game.creeps = {'harvester-1': makeCreep(100)};

const moduleUnderTest = {exports: {}};
const context = {
    module: moduleUnderTest,
    exports: moduleUnderTest.exports,
    require(id) {
        if (id === 'module.bodyGenerator') return class {};
        if (id === 'hcCombatAdapt') {
            return {launchPull: () => 0, decayLevel: () => ({level: 0})};
        }
        throw new Error(`Unexpected require: ${id}`);
    },
    Game,
    Memory,
    console
};
context.global = context;

const filename = path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnCounts.js');
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), context, {filename});
const countsModule = moduleUnderTest.exports;

// The first prime is the one permitted automatic full rebuild.
countsModule.primeCreepCounts();
const cache = countsModule._cacheForTest();
const stats = countsModule._testStatsForTest();
assert(stats.fullRebuilds === 1, 'the first prime should perform one full rebuild');

const rawCounts = cache.counts;
const keys = Object.keys(rawCounts);
assert(keys.length > 0, 'the fixture should produce count buckets');
const key = keys[0];
const originalEntry = rawCounts[key];

// Property writes and lookups are allowed; enumeration of the counts bucket is
// not. This catches direct for-in/Object.keys/Object.values regression paths.
let countsEnumerations = 0;
const observedCounts = new Proxy(rawCounts, {
    ownKeys(target) {
        countsEnumerations++;
        return Reflect.ownKeys(target);
    }
});
cache.counts = observedCounts;

const fullRebuildsBefore = stats.fullRebuilds;
const integrityScansBefore = stats.countsScans;

// Recreate the creep object as the game does each tick. Moving its expiry by an
// extra tick dirties its buckets, so this exercises recomputation as well as the
// consecutive-tick update path.
Game.time = 2;
Game.creeps = {'harvester-1': makeCreep(98)};
countsModule.primeCreepCounts();

assert(stats.fullRebuilds === fullRebuildsBefore,
    'a consecutive-tick update must not call fullRebuildCreepCountCache');
assert(stats.countsScans === integrityScansBefore,
    'the steady-state update must not run the exhaustive integrity scan');
assert(countsEnumerations === 0,
    'the steady-state update must not enumerate the counts bucket');
assert(cache.counts === observedCounts,
    'a consecutive-tick update must not replace the counts bucket via a rebuild');

// Guard the rollback cause as well: recomputation reuses a plain data entry and
// never allocates Object.create/prototype or per-entry TTL getter closures.
assert(rawCounts[key] === originalEntry,
    'recomputing an existing key must reuse its stable count entry');
assert(!Object.prototype.hasOwnProperty.call(originalEntry, 'minTTL')
    && !Object.prototype.hasOwnProperty.call(originalEntry, 'minTTLAtDest'),
    'count entries must not own per-entry TTL getters');
const prototype = Object.getPrototypeOf(originalEntry);
const prototypeHasGetters = prototype && (
    Object.getOwnPropertyDescriptor(prototype, 'minTTL')
    || Object.getOwnPropertyDescriptor(prototype, 'minTTLAtDest'));
assert(!prototypeHasGetters,
    'count entries must not reintroduce PR #759 prototype TTL getters');

// Explicit invalidation remains the supported way to request a full rebuild.
countsModule.invalidateCreepCountCache();
countsModule.primeCreepCounts();
assert(stats.fullRebuilds === fullRebuildsBefore + 1,
    'explicit invalidation should still perform exactly one full rebuild');

console.log('PASS spawn-counts steady-state regression: no consecutive-tick rebuild or counts scan');
