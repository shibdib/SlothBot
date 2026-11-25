/*
 * Commodity miner destination guard: a creep with no destination is recycled
 * before any room math uses it, so getRoomLinearDistance never throws.
 * No Screeps VM. Run: node test/commodity-miner-dest-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'tools.profiler') return {registerClass() {}};
    if (id === 'remoteMining') return {
        skGuardBlocksWork: () => false,
        civilianShouldFlee: () => false,
    };
    return origRequire.apply(this, arguments);
};

global.WORK = 'work';
global.CARRY = 'carry';
global.INTEL = {};
global.Memory = {};
global.Game = {time: 1000, map: {}};
global.findClosestOwnedRoom = () => 'E44S23';
global.RoomPosition = function () {};

// Mirror the live failure: throws when a room name is missing.
let linearCalls = 0;
let linearArgs = null;
global.Game.map.getRoomLinearDistance = function (a, b) {
    linearCalls++;
    linearArgs = [a, b];
    if (typeof a !== 'string' || typeof b !== 'string') {
        throw new TypeError("Cannot read properties of undefined (reading 'substr')");
    }
    return 1;
};

const RoleCommodityMiner = require(path.join(ROOT, 'default/roles/role.commodityMiner.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeCtx(memOver) {
    const creep = {
        memory: Object.assign({role: 'commodityMiner', colony: 'E44S23'}, memOver),
        ticksToLive: 1400,
        recycled: 0,
        recycleCreep() { this.recycled++; },
        tryToBoost: () => false,
        fleeHome() {},
        skSafety: () => false,
        idleFor() {},
        store: {getUsedCapacity: () => 0},
        hasActiveBodyparts: () => true,
    };
    const room = {name: 'E44S23', memory: {}};
    return {creep: creep, room: room};
}

function reset() {
    global.Memory = {auxiliaryTargets: {E44S24: {}}};
    global.INTEL = {};
    linearCalls = 0;
    linearArgs = null;
}

function run(ctx) {
    let result;
    let threw = false;
    try {
        result = RoleCommodityMiner.prototype.housekeeping.call(ctx);
    } catch (e) {
        threw = true;
    }
    return {result: result, threw: threw};
}

// (a) destination missing (undefined) and tickCutoff unset.
reset();
let ctx = makeCtx({});
let out = run(ctx);
assert(!out.threw, 'missing destination does not throw');
assert(out.result === true, 'missing destination returns true');
assert(ctx.creep.recycled === 1, 'missing destination calls recycleCreep once');
assert(linearCalls === 0, 'missing destination does not call getRoomLinearDistance');
assert(ctx.creep.memory.tickCutoff === undefined, 'missing destination leaves tickCutoff unset');

// (b) destination is empty string.
reset();
ctx = makeCtx({destination: ''});
out = run(ctx);
assert(!out.threw, 'empty destination does not throw');
assert(out.result === true, 'empty destination returns true');
assert(ctx.creep.recycled === 1, 'empty destination calls recycleCreep once');
assert(linearCalls === 0, 'empty destination does not call getRoomLinearDistance');

// (c) control: valid destination keeps the normal path.
reset();
ctx = makeCtx({destination: 'E44S24'});
out = run(ctx);
assert(!out.threw, 'valid destination does not throw');
assert(linearCalls >= 1, 'valid destination calls getRoomLinearDistance');
assert(linearArgs && linearArgs[0] === 'E44S23' && linearArgs[1] === 'E44S24',
    'getRoomLinearDistance receives closestRoom and destination');
assert(ctx.creep.memory.tickCutoff === 200, 'valid destination sets tickCutoff');
assert(ctx.creep.recycled === 0, 'valid destination is not recycled for a missing destination');
assert(out.result !== true, 'valid destination does not early-return true');

if (failed) {
    console.error(failed + ' failed');
    console.error('commodity-miner-dest-harness: FAIL');
    process.exit(1);
}
console.log('commodity-miner-dest-harness: PASS');
process.exit(0);
