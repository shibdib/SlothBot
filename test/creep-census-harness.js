/*
 * The spawn census used to walk Game.creeps on its own. It now fills from
 * the same per-creep rules during another walk. Both entry points must match,
 * and a finished census must not rebuild when the creep list changes.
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

function fillByWalk(creeps) {
    counts.invalidateCreepCountCache();
    assert.strictEqual(counts.beginCreepCensus(), true);
    for (const name in creeps) counts.noteCreepCensus(creeps[name]);
    assert.strictEqual(counts.finishCreepCensus(), true);
}

function fillByScan(creeps) {
    counts.invalidateCreepCountCache();
    Game.creeps = creeps;
    counts.primeCreepCounts();
}

const creeps = fixture();
fillByScan(creeps);
const scanned = counts.censusSnapshot();
fillByWalk(creeps);
const walked = counts.censusSnapshot();
assert.deepStrictEqual(walked, scanned, 'walk census and full scan diverged');

assert.strictEqual(walked.harvesters.s1, 'rm2', 'later harvester on a source wins');
assert.deepStrictEqual(walked.scan.E31S16.harvesters, ['rm1', 'rm2']);
assert.deepStrictEqual(walked.scan.E31S16.haulersBySource.s1, ['rh1']);
assert.deepStrictEqual(walked.scan.E31S16.occupiedSources, ['s1']);
assert.deepStrictEqual(walked.scan.E31S16.liveRemoteRooms, ['E31S15']);
assert.strictEqual(walked.counts.remoteHarvester_E31S15_noOp.count, 2);
assert.strictEqual(walked.counts.hauler_E31S16_noDest_noOp.count, 1, 'recycling hauler is not a live hauler');
assert.strictEqual(walked.counts.longbow_E33S16_roomDenial, undefined, 'short squad does not fill the cap');
assert.ok(!Object.keys(walked.counts).some(key => key.indexOf('foe') !== -1));

Game.creeps = {};
counts.primeCreepCounts();
assert.deepStrictEqual(counts.censusSnapshot(), walked, 'a finished census must not walk again');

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
