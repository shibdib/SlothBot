/*
 * Single hauler idle exit: every "nothing to do this tick" path parks through
 * idleNoWork(); walk-home, withdraw, deliver, burst recycle and lab duty do not.
 * Fixtures only, no Screeps VM. Run: node test/hauler-idle-exit-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const ROLE_PATH = path.join(ROOT, 'default/roles/role.hauler.js');
const origRequire = Module.prototype.require;

let lowPowerIdle = false;
let burstAnswer = 'keep';
let labPlan = null;

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    temple: require(path.join(ROOT, 'default/modules/temple.js')),
    'module.lowPower': {
        isOn: function () { return false; },
        workerShouldIdle: function () { return lowPowerIdle; },
    },
    spawnFlow: {
        towerFillFloor: function () { return 0; },
        closestTowerUnder: function () { return null; },
        spawnEnergyHungry: function () { return false; },
    },
    spawnHub: {
        roomHaulerBurstCount: function () { return 1; },
        burstTenderRole: function () { return burstAnswer; },
    },
    'role.labTech': {
        planHaulerDuty: function () { return labPlan; },
        noteEdCount: function () {},
    },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.OK = 0;
global.RESOURCE_ENERGY = 'energy';
global.resolveControllerContainer = function (room) { return room._container || null; };
global.ICONS = {haul: 'H'};
global.RoomPosition = function (x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};
const objects = {};
global.Game = {
    time: 1000,
    cpu: {getUsed: function () { return 0; }},
    rooms: {},
    getObjectById: function (id) { return objects[id] || null; },
};

const RoleHauler = require(ROLE_PATH);

let parks = 0;
const origPark = RoleHauler.prototype.parkIdle;
RoleHauler.prototype.parkIdle = function () {
    parks++;
    return origPark.call(this);
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeStore(used, cap) {
    return {
        energy: used,
        getUsedCapacity: function () { return used; },
        getCapacity: function () { return cap; },
        getFreeCapacity: function () { return cap - used; },
    };
}

function freshRoom(name) {
    return {name: name, controller: {my: true}, energyAvailable: 0, energyCapacityAvailable: 0, myCreeps: []};
}

function run(opts) {
    const room = opts.room;
    const log = {idle: 0, withdraw: 0, deliver: 0, recycle: 0, locate: 0, walk: 0, labWithdraw: 0, transfer: 0};
    const creep = {
        name: opts.name || 'hau1',
        room: room,
        memory: opts.memory || {role: 'hauler', colony: room.name},
        pos: {
            x: 25,
            y: 25,
            isExit: function () { return false; },
            getRangeTo: function () { return 0; },
            isNearTo: function () { return true; },
        },
        store: makeStore(opts.used || 0, opts.cap || 50),
        ticksToLive: opts.ttl === undefined ? 1000 : opts.ttl,
        spawning: false,
        say: function () {},
        idleFor: function () { log.idle++; return true; },
        shibMove: function () { log.walk++; },
        haulerDelivery: function () { log.deliver++; return opts.deliverOk !== false; },
        locateEnergy: function () { log.locate++; return !!opts.found; },
        withdrawResource: function () { log.withdraw++; return true; },
        withdraw: function () { log.labWithdraw++; return OK; },
        transfer: function () { log.transfer++; return OK; },
        recycleCreep: function () { log.recycle++; return true; },
        opportunisticFill: function () {},
    };
    room.myCreeps.push(creep);
    parks = 0;
    new RoleHauler(creep);
    return {parks: parks, log: log};
}

// 1. No-work path: low power, empty -> single idle exit.
lowPowerIdle = true;
let r = run({room: freshRoom('A1')});
assert(r.parks === 1 && r.log.idle === 1 && r.log.locate === 0,
    'low-power empty hauler parks through the idle exit');

// 1b. No-work path: low power, failed delivery with cargo -> single idle exit.
r = run({room: freshRoom('A2'), used: 30, deliverOk: false});
assert(r.log.deliver === 1 && r.parks === 1,
    'failed delivery with cargo parks through the idle exit');
lowPowerIdle = false;

// 1c. No-work path: too old to pickup -> single idle exit, no locate.
r = run({room: freshRoom('A3'), ttl: 10, used: 0});
assert(r.parks === 1 && r.log.locate === 0,
    'too-old-to-pickup hauler parks without a locate');

// 1d. No-work path: locateEnergy miss -> single idle exit.
r = run({room: freshRoom('R1'), found: false});
assert(r.log.locate === 1 && r.parks === 1,
    'locateEnergy miss parks through the idle exit');

// 1e. Shared miss: same room, same tick, enough free capacity -> locate skipped, still idles.
r = run({room: freshRoom('R2'), found: false});
assert(r.log.locate === 1 && r.parks === 1, 'first miss in R2 searches and parks');
r = run({room: freshRoom('R2'), found: false, cap: 80});
assert(r.log.locate === 0 && r.parks === 1,
    'shared miss skips locateEnergy and still parks through the idle exit');

// 2a. Successful withdraw: no idle exit.
r = run({room: freshRoom('A5'), found: true});
assert(r.log.withdraw === 1 && r.parks === 0 && r.log.idle === 0,
    'successful withdraw does not idle');

// 2b. Walk-home away from colony: walk, not idle.
r = run({room: freshRoom('B6'), memory: {role: 'hauler', colony: 'W1'}});
assert(r.log.walk === 1 && r.parks === 0 && r.log.idle === 0,
    'walk-home from a remote room does not take the idle exit');

// 2c. Successful delivery: no idle exit.
r = run({room: freshRoom('A7'), used: 40, deliverOk: true});
assert(r.log.deliver === 1 && r.parks === 0 && r.log.idle === 0,
    'successful delivery does not idle');

// 2d. Burst tender retire: recycle, not idle.
burstAnswer = 'retire';
r = run({room: freshRoom('A8')});
assert(r.log.recycle === 1 && r.parks === 0 && r.log.idle === 0,
    'retired burst tender recycles without the idle exit');
burstAnswer = 'keep';

// 2e. Lab duty pickup: duty work, not idle.
labPlan = {withdrawTarget: 'S9', deliveryTarget: 'D9', resource: 'energy', amount: 20};
objects.S9 = {id: 'S9', store: makeStore(100, 1000)};
objects.D9 = {id: 'D9', store: makeStore(0, 500)};
r = run({room: freshRoom('A9')});
assert(r.log.labWithdraw === 1 && r.parks === 0 && r.log.idle === 0,
    'lab duty pickup does not take the idle exit');
labPlan = null;

// Temple rooms: the dedicated tender loop feeds the controller pad from
// storage/terminal and is never burst-recycled. Ordinary rooms are unchanged.
function padRoom(name, isTemple, padEnergy, storage) {
    const room = freshRoom(name);
    room.memory = isTemple ? {temple: true} : {};
    room._container = {id: 'pad-' + name, store: makeStore(padEnergy, 2000)};
    room.storage = storage || null;
    return room;
}

// 3a. Temple, empty, pad has room, storage has energy: withdraw, never recycle.
burstAnswer = 'retire';
r = run({room: padRoom('T1', true, 0, {store: makeStore(5000, 1000000)})});
assert(r.log.labWithdraw === 1 && r.parks === 0 && r.log.locate === 0 && r.log.recycle === 0,
    'temple hauler withdraws from storage and is not burst-recycled');
burstAnswer = 'keep';

// 3b. Temple, loaded, pad has room: transfer to the pad, no generic delivery.
r = run({room: padRoom('T2', true, 0, {store: makeStore(5000, 1000000)}), used: 40});
assert(r.log.transfer === 1 && r.log.deliver === 0 && r.parks === 0,
    'loaded temple hauler feeds the pad');

// 3c. Temple, empty, pad full: single idle exit, no withdraw, no locate.
r = run({room: padRoom('T3', true, 2000, {store: makeStore(5000, 1000000)})});
assert(r.parks === 1 && r.log.labWithdraw === 0 && r.log.locate === 0,
    'temple hauler with a full pad idles through the idle exit');

// 3d. Temple, empty, no energy source: single idle exit.
r = run({room: padRoom('T4', true, 0, null)});
assert(r.parks === 1 && r.log.labWithdraw === 0 && r.log.locate === 0,
    'temple hauler with no storage energy idles through the idle exit');

// 3e. Ordinary room with identical fixtures keeps the generic path.
r = run({room: padRoom('T5', false, 0, {store: makeStore(5000, 1000000)}), found: false});
assert(r.log.transfer === 0 && r.log.labWithdraw === 0 && r.log.locate === 1 && r.parks === 1,
    'ordinary room does not run the temple loop');

// Source checks: one direct park call, seven routed no-work sites:
// four generic ones plus three inside the temple loop.
const src = fs.readFileSync(ROLE_PATH, 'utf8');
const direct = src.split('this.parkIdle()').length - 1;
assert(direct === 1, 'only idleNoWork calls this.parkIdle() (found ' + direct + ')');
const templeStart = src.indexOf('runTempleLoop() {');
const templeEnd = src.indexOf('retireBurstTender() {');
const templeBody = src.slice(templeStart, templeEnd);
const templeRouted = templeBody.split('this.idleNoWork()').length - 1;
assert(templeRouted === 3, 'three temple loop paths call this.idleNoWork() (found ' + templeRouted + ')');
const routed = src.split('this.idleNoWork()').length - 1;
assert(routed - templeRouted === 4,
    'four ordinary no-work paths call this.idleNoWork() (found ' + (routed - templeRouted) + ')');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('hauler-idle-exit-harness: PASS');
process.exit(0);
