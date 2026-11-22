/*
 * Idle defender recycle: a quiet room recycles the defender after a window,
 * while any threat, hold, or neighbor blip keeps it.
 * No Screeps VM. Run: node test/defender-quiet-recycle-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'tools.profiler') return {registerClass() {}};
    if (id === 'module.homeDefense') return {};
    if (id === 'spawnEssential') return {neighborDefenseThreat: () => global.__neighbor};
    return origRequire.apply(this, arguments);
};

global.Game = {time: 1000};
global.INTEL = {W1N1: {}};
global.__neighbor = false;

const RoleDefender = require(path.join(ROOT, 'default/roles/role.defender.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeCtx() {
    const creep = {
        memory: {},
        ticksToLive: 1000,
        recycled: 0,
        recycleCreep() { this.recycled++; },
    };
    const room = {name: 'W1N1', memory: {}, hostileCreeps: []};
    return {creep: creep, room: room};
}

function run(ctx) {
    return RoleDefender.prototype.recycleWhenQuiet.call(ctx);
}

function at(t) {
    global.Game.time = t;
}

function reset() {
    at(1000);
    global.INTEL = {W1N1: {}};
    global.__neighbor = false;
}

// First quiet tick starts the window and does not recycle.
reset();
let ctx = makeCtx();
assert(run(ctx) === false, 'first quiet tick does not recycle');
assert(ctx.creep.memory.quietSince === 1000, 'first quiet tick sets quietSince');
assert(ctx.creep.recycled === 0, 'first quiet tick leaves the creep alive');

// Still inside the window.
at(1299);
assert(run(ctx) === false, 'no recycle at 299 quiet ticks');
assert(ctx.creep.recycled === 0, 'no recycle call inside the window');

// Window elapsed.
at(1300);
assert(run(ctx) === true, 'recycles at 300 quiet ticks');
assert(ctx.creep.recycled === 1, 'recycleCreep called once at window end');

// Neighbor threat clears the window and blocks recycle.
reset();
ctx = makeCtx();
run(ctx);
at(1100);
global.__neighbor = true;
assert(run(ctx) === false, 'neighbor threat blocks recycle');
assert(ctx.creep.memory.quietSince === undefined, 'neighbor threat clears quietSince');
assert(ctx.creep.recycled === 0, 'neighbor threat does not recycle');

// Intel threat level blocks.
reset();
ctx = makeCtx();
global.INTEL.W1N1.threatLevel = 3;
assert(run(ctx) === false, 'intel threatLevel blocks recycle');
assert(ctx.creep.recycled === 0, 'intel threat does not recycle');

// Defense cooldown blocks.
reset();
ctx = makeCtx();
ctx.room.memory.defenseCooldown = 1500;
assert(run(ctx) === false, 'defenseCooldown in the future blocks recycle');
assert(ctx.creep.recycled === 0, 'defense cooldown does not recycle');

// Operation creeps are left to their operation.
reset();
ctx = makeCtx();
ctx.creep.memory.operation = 'rambo';
at(1400);
assert(run(ctx) === false, 'operation creep is not recycled by quiet rule');
assert(ctx.creep.recycled === 0, 'operation creep is not recycled');

// Low TTL recycles as soon as the quiet tick is seen.
reset();
ctx = makeCtx();
ctx.creep.ticksToLive = 90;
assert(run(ctx) === true, 'TTL 90 recycles on the first quiet tick');
assert(ctx.creep.recycled === 1, 'TTL 90 calls recycleCreep');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('OK defender-quiet');
