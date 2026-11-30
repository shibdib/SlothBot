/*
 * Creep.idle is computed once per tick. Near-source uses room.sources.
 * Run: node test/idle-read-cache-harness.js
 */

'use strict';

require('./screeps-resolve');

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const STUB_IDS = ['pathTow', 'module.lowPower', 'pathUtils', 'pathTraffic', 'pathFormation',
    'pathMatrix', 'remoteMining', 'spawnFlow', 'bodySiegeBoosts', 'spawnHub'];

function noopModule() {
    return new Proxy({}, {get: (t, k) => (k in t ? t[k] : () => undefined)});
}

const stubs = {};
STUB_IDS.forEach(id => { stubs[id] = noopModule(); });
stubs.pathTraffic.findYieldDirection = function () { return 0; };
stubs.pathTraffic.markMoveBlocked = function () {};
stubs.idleReuse = {
    noteIdle: function () {},
    expireIdle: function () {},
    clearIdle: function () {},
    noteRecycling: function () {},
};
stubs.siegeSquad = {
    squadOwnsBody: function () { return false; },
    boostsPending: function () { return false; },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.OK = 0;
global.MOVE = 'move';
global.CARRY = 'carry';
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'rangedAttack';
global.CLAIM = 'claim';
global.LOOK_SOURCES = 'source';
global.Game = {time: 1000, rooms: {}};
global.MY_ROOMS = [];
global.log = {d() {}, e() {}, w() {}};
global.INTEL = {};
global.ICONS = {wait23: 'w', wait21: 'w', wait19: 'w', wait17: 'w', wait13: 'w', wait11: 'w', wait7: 'w', wait10: 'w', wait3: 'w', wait1: 'w'};
global._ = {sample: function (arr) { return arr[0]; }};
global.Creep = function Creep() {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};

const heaps = {};
global.creepHeap = function (name) {
    if (!heaps[name]) heaps[name] = {};
    return heaps[name];
};

require(path.join(ROOT, 'default/prototypes/prototype.creep.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let says = 0;
let rangeCalls = 0;
let lookCalls = 0;

function makeCreep(name) {
    const source = {id: 'src', pos: {x: 10, y: 10, roomName: 'W1'}};
    const creep = new Creep();
    creep.name = name;
    creep.memory = {role: 'remoteHarvester', onContainer: 1};
    creep.ticksToLive = 1000;
    creep.className = undefined;
    creep.body = [{type: MOVE, hits: 100}];
    creep.hasActiveBodyparts = function (part) { return part === MOVE; };
    creep.pos = {
        x: 12, y: 10, roomName: 'W1',
        isExit: function () { return false; },
        getRangeTo: function () { rangeCalls++; return 2; },
        lookForNearby: function () { lookCalls++; return [{source: source}]; },
        checkForRampart: function () { return false; },
        checkForRoad: function () { return false; },
        checkForContainer: function () { return false; },
    };
    creep.room = {
        name: 'W1',
        hostileCreeps: [],
        controller: {my: false},
        sources: [source],
    };
    creep.say = function () { says++; };
    creep.parkOffBunkerTraffic = function () { return false; };
    creep.move = function () {};
    return creep;
}

const c = makeCreep('idle1');
const heap = creepHeap('idle1');
heap.idle = 1100;
heap.idleSet = true;

says = 0;
assert(c.idle === 1100, 'first idle read returns the timer');
assert(says === 1, 'first idle read says once');
assert(c.idle === 1100, 'second idle read same tick is cached');
assert(says === 1, 'cached read does not say again');

Game.time = 1001;
says = 0;
assert(c.idle === 1100, 'next tick recomputes');
assert(says === 1, 'next tick says once');

c.idle = 1200;
says = 0;
assert(c.idle === 1200, 'setter invalidates the read cache');
assert(says === 1, 'read after set says once');

const h = makeCreep('idle2');
const heap2 = creepHeap('idle2');
heap2.idle = 2500;
heap2.idleSet = false;
Game.time = 2000;
rangeCalls = 0;
lookCalls = 0;
says = 0;
const v = h.idle;
assert(lookCalls === 0, 'near-source does not call lookForNearby');
assert(rangeCalls >= 1, 'near-source uses room.sources range');
assert(v === 2500, 'idle timer still returned after source check');

if (failed) {
    process.exit(1);
}
console.log('idle-read-cache-harness: PASS');
process.exit(0);
