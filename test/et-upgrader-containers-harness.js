'use strict';
/**
 * sourceAudit pad energy matches Game.getObjectById, using room.containers when
 * the id is in that list. upgraderWorkIn sums the same WORK from world.colonyCreeps
 * + militaryCreeps as from Game.creeps.
 *
 * Run: node test/et-upgrader-containers-harness.js
 */

require('./screeps-resolve');

const path = require('path');
const Module = require('module');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'tools.profiler') {
        return {registerObject() {}, registerFN: (fn) => fn, registerClass() {}};
    }
    return origRequire.apply(this, arguments);
};

global.Game = {time: 100, creeps: {}, getObjectById: (id) => live[id] || null};
global.RESOURCE_ENERGY = 'energy';
global.ENERGY_REGEN_TIME = 300;
global.SOURCE_ENERGY_CAPACITY = 3000;
global.CONTAINER_CAPACITY = 2000;
global.WORK = 'work';

const live = {};
const et = require(path.join(__dirname, '..', 'default', 'modules', 'module.energyTracker.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function pad(id, energy) {
    const s = {id: id, store: {energy: energy}};
    live[id] = s;
    return s;
}

function source(id, energy, containerId, extra) {
    return Object.assign({
        id: id,
        energy: energy,
        energyCapacity: 3000,
        ticksToRegeneration: 200,
        memory: {container: containerId},
    }, extra || {});
}

const c1 = pad('c1', 1800);
const c2 = pad('c2', 500);
const room = {
    name: 'W1N1',
    sources: [
        source('s1', 3000, 'c1'),
        source('s2', 10, 'c2'),
        source('s3', 3000, 'missing'),
    ],
    containers: [c1, c2],
};

const harvested = new Set(['s2']);
const audit = et.sourceAudit(room, harvested, null);
assert(audit.pot === 30, 'three 3000 sources are 10 each, got ' + audit.pot);
assert(audit.idle === 2, 's1 and s3 are idle, s2 was harvested, got ' + audit.idle);
assert(audit.cont === 2300, 'pad energy is 1800+500, got ' + audit.cont);
assert(audit.padFull === 1, 'only c1 is >= 90% of 2000, got ' + audit.padFull);
assert(room._etContMap.c1 === c1, 'container map reused the room.containers object');

const c3 = pad('c3', 2000);
const offList = {
    name: 'W2N2',
    sources: [source('s4', 100, 'c3')],
    containers: [],
};
const off = et.sourceAudit(offList, null, null);
assert(off.cont === 2000, 'getObjectById fallback still finds a pad not in room.containers');

function upg(name, roomName, work, extra) {
    return Object.assign({
        name: name,
        spawning: false,
        pos: {roomName: roomName},
        memory: {role: 'upgrader'},
        getActiveBodyparts: (p) => (p === 'work' ? work : 0),
    }, extra || {});
}

const u1 = upg('u1', 'W1N1', 15);
const u2 = upg('u2', 'W1N1', 8);
const u3 = upg('u3', 'W2N2', 5);
const hauler = {name: 'h1', spawning: false, pos: {roomName: 'W1N1'}, memory: {role: 'hauler'},
    getActiveBodyparts: () => 0};
Game.creeps = {u1: u1, u2: u2, u3: u3, h1: hauler};

const fromGame = et.upgraderWorkIn('W1N1');
assert(fromGame === 23, 'Game.creeps path sums W1N1 WORK, got ' + fromGame);
assert(et.upgraderWorkIn('W2N2') === 5, 'W2N2 WORK from Game.creeps');
assert(et.upgraderWorkIn('W9N9') === 0, 'missing room is 0');

Game.time += 1;
global.world = {
    colonyCreeps: {
        W1N1: [u1, u2, hauler],
        W2N2: [u3],
    },
    militaryCreeps: [upg('u4', 'W1N1', 2, {memory: {role: 'upgrader', military: true}})],
};
Game.creeps = {};
const fromWorld = et.upgraderWorkIn('W1N1');
assert(fromWorld === 25, 'world partition includes colony + military upgraders, got ' + fromWorld);
assert(et.upgraderWorkIn('W2N2') === 5, 'W2N2 WORK from world partition');

Game.time += 1;
global.world = {colonyCreeps: {W1N1: [u1]}, militaryCreeps: []};
assert(et.upgraderWorkIn('W1N1') === 15, 'next tick rebuilds from the live partition');

if (failed) {
    console.error('et-upgrader-containers-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('et-upgrader-containers-harness: all assertions passed');
