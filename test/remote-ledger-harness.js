/*
 * Stage b: long-window remote value from ledger samples, drop / keep-short / recheck.
 * Run: node test/remote-ledger-harness.js
 */
'use strict';
const assert = require('assert');
const path = require('path');
const Module = require('module');

global.BODYPART_COST = {move: 50, work: 100, carry: 50, claim: 600, attack: 80, heal: 250};
global.Memory = {};
global.Game = {time: 0, creeps: {}};
global.ROOM_REMOTE_TARGETS = {C1: [{room: 'R1'}, {room: 'R2'}, {room: 'R1'}]};
const logs = [];
global.log = {a: (m) => logs.push(m)};

// Stub remoteMining for staffingShort.
const stub = {
    bal: {need: 0, have: 0}, resv: 5000, sk: false,
    haulBalanceFor() { return stub.bal; },
    reservationTicksLeft() { return stub.resv; },
    isSkRoomName() { return stub.sk; },
    isKeeperYieldRoom() { return false; },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
    if (req === 'remoteMining') return 'remoteMining';
    return origResolve.call(this, req, ...rest);
};
require.cache.remoteMining = {id: 'remoteMining', filename: 'remoteMining', loaded: true, exports: stub};

const rl = require(path.join(__dirname, '../default/modules/module.remoteLedger.js'));

function body(parts) { return parts.map(t => ({type: t})); }
// Hauler for R1: 10 carry + 10 move = 1000 energy / 1500 = 0.667 e/t
Game.creeps.h1 = {name: 'h1', body: body(Array(10).fill('carry').concat(Array(10).fill('move'))),
    memory: {role: 'remoteHauler', other: {remoteRoom: 'R1'}}};
// Reserver for R1: 2 claim + 2 move = 1300 / 600 = 2.167 e/t
Game.creeps.r1 = {name: 'r1', body: body(['claim', 'claim', 'move', 'move']), memory: {role: 'reserver', destination: 'R1'}};
// Harvester for R2: 1 work 1 move = 150/1500 = 0.1
Game.creeps.w2 = {name: 'w2', body: body(['work', 'move']), memory: {role: 'remoteHarvester', destination: 'R2'}};

const up = rl.upkeepByRemote();
assert.ok(Math.abs(up.R1 - (1000 / 1500 + 1300 / 600)) < 1e-9, 'R1 upkeep');
assert.ok(Math.abs(up.R2 - 0.1) < 1e-9, 'R2 upkeep');

// Verdict rules.
assert.strictEqual(rl.verdict({n: 10, d: -100, u: 0}, null), 'wait', 'too few samples');
assert.strictEqual(rl.verdict({n: 600, d: 600 * 5, u: 600 * 2}, null), 'keep', 'positive keeps');
assert.strictEqual(rl.verdict({n: 600, d: 0, u: 600 * 0.5}, null), 'keep', 'mildly negative keeps (-0.5 > -1)');
assert.strictEqual(rl.verdict({n: 600, d: 0, u: 600 * 3}, null), 'drop', 'clearly negative drops');
assert.strictEqual(rl.verdict({n: 600, d: 0, u: 600 * 3}, 'hauler'), 'short', 'short staffing keeps');

// Accumulate: R1 delivers nothing (2.83 e/t upkeep) -> negative; R2 delivers 10/tick -> positive.
for (let i = 0; i < rl.MIN_SAMPLES; i++) {
    rl.noteSamples([
        {name: 'R1', flow: {inc: {xin: 0}, sp: {xout: 0}}},
        {name: 'R2', flow: {inc: {xin: 0}, sp: {xout: 10}}},
    ]);
}
assert.strictEqual(Memory._rld.r.R1.n, rl.MIN_SAMPLES);
assert.ok(rl.valuePerTick(Memory._rld.r.R1) < -2.8);
assert.ok(rl.valuePerTick(Memory._rld.r.R2) > 9);

// Hauler short -> kept and logged, not dropped.
stub.bal = {need: 1000, have: 500};
Game.time = 100;
rl.run();
assert.strictEqual(rl.isDropped('R1'), false, 'short remote not dropped');
assert.strictEqual(Memory._rld.r.R1.short, 'hauler');
assert.ok(logs.some(l => /keep-short R1/.test(l)));

// Staffed -> dropped; positive R2 never dropped.
stub.bal = {need: 1000, have: 1000};
Game.time = 200;
rl.run();
assert.strictEqual(rl.isDropped('R1'), true, 'R1 dropped');
assert.strictEqual(rl.isDropped('R2'), false, 'R2 positive kept');
assert.ok(logs.some(l => /drop R1/.test(l)));
let st = rl.stats();
assert.strictEqual(st.dropped, 1);
assert.strictEqual(st.count, 2, 'unique remotes');

// Dropped rooms do not accumulate.
const n0 = Memory._rld.r.R1.n;
rl.noteSamples([{name: 'R1', flow: {inc: {}, sp: {xout: 100}}}]);
assert.strictEqual(Memory._rld.r.R1.n, n0);

// Reserver short on a non-SK room keeps it.
Memory._rld.r.R3 = {n: 600, d: 0, u: 600 * 3};
stub.resv = 0;
Game.time = 300;
rl.run();
assert.strictEqual(rl.isDropped('R3'), false);
assert.strictEqual(Memory._rld.r.R3.short, 'reserver');
stub.resv = 5000;

// Recheck after RECHECK_AFTER.
Game.time = 200 + rl.RECHECK_AFTER;
rl.run();
assert.strictEqual(rl.isDropped('R1'), false, 'rechecked');
assert.strictEqual(Memory._rld.r.R1.n, 0, 'fresh window');
assert.ok(logs.some(l => /recheck R1/.test(l)));
st = rl.stats();
assert.strictEqual(st.rechecked, 1);

// Rolling window halves.
const e = {n: 0, d: 0, u: 0};
Memory._rld.r.R9 = e;
for (let i = 0; i <= rl.HALVE_AT; i++) rl.noteSamples([{name: 'R9', flow: {inc: {}, sp: {xout: 4}}}]);
assert.ok(Memory._rld.r.R9.n <= rl.HALVE_AT, 'halved');
assert.ok(Math.abs(rl.valuePerTick(Memory._rld.r.R9) - 4) < 1e-9, 'mean preserved');
console.log('ok');
