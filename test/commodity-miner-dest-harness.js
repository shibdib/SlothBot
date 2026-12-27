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
let closestRoomCalls = [];
global.findClosestOwnedRoom = function () {
    closestRoomCalls.push(Array.prototype.slice.call(arguments));
    return 'E44S23';
};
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
    closestRoomCalls = [];
}

function run(ctx) {
    let result;
    let threw = false;
    // housekeeping() calls this.returnResource(), a role method; the fake
    // context only carries creep/room, so delegate to the creep's stub.
    if (typeof ctx.returnResource !== 'function') {
        ctx.returnResource = function () {
            return this.creep.returnResource();
        };
    }
    if (typeof ctx.retireCreep !== 'function') {
        ctx.retireCreep = RoleCommodityMiner.prototype.retireCreep;
    }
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
assert(closestRoomCalls.length >= 1,
    'valid destination resolves closestRoom via findClosestOwnedRoom');
assert(linearArgs && linearArgs[0] === 'E44S23',
    'getRoomLinearDistance first argument is the findClosestOwnedRoom result');
assert(linearArgs && linearArgs[1] === ctx.creep.memory.destination,
    'getRoomLinearDistance second argument is memory.destination');
assert(ctx.creep.memory.tickCutoff === 200, 'valid destination sets tickCutoff');
assert(ctx.creep.recycled === 0, 'valid destination is not recycled for a missing destination');
assert(out.result !== true, 'valid destination does not early-return true');

// Cargo/CARRY boundary near end-of-life. TTL 150 is at/below tickCutoff 200;
// TTL 1400 is well above it. WORK is always active so only CARRY/cargo vary.
function makeLifeCtx(opts) {
    const o = opts || {};
    const creep = {
        memory: {role: 'commodityMiner', colony: 'E44S23', destination: 'E44S24'},
        ticksToLive: o.ticksToLive,
        recycled: 0,
        returned: 0,
        recycleCreep() { this.recycled++; },
        returnResource() { this.returned++; return 0; },
        tryToBoost: () => false,
        fleeHome() {},
        skSafety: () => false,
        idleFor() {},
        store: {getUsedCapacity: () => o.cargo || 0},
        hasActiveBodyparts: (part) => part === 'work' || (!!o.carry && part === 'carry'),
    };
    const room = {name: 'E44S23', memory: {}};
    return {creep: creep, room: room};
}

// (d) cargo + active CARRY at/below cutoff: return cargo, do not recycle.
reset();
ctx = makeLifeCtx({ticksToLive: 150, cargo: 50, carry: true});
out = run(ctx);
assert(!out.threw, 'cargo+carry at cutoff does not throw');
assert(ctx.creep.returned === 1, 'cargo+carry at cutoff calls returnResource once');
assert(ctx.creep.recycled === 0, 'cargo+carry at cutoff does not recycle');

// (e) no cargo + active CARRY at/below cutoff: recycle, no return.
reset();
ctx = makeLifeCtx({ticksToLive: 150, cargo: 0, carry: true});
out = run(ctx);
assert(!out.threw, 'no cargo at cutoff does not throw');
assert(ctx.creep.recycled === 1, 'no cargo at cutoff recycles');
assert(ctx.creep.returned === 0, 'no cargo at cutoff does not call returnResource');

// (f) cargo but no active CARRY at/below cutoff: recycle, no return.
reset();
ctx = makeLifeCtx({ticksToLive: 150, cargo: 50, carry: false});
out = run(ctx);
assert(!out.threw, 'cargo without carry at cutoff does not throw');
assert(ctx.creep.recycled === 1, 'cargo without carry at cutoff recycles');
assert(ctx.creep.returned === 0, 'cargo without carry at cutoff does not call returnResource');

// (g) cargo + active CARRY well above cutoff: no early recycle or return.
reset();
ctx = makeLifeCtx({ticksToLive: 1400, cargo: 50, carry: true});
out = run(ctx);
assert(!out.threw, 'cargo+carry above cutoff does not throw');
assert(ctx.creep.recycled === 0, 'cargo+carry above cutoff does not recycle');
assert(ctx.creep.returned === 0, 'cargo+carry above cutoff does not call returnResource');

// (h) TTL exactly at the cutoff with cargo + active CARRY: return, do not recycle.
reset();
ctx = makeLifeCtx({ticksToLive: 200, cargo: 50, carry: true});
out = run(ctx);
assert(!out.threw, 'cargo+carry at exact cutoff does not throw');
assert(ctx.creep.returned === 1, 'cargo+carry at exact cutoff calls returnResource once');
assert(ctx.creep.recycled === 0, 'cargo+carry at exact cutoff does not recycle');

// (i) TTL one tick above the cutoff with cargo + active CARRY: neither return nor recycle.
reset();
ctx = makeLifeCtx({ticksToLive: 201, cargo: 50, carry: true});
out = run(ctx);
assert(!out.threw, 'cargo+carry one tick above cutoff does not throw');
assert(ctx.creep.returned === 0, 'cargo+carry one tick above cutoff does not call returnResource');
assert(ctx.creep.recycled === 0, 'cargo+carry one tick above cutoff does not recycle');

 // (j) Focused regression for bug-20261224-011339545: the previous pass did
// not change a regression harness. Exercise housekeeping's actual decision
// path at the cutoff, including both converse cases, rather than relying on
// a helper shortcut or production-code inspection alone.
const cutoffCases = [
    {name: 'cargo with active CARRY', cargo: 50, carry: true, expected: 'return'},
    {name: 'no cargo with active CARRY', cargo: 0, carry: true, expected: 'recycle'},
    {name: 'cargo without active CARRY', cargo: 50, carry: false, expected: 'recycle'},
    {name: 'no cargo without active CARRY', cargo: 0, carry: false, expected: 'recycle'}
];
for (const cutoffCase of cutoffCases) {
    reset();
    ctx = makeLifeCtx({ticksToLive: 200, cargo: cutoffCase.cargo, carry: cutoffCase.carry});
    const calls = [];
    ctx.creep.returnResource = function () {
        calls.push('return');
        this.returned++;
        return 0;
    };
    ctx.creep.recycleCreep = function () {
        calls.push('recycle');
        this.recycled++;
    };
    out = run(ctx);
    assert(!out.threw, cutoffCase.name + ' at cutoff does not throw');
    assert(calls.length === 1 && calls[0] === cutoffCase.expected,
        cutoffCase.name + ' at cutoff makes only the expected decision');
    assert(ctx.creep.returned === (cutoffCase.expected === 'return' ? 1 : 0),
        cutoffCase.name + ' at cutoff has the expected returnResource count');
    assert(ctx.creep.recycled === (cutoffCase.expected === 'recycle' ? 1 : 0),
        cutoffCase.name + ' at cutoff has the expected recycle count');
    assert(ctx.creep.memory.tickCutoff === 200,
        cutoffCase.name + ' at cutoff sets tickCutoff');
}

// (k) no cargo and no active CARRY at cutoff: recycle, no return.
reset();
ctx = makeLifeCtx({ticksToLive: 150, cargo: 0, carry: false});
out = run(ctx);
assert(!out.threw, 'no cargo and no carry at cutoff does not throw');
assert(ctx.creep.recycled === 1, 'no cargo and no carry at cutoff recycles');
assert(ctx.creep.returned === 0, 'no cargo and no carry at cutoff does not call returnResource');

 // Regression for bug-20261224-011339545 (inv-bug-20261224-011339545-2):
// the previous ship (8a6cfbf2) kept the cargo-before-recycle behavior in
// production code but added/changed no regression test, so the done-when
// gate proof was unproven: no regression harness was listed or changed.
// The cases below exercise housekeeping's actual decision path (no helper
// shortcut) at the tickCutoff boundary, for both cargo presence and
// active CARRY, so the cargo-before-recycle boundary is explicit.

// (l) TTL exactly at cutoff, no cargo + active CARRY: recycle, no return.
// Boundary converse of (h): the exact cutoff alone must not return cargo
// when there is none to return.
reset();
ctx = makeLifeCtx({ticksToLive: 200, cargo: 0, carry: true});
out = run(ctx);
assert(!out.threw, 'no cargo at exact cutoff does not throw');
assert(ctx.creep.recycled === 1, 'no cargo at exact cutoff recycles');
assert(ctx.creep.returned === 0, 'no cargo at exact cutoff does not call returnResource');
assert(ctx.creep.memory.tickCutoff === 200, 'no cargo at exact cutoff sets tickCutoff via housekeeping');

// (m) TTL exactly at cutoff, cargo but no active CARRY: recycle, no return.
reset();
ctx = makeLifeCtx({ticksToLive: 200, cargo: 50, carry: false});
out = run(ctx);
assert(!out.threw, 'cargo without carry at exact cutoff does not throw');
assert(ctx.creep.recycled === 1, 'cargo without carry at exact cutoff recycles');
assert(ctx.creep.returned === 0, 'cargo without carry at exact cutoff does not call returnResource');

// (n) TTL one tick above cutoff, no cargo + active CARRY: neither recycle nor return.
reset();
ctx = makeLifeCtx({ticksToLive: 201, cargo: 0, carry: true});
out = run(ctx);
assert(!out.threw, 'no cargo one tick above cutoff does not throw');
assert(ctx.creep.recycled === 0, 'no cargo one tick above cutoff does not recycle');
assert(ctx.creep.returned === 0, 'no cargo one tick above cutoff does not call returnResource');

// (o) TTL one tick below cutoff, minimal cargo (1) + active CARRY: return, do not recycle.
reset();
ctx = makeLifeCtx({ticksToLive: 199, cargo: 1, carry: true});
out = run(ctx);
assert(!out.threw, 'minimal cargo one tick below cutoff does not throw');
assert(ctx.creep.returned === 1, 'minimal cargo one tick below cutoff calls returnResource once');
assert(ctx.creep.recycled === 0, 'minimal cargo one tick below cutoff does not recycle');
assert(ctx.creep.memory.tickCutoff === 200, 'minimal cargo one tick below cutoff sets tickCutoff via housekeeping');

// (p) TTL one tick above cutoff, cargo but no active CARRY: neither recycle nor return.
reset();
ctx = makeLifeCtx({ticksToLive: 201, cargo: 50, carry: false});
out = run(ctx);
assert(!out.threw, 'cargo without carry above cutoff does not throw');
assert(ctx.creep.recycled === 0, 'cargo without carry above cutoff does not recycle');
assert(ctx.creep.returned === 0, 'cargo without carry above cutoff does not call returnResource');

// (q) Missing destination takes precedence over cargo handling: recycle
// before any room math, no returnResource, no tickCutoff. This pins the
// ordering of housekeeping's actual decision path, not just its outcome
// for a valid destination.
reset();
ctx = makeLifeCtx({ticksToLive: 150, cargo: 50, carry: true});
delete ctx.creep.memory.destination;
out = run(ctx);
assert(!out.threw, 'missing destination with cargo does not throw');
assert(out.result === true, 'missing destination with cargo returns true');
assert(ctx.creep.recycled === 1, 'missing destination with cargo recycles');
assert(ctx.creep.returned === 0, 'missing destination with cargo does not call returnResource');
assert(linearCalls === 0, 'missing destination with cargo does not call getRoomLinearDistance');
assert(ctx.creep.memory.tickCutoff === undefined, 'missing destination with cargo leaves tickCutoff unset');

// (r) Focused regression for bug-20261224-011339545: the cargo-before-recycle
// boundary must be enforced by housekeeping's real decision path. Without the
// fix, a creep with cargo and an active CARRY at/below tickCutoff is recycled
// and its cargo is lost. Record the exact call order so a regression that
// recycles first (or returns after recycling) fails here.
function runOrdered(opts) {
    reset();
    const ctx = makeLifeCtx(opts);
    const order = [];
    ctx.creep.returnResource = function () {
        order.push('return');
        this.returned++;
        return 0;
    };
    ctx.creep.recycleCreep = function () {
        order.push('recycle');
        this.recycled++;
    };
    const out = run(ctx);
    return {ctx: ctx, out: out, order: order};
}

// (r1) cargo + active CARRY at cutoff: return only, never recycle.
let ordered = runOrdered({ticksToLive: 200, cargo: 50, carry: true});
assert(!ordered.out.threw, 'ordered cargo+carry at cutoff does not throw');
assert(ordered.order.length === 1 && ordered.order[0] === 'return',
    'ordered cargo+carry at cutoff returns cargo and never recycles');
assert(ordered.ctx.creep.returned === 1, 'ordered cargo+carry at cutoff returns once');
assert(ordered.ctx.creep.recycled === 0, 'ordered cargo+carry at cutoff never recycles');

// (r2) no cargo + active CARRY at cutoff: recycle only, never return.
ordered = runOrdered({ticksToLive: 200, cargo: 0, carry: true});
assert(!ordered.out.threw, 'ordered no-cargo+carry at cutoff does not throw');
assert(ordered.order.length === 1 && ordered.order[0] === 'recycle',
    'ordered no-cargo+carry at cutoff recycles and never returns');
assert(ordered.ctx.creep.returned === 0, 'ordered no-cargo+carry at cutoff never returns');
assert(ordered.ctx.creep.recycled === 1, 'ordered no-cargo+carry at cutoff recycles once');

// (r3) cargo without active CARRY at cutoff: recycle only, never return.
ordered = runOrdered({ticksToLive: 200, cargo: 50, carry: false});
assert(!ordered.out.threw, 'ordered cargo without carry at cutoff does not throw');
assert(ordered.order.length === 1 && ordered.order[0] === 'recycle',
    'ordered cargo without carry at cutoff recycles and never returns');
assert(ordered.ctx.creep.returned === 0, 'ordered cargo without carry at cutoff never returns');
assert(ordered.ctx.creep.recycled === 1, 'ordered cargo without carry at cutoff recycles once');

// (r4) above cutoff with cargo + active CARRY: no decision at all.
ordered = runOrdered({ticksToLive: 201, cargo: 50, carry: true});
assert(!ordered.out.threw, 'ordered cargo+carry above cutoff does not throw');
assert(ordered.order.length === 0, 'ordered cargo+carry above cutoff makes no decision');
assert(ordered.ctx.creep.returned === 0, 'ordered cargo+carry above cutoff never returns');
assert(ordered.ctx.creep.recycled === 0, 'ordered cargo+carry above cutoff never recycles');

// (s) Target-gone exits above cutoff (auxiliary target and local mineral) must
// use the same retire rule as the cutoff exit: return cargo when carrying,
// otherwise recycle. Before the fix, both exits recycled regardless of cargo.
const retireCases = [
    {name: 'cargo with active CARRY', cargo: 50, carry: true, expected: 'return'},
    {name: 'no cargo with active CARRY', cargo: 0, carry: true, expected: 'recycle'},
    {name: 'cargo without active CARRY', cargo: 50, carry: false, expected: 'recycle'}
];
const targetGoneExits = [
    {name: 'auxiliary target gone', localMineral: false},
    {name: 'local mineral target gone', localMineral: true}
];

function runTargetGone(localMineral, c) {
    reset();
    global.Memory = {auxiliaryTargets: {}};
    global.ROOM_REMOTE_TARGETS = {E44S23: [{room: 'E44S25'}]};
    const tctx = makeLifeCtx({ticksToLive: 1400, cargo: c.cargo, carry: c.carry});
    if (localMineral) tctx.creep.memory.other = {localMineral: true};
    const calls = [];
    tctx.creep.returnResource = function () {
        calls.push('return');
        this.returned++;
        return 0;
    };
    tctx.creep.recycleCreep = function () {
        calls.push('recycle');
        this.recycled++;
    };
    const tout = run(tctx);
    return {ctx: tctx, out: tout, calls: calls};
}

for (const exit of targetGoneExits) {
    for (const c of retireCases) {
        const r = runTargetGone(exit.localMineral, c);
        const label = exit.name + ' with ' + c.name + ' above cutoff';
        assert(!r.out.threw, label + ' does not throw');
        assert(r.calls.length === 1 && r.calls[0] === c.expected,
            label + ' makes only the expected decision');
        assert(r.ctx.creep.returned === (c.expected === 'return' ? 1 : 0),
            label + ' has the expected returnResource count');
        assert(r.ctx.creep.recycled === (c.expected === 'recycle' ? 1 : 0),
            label + ' has the expected recycle count');
    }
}

// Use exitCode rather than process.exit(): on Windows, piped stdout is
// asynchronous, and an immediate process.exit() can drop the final result
// line before the build gate captures it.
if (failed) {
    console.error(failed + ' failed');
    console.error('commodity-miner-dest-harness: FAIL');
    process.exitCode = 1;
} else {
    console.log('commodity-miner-dest-harness: PASS');
    process.exitCode = 0;
}
