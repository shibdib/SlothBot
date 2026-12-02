/*
 * Same-tick owned-room locateEnergy miss is shared across haulers whose free
 * capacity is at least as large as the miss that already ran.
 * Run: node test/hauler-noenergy-sfl-harness.js
 */

'use strict';

require('./screeps-resolve');

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    'module.lowPower': {isOn: function () { return false; }, workerShouldIdle: function () { return false; }},
    spawnFlow: {towerFillFloor: function () { return 0; }, closestTowerUnder: function () { return null; }, spawnEnergyHungry: function () { return false; }},
    spawnHub: {roomHaulerBurstCount: function () { return 1; }, burstTenderRole: function () { return 'keep'; }},
    'role.labTech': {planHaulerDuty: function () { return null; }, noteEdCount: function () {}},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.Game = {time: 1000};
global.RESOURCE_ENERGY = 'energy';
global.ICONS = {haul: 'H'};

const RoleHauler = require(path.join(ROOT, 'default/roles/role.hauler.js'));
const knownNoEnergy = RoleHauler.knownNoEnergy;
const noteNoEnergy = RoleHauler.noteNoEnergy;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const room = {name: 'W1', controller: {my: true}};
assert(!knownNoEnergy(room, 100), 'empty tick is not a known miss');
noteNoEnergy(room, 200);
assert(knownNoEnergy(room, 200), 'same free capacity shares the miss');
assert(knownNoEnergy(room, 400), 'larger free capacity shares the miss');
assert(!knownNoEnergy(room, 100), 'smaller free capacity still searches');
noteNoEnergy(room, 50);
assert(knownNoEnergy(room, 50), 'a tighter miss lowers the floor');
assert(knownNoEnergy(room, 100), 'previous smaller search now shares');

Game.time = 1001;
assert(!knownNoEnergy(room, 400), 'next tick drops the share');

const other = {name: 'W2', controller: {my: true}};
Game.time = 1002;
noteNoEnergy(room, 100);
assert(!knownNoEnergy(other, 100), 'rooms do not share misses');

let locateCalls = 0;
let idleCalls = 0;
function makeHauler(free, dest) {
    const creep = {
        room: room,
        memory: dest ? {energyDestination: dest} : {},
        store: {getFreeCapacity: function () { return free; }, getUsedCapacity: function () { return 0; }},
        locateEnergy: function () {
            locateCalls++;
            return false;
        },
        withdrawResource: function () {},
        idleFor: function () { idleCalls++; },
    };
    const h = Object.create(RoleHauler.prototype);
    h.creep = creep;
    return h;
}

Game.time = 2000;
locateCalls = 0;
idleCalls = 0;
makeHauler(100).findResource();
makeHauler(100).findResource();
makeHauler(250).findResource();
makeHauler(50).findResource();
assert(locateCalls === 2, 'first miss plus the smaller free-capacity hauler search (got ' + locateCalls + ')');
assert(idleCalls === 4, 'every miss still idles');

locateCalls = 0;
const claimed = makeHauler(100, 'abc');
claimed.findResource();
assert(locateCalls === 1, 'a claimed destination is not shareable');

const hostile = Object.create(RoleHauler.prototype);
let hostileLocate = 0;
hostile.creep = {
    room: {name: 'H1', controller: {my: false}},
    memory: {},
    store: {getFreeCapacity: function () { return 100; }},
    locateEnergy: function () { hostileLocate++; return false; },
    withdrawResource: function () {},
    idleFor: function () {},
};
hostile.findResource();
hostile.findResource();
assert(hostileLocate === 2, 'unowned rooms still search every hauler (loot destroy side effects)');

if (failed) {
    process.exit(1);
}
console.log('hauler-noenergy-sfl-harness: PASS');
process.exit(0);
