/*
 * Same-tick spawn: a creep that spawnCreep just accepted must count toward
 * its slot before it appears in Game.creeps. No Screeps VM.
 * Run: node test/spawn-pending-count-harness.js
 */

'use strict';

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
    if (id === 'tools.profiler') {
        return {
            registerFN: function (fn) { return fn; },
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

global.Game = {
    time: 100,
    creeps: {},
    map: {getRoomLinearDistance: function () { return 1; }},
    cpu: {getUsed: function () { return 0; }},
};
global.Memory = {};

const spawnCounts = require(path.join(ROOT, 'default/modules/spawning/spawnCounts.js'));
const {getCreepCount, creepExpiringSoon, notePendingSpawn} = spawnCounts;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function harvesterMemory() {
    return {
        role: 'remoteHarvester',
        colony: 'W1N1',
        destination: 'W2N1',
        assignment: 'S1',
        other: {source: 'S1'},
    };
}

function parts(n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push('work');
    return out;
}

// (a) one live harvester, counted and near expiry
Game.creeps = {
    rHa1: {
        name: 'rHa1',
        my: true,
        spawning: false,
        memory: harvesterMemory(),
        body: parts(30),
        room: {name: 'W2N1'},
        ticksToLive: 50,
    },
};
assert(getCreepCount(undefined, 'remoteHarvester', 'W2N1', undefined, undefined, 'S1') === 1,
    'a live harvester counts as 1');
assert(creepExpiringSoon(undefined, 'remoteHarvester', 'W2N1', undefined, 'W1N1', 'S1') === true,
    'a harvester with 50 ticks left is expiring');

// (b) same tick: a pending spawn is counted at once
notePendingSpawn('rHa2', harvesterMemory(), new Array(30).fill('work'), 'W1N1');
assert(getCreepCount(undefined, 'remoteHarvester', 'W2N1', undefined, undefined, 'S1') === 2,
    'a pending spawn counts in the same tick');
assert(getCreepCount(undefined, 'remoteHarvester', 'W2N1', undefined, undefined, 'S1') === 2,
    'a repeated same-tick lookup still counts the pending spawn');

// (c) next tick: cache rebuilds from Game.creeps
Game.time++;
assert(getCreepCount(undefined, 'remoteHarvester', 'W2N1', undefined, undefined, 'S1') === 1,
    'the count rebuilds from Game.creeps next tick');

// (e) incremental tick after a pending spawn drops the pending creep
notePendingSpawn('rHa3', harvesterMemory(), new Array(30).fill('work'), 'W1N1');
assert(getCreepCount(undefined, 'remoteHarvester', 'W2N1', undefined, undefined, 'S1') === 2,
    'a second pending spawn counts in the same tick');
Game.time++;
Game.creeps.rHa1.ticksToLive = 49;
assert(getCreepCount(undefined, 'remoteHarvester', 'W2N1', undefined, undefined, 'S1') === 1,
    'a pending spawn is not carried into the next tick');
assert(creepExpiringSoon(undefined, 'remoteHarvester', 'W2N1', undefined, 'W1N1', 'S1') === true,
    'the live harvester is still expiring after the incremental tick');

// (d) bad input fails soft
let threw = false;
try {
    notePendingSpawn('bad', undefined, [], 'W1N1');
} catch (e) {
    threw = true;
}
assert(!threw, 'notePendingSpawn does not throw on bad memory');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('OK spawn-pending-count');
