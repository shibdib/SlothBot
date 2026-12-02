'use strict';
/**
 * getActiveBodyparts tick cache matches the live-from-the-tail count, including
 * a damaged prefix that stops the walk. Second call on the same tick hits the
 * cache. A new tick recounts after hits change.
 *
 * Run: node test/active-parts-cache-harness.js
 */

require('./screeps-resolve');

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const STUB_IDS = ['pathTow', 'module.lowPower', 'pathUtils', 'pathTraffic', 'pathFormation',
    'pathMatrix', 'remoteMining', 'spawnFlow', 'bodySiegeBoosts', 'spawnHub', 'idleReuse'];

function noopModule() {
    return new Proxy({}, {get: (t, k) => (k in t ? t[k] : () => undefined)});
}

const stubs = {};
STUB_IDS.forEach(id => { stubs[id] = noopModule(); });

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.OK = 0;
global.MOVE = 'move';
global.CARRY = 'carry';
global.WORK = 'work';
global.ATTACK = 'attack';
global.Game = {time: 1000, rooms: {}};
global.MY_ROOMS = [];
global.log = {d() {}, e() {}, w() {}};
global.Creep = function Creep() {};
global.RoomPosition = function RoomPosition(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
};

require(path.join(ROOT, 'default/prototypes/prototype.creep.js'));
const P = global.Creep.prototype;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function naiveCount(body, type) {
    let count = 0;
    for (let i = body.length; i-- > 0;) {
        if (body[i].hits > 0) {
            if (body[i].type === type) count++;
        } else break;
    }
    return count;
}

function part(type, hits) {
    return {type: type, hits: hits == null ? 100 : hits};
}

function makeCreep(body) {
    const c = Object.create(P);
    c.body = body;
    return c;
}

const body = [];
for (let i = 0; i < 5; i++) body.push(part(WORK));
for (let i = 0; i < 10; i++) body.push(part(CARRY));
for (let i = 0; i < 15; i++) body.push(part(MOVE));

const creep = makeCreep(body);
assert(creep.getActiveBodyparts(WORK) === 5, 'full body WORK is 5');
assert(creep.getActiveBodyparts(CARRY) === 10, 'full body CARRY is 10');
assert(creep.getActiveBodyparts(MOVE) === 15, 'full body MOVE is 15');
assert(creep.getActiveBodyparts(ATTACK) === 0, 'missing part type is 0');
assert(creep.getActiveBodyparts(WORK) === naiveCount(body, WORK), 'WORK matches naive walk');
assert(creep.getActiveBodyparts(MOVE) === naiveCount(body, MOVE), 'MOVE matches naive walk');

const firstCache = creep._activePartCounts;
assert(firstCache && firstCache.t === Game.time, 'tick cache is stored on the creep');
assert(creep.getActiveBodyparts(WORK) === 5, 'second WORK call returns the cached count');
assert(creep._activePartCounts === firstCache, 'same-tick calls reuse the cache object');

body[0].hits = 0;
body[1].hits = 0;
assert(creep.getActiveBodyparts(WORK) === 5, 'same tick keeps the pre-damage count');

Game.time += 1;
assert(creep.getActiveBodyparts(WORK) === naiveCount(body, WORK), 'next tick recounts from the tail');
assert(creep.getActiveBodyparts(WORK) === 3, 'two dead WORK at the front leave 3 live');
assert(creep.getActiveBodyparts(CARRY) === 10, 'CARRY behind a dead prefix still counts');
assert(creep.getActiveBodyparts(MOVE) === 15, 'MOVE behind a dead prefix still counts');

for (let i = 0; i < 5; i++) body[i].hits = 0;
Game.time += 1;
assert(creep.getActiveBodyparts(WORK) === 0, 'all WORK dead is 0');
assert(creep.getActiveBodyparts(CARRY) === naiveCount(body, CARRY), 'CARRY after all WORK die matches naive');
assert(creep.getActiveBodyparts(MOVE) === 15, 'MOVE still counts after the WORK prefix dies');

const empty = makeCreep(undefined);
assert(empty.getActiveBodyparts(WORK) === 0, 'no body is 0');
const power = makeCreep(body);
power.className = 'operator';
assert(power.getActiveBodyparts(WORK) === 0, 'power creep className is 0');

if (failed) {
    console.error('active-parts-cache-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('active-parts-cache-harness: all assertions passed');
