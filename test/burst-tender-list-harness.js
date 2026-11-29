/*
 * retireBurstTender walks room.myCreeps once per room per tick, not per hauler.
 * burstTenderRole still returns the same keep/burst/retire answers.
 * Run: node test/burst-tender-list-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const SCREEPS_DIRS = ['TOP', 'TOP_RIGHT', 'RIGHT', 'BOTTOM_RIGHT', 'BOTTOM', 'BOTTOM_LEFT', 'LEFT', 'TOP_LEFT'];
for (let i = 0; i < SCREEPS_DIRS.length; i++) {
    if (global[SCREEPS_DIRS[i]] == null) global[SCREEPS_DIRS[i]] = i + 1;
}

global.Game = {time: 1000};
global.RESOURCE_ENERGY = 'energy';
global.ICONS = {haul: 'H'};

const hub = require(path.join(ROOT, 'default/modules/spawning/spawnHub.js'));

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    'module.lowPower': {isOn: function () { return false; }, workerShouldIdle: function () { return false; }},
    spawnFlow: {towerFillFloor: function () { return 0; }, closestTowerUnder: function () { return null; }, spawnEnergyHungry: function () { return false; }},
    spawnHub: {
        roomHaulerBurstCount: function () { return 1; },
        burstTenderRole: hub.burstTenderRole,
    },
    'role.labTech': {planHaulerDuty: function () { return null; }, noteEdCount: function () {}},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

const RoleHauler = require(path.join(ROOT, 'default/roles/role.hauler.js'));
const snapshot = RoleHauler.roomBurstHaulerSnapshot;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function hauler(name, born, over) {
    return Object.assign({
        name: name,
        spawning: false,
        memory: {role: 'hauler', colony: 'W1', _eb: born},
    }, over);
}

const veteran = hauler('hau100', 10);
const tender = hauler('hau200', 80);
const drone = {name: 'd1', memory: {role: 'drone'}};

let myCreepsReads = 0;
const myCreeps = [veteran, tender, drone];
const room = {
    name: 'W1',
    get myCreeps() {
        myCreepsReads++;
        return myCreeps;
    },
};

Game.time = 1000;
myCreepsReads = 0;
const a = snapshot(room);
const b = snapshot(room);
assert(a === b, 'same-tick snapshot is reused');
assert(a.haulers.length === 2 && a.haulers[0] === veteran && a.haulers[1] === tender,
    'only hauler-role creeps are listed');
assert(a.burst === false, 'burst flag follows roomHaulerBurstCount');
assert(myCreepsReads === 1, 'myCreeps walked once (got ' + myCreepsReads + ')');

assert(hub.burstTenderRole(veteran, a.haulers, a.burst) === 'keep',
    'veteran still keeps when the hole is closed');
assert(hub.burstTenderRole(tender, a.haulers, a.burst) === 'retire',
    'tender still retires when the hole is closed');
assert(hub.burstTenderRole(tender, a.haulers, true) === 'burst',
    'tender still bursts while the bank is lagging');

Game.time = 1001;
myCreepsReads = 0;
const c = snapshot(room);
assert(c !== a, 'next tick builds a new snapshot');
assert(myCreepsReads === 1, 'next tick walks myCreeps once (got ' + myCreepsReads + ')');

function runRetire(creep) {
    const h = Object.create(RoleHauler.prototype);
    h.creep = {
        memory: creep.memory,
        spawning: creep.spawning,
        room: room,
        name: creep.name,
        recycleCreep: function () { creep.recycled = (creep.recycled || 0) + 1; },
    };
    return h.retireBurstTender();
}

Game.time = 2000;
myCreepsReads = 0;
veteran.recycled = 0;
tender.recycled = 0;
assert(runRetire(veteran) === false, 'veteran does not recycle');
assert(runRetire(tender) === true, 'tender recycles once the hole is closed');
assert(tender.recycled === 1, 'recycleCreep ran once');
assert(myCreepsReads === 1, 'two retireBurstTender calls walk myCreeps once (got ' + myCreepsReads + ')');

if (failed) {
    process.exit(1);
}
console.log('burst-tender-list-harness: PASS');
process.exit(0);
