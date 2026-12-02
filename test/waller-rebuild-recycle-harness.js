/*
 * role.waller during a staged rebuild: a live waller is recycled (once, by the
 * recycling flag the colony loop already honours) unless a nuke is inbound or
 * a hostile is in the room. Run: node -r ./test/screeps-resolve.js test/waller-rebuild-recycle-harness.js
 */
'use strict';
const assert = require('assert');
global.Game = {time: 100, rooms: {}, creeps: {}, cpu: {getUsed() { return 0; }}};
global.Memory = {rooms: {}, creeps: {}};
global.INTEL = {};
global.log = {a() {}, d() {}, e() {}};
Object.assign(global, {FIND_HOSTILE_CREEPS: 103, RESOURCE_ENERGY: 'energy', OK: 0});
const profilerPath = require.resolve('tools.profiler');
require.cache[profilerPath] = {id: profilerPath, filename: profilerPath, loaded: true, exports: new Proxy({}, {get: () => (f) => f})};
const Role = require('role.waller');

function make(roomMem, hostiles) {
    const calls = {recycle: 0, housekeeping: 0};
    const room = {name: 'E1N1', memory: roomMem, hostileCreeps: hostiles || []};
    const creep = {name: 'w1', room, memory: {role: 'waller'}, say() {}, recycleCreep() { calls.recycle++; }};
    // the constructor runs the tick; housekeeping ends it right after the guard
    Role.prototype.houseKeeping = () => { calls.housekeeping++; return true; };
    const role = new Role(creep);
    return {role, creep, calls};
}

let c = make({rebuild: {on: 1}});
assert.strictEqual(c.calls.recycle, 1, 'rebuild on: recycled');
assert.strictEqual(c.creep.memory.recycling, true, 'flagged for the colony recycle loop');
assert.strictEqual(c.calls.housekeeping, 0, 'nothing else runs this tick');

c = make({rebuild: {on: 0}});
assert.strictEqual(c.calls.recycle, 0, 'rebuild over: works as before');
assert.strictEqual(c.calls.housekeeping, 1);
assert.strictEqual(c.calls.housekeeping, 1);

c = make({});
assert.strictEqual(c.calls.recycle, 0, 'no rebuild: works as before');

c = make({rebuild: {on: 1}, nuke: 4000});
assert.strictEqual(c.calls.recycle, 0, 'nuke inbound: keeps working');

c = make({rebuild: {on: 1}}, [{id: 'h'}]);
assert.strictEqual(c.calls.recycle, 0, 'hostile in the room: keeps working');
console.log('waller-rebuild-recycle-harness ok');
