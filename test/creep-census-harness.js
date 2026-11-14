/*
 * Spawn census skip rules, and the planner headroom gate. The census is one
 * Game.creeps walk inside updateCreepCountCache (not the World constructor).
 * Run: node test/creep-census-harness.js
 */
'use strict';

const assert = require('assert');
const path = require('path');
const Module = require('module');

const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'module.bodyGenerator') return function BodyGenerator() {};
    if (id === 'hcCombatAdapt') {
        return {
            launchPull: function () { return 0; },
            decayLevel: function () { return {level: 0, at: 0}; },
        };
    }
    return origRequire.apply(this, arguments);
};

global.Game = {
    time: 5000,
    cpu: {
        limit: 292,
        tickLimit: 500,
        bucket: 10000,
        getUsed: function () { return 10; },
    },
    map: {getRoomLinearDistance: function () { return 2; }},
    getObjectById: function () { return null; },
    creeps: {},
};
global.Memory = {targetRooms: {}};

const counts = require(path.join(__dirname, '../default/modules/spawning/spawnCounts.js'));
const planState = require(path.join(__dirname, '../default/modules/roomPlanner/planState.js'));

function creep(name, memory, extra) {
    return Object.assign({
        name: name,
        id: name,
        my: true,
        spawning: false,
        ticksToLive: 1400,
        body: [{type: 'move'}, {type: 'carry'}, {type: 'work'}],
        room: {name: memory.room || 'E31S16'},
        memory: memory,
    }, extra);
}

function fixture() {
    return {
        h1: creep('h1', {role: 'hauler', colony: 'E31S16'}),
        rh1: creep('rh1', {
            role: 'remoteHauler',
            colony: 'E31S16',
            destination: 'E31S15',
            other: {source: 's1', remoteRoom: 'E31S15'},
        }),
        rm1: creep('rm1', {
            role: 'remoteHarvester',
            colony: 'E31S16',
            destination: 'E31S15',
            other: {source: 's1'},
        }),
        rm2: creep('rm2', {
            role: 'remoteHarvester',
            colony: 'E31S16',
            destination: 'E31S15',
            other: {source: 's1'},
        }),
        rs1: creep('rs1', {
            role: 'reserver',
            colony: 'E31S16',
            destination: 'E31S15',
        }),
        u1: creep('u1', {role: 'upgrader', colony: 'E31S16'}),
        rec1: creep('rec1', {role: 'hauler', colony: 'E31S16', recycling: true}),
        mil1: creep('mil1', {role: 'longbow', colony: 'E31S16', idleMil: true, military: true}),
        foe: creep('foe', {role: 'hauler', colony: 'E31S16'}, {my: false}),
        sq1: creep('sq1', {
            role: 'longbow',
            leader: true,
            colony: 'E31S16',
            destination: 'E33S16',
            operation: 'roomDenial',
            squadMembers: [],
            misc: {waitFor: 4, sealed: true, committedSize: 4},
        }),
    };
}

const room = {name: 'E31S16'};
Game.creeps = fixture();
counts.invalidateCreepCountCache();
counts.primeCreepCounts();

assert.strictEqual(counts.getCreepCount(room, 'hauler'), 1, 'recycling and enemy haulers are not live');
assert.strictEqual(counts.getCreepCount(undefined, 'remoteHarvester', 'E31S15'), 2);
assert.strictEqual(counts.getRemoteHarvesterForSource('s1').name, 'rm2', 'later harvester on a source wins');
assert.strictEqual(counts.getCreepCount(undefined, 'longbow', 'E33S16', 'roomDenial'), 0, 'short squad does not fill the cap');
assert.strictEqual(counts.getCreepCount(room, 'longbow'), 0, 'idle military is not a live longbow');

const scan = counts.getColonyRemoteCreepScan().E31S16;
assert.deepStrictEqual(scan.harvesters.map(creep => creep.name), ['rm1', 'rm2']);
assert.deepStrictEqual(scan.haulersBySource.s1.map(creep => creep.name), ['rh1']);
assert.deepStrictEqual([...scan.occupiedSources].sort(), ['s1']);
assert.deepStrictEqual([...scan.liveRemoteRooms].sort(), ['E31S15']);

Game.creeps = {};
counts.primeCreepCounts();
assert.strictEqual(counts.getCreepCount(room, 'hauler'), 1, 'a finished census does not walk again this tick');

Game.time = 5001;
let used = 100;
Game.cpu.getUsed = function () { return used; };
planState.beginPlannerCpu();
assert.strictEqual(planState.heavyPhaseBlocked(), false, '100 used of 292 can start a heavy phase');
used = 260;
planState.beginPlannerCpu();
assert.strictEqual(planState.plannerShouldStop(), false, 'headroom gate is not the mid-pass stop');
assert.strictEqual(planState.heavyPhaseBlocked(), true, '260 used has less than 40 headroom');
used = 100;
planState.beginPlannerCpu();
used = 140;
assert.strictEqual(planState.plannerShouldStop(), true, 'soft budget still stops a phase that started');
used = 300;
assert.strictEqual(planState.plannerShouldStop(), true, 'over the account limit stops');

console.log('creep-census-harness ok');
