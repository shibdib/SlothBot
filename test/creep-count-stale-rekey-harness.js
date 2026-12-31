'use strict';
/*
 * Idle reuse / forming waitFor must rekey the count cache incrementally,
 * not force a full 480-creep census rebuild.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/creep-count-stale-rekey-harness.js
 */
require('./screeps-globals');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'module.bodyGenerator') {
        return function BodyGenerator() {
            this.generateBody = function () { return {body: []}; };
        };
    }
    if (id === 'hcCombatAdapt') {
        return {
            launchPull: function () { return 0; },
            decayLevel: function (level) { return {level: level}; },
        };
    }
    return origRequire.apply(this, arguments);
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 50, 'full Screeps constants are preloaded');

function loadMod() {
    const p = path.join(ROOT, 'default/modules/spawning/spawnCounts.js');
    delete require.cache[require.resolve(p)];
    return require(p);
}

function makeCreeps(n) {
    const creeps = {};
    for (let i = 0; i < n; i++) {
        const name = 'c' + i;
        creeps[name] = {
            name: name,
            id: 'id' + name,
            my: true,
            spawning: false,
            memory: {role: i % 3 === 0 ? 'hauler' : 'remoteHauler', colony: 'E1N1', destination: 'E2N1'},
            body: new Array(20),
            room: {name: 'E1N1'},
            ticksToLive: 1000 + i,
        };
    }
    return creeps;
}

function setGame(tick, creeps) {
    global.Game = {
        time: tick,
        creeps: creeps,
        rooms: {},
        map: {getRoomLinearDistance: function () { return 1; }},
        cpu: {getUsed: function () { return 0; }},
        getObjectById: function () { return null; },
    };
    global.Memory = {targetRooms: {}};
}

const inc = loadMod();
const full = loadMod();
const creeps = makeCreeps(80);
setGame(10, creeps);
inc.invalidateCreepCountCache();
full.invalidateCreepCountCache();
inc.primeCreepCounts();
full.primeCreepCounts();
const afterPrime = inc._testStatsForTest().fullRebuilds;
assert(afterPrime === 1, 'first prime is one full rebuild, got ' + afterPrime);

creeps.c0.memory.role = 'builder';
creeps.c0.memory.destination = 'E3N3';
setGame(10, creeps);
inc.markCreepCountStale();
inc.primeCreepCounts();
assert(inc._testStatsForTest().fullRebuilds === afterPrime,
    'markCreepCountStale does not full-rebuild, rebuilds=' + inc._testStatsForTest().fullRebuilds);

full.invalidateCreepCountCache();
full.primeCreepCounts();
const incCache = inc._cacheForTest();
const fullCache = full._cacheForTest();
assert(JSON.stringify(Object.keys(incCache.counts).sort()) === JSON.stringify(Object.keys(fullCache.counts).sort()),
    'incremental rekey has the same count keys as a full rebuild');
assert(inc.getCreepCount(undefined, 'builder', 'E3N3') === 1, 'reassigned creep counts as builder');
assert(inc.getCreepCount(undefined, 'builder', 'E3N3') === full.getCreepCount(undefined, 'builder', 'E3N3'),
    'reassigned builder count matches a full rebuild');

const idleSrc = require('fs').readFileSync(path.join(ROOT, 'default/modules/spawning/idleReuse.js'), 'utf8');
assert(idleSrc.indexOf('markCreepCountStale') !== -1, 'idle reuse marks the count cache stale instead of a full rebuild');
assert(idleSrc.indexOf('invalidateCreepCountCache') === -1, 'idle reuse no longer invalidates the whole census');
const queueSrc = require('fs').readFileSync(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'), 'utf8');
assert(queueSrc.indexOf('markCreepCountStale') !== -1, 'forming waitFor bump marks the count cache stale');

if (failed) {
    console.error('creep-count-stale-rekey-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('creep-count-stale-rekey-harness: PASS');
process.exit(0);
