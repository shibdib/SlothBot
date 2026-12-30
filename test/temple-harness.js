/*
 * Temple room mode regression harness.
 * Run: node test/temple-harness.js
 * Fails on origin/dev (no temple module / no isTempleRoom symbol).
 */
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');

global.Memory = {rooms: {E1N1: {temple: true}, E2N2: {}}};
global.Game = {time: 100};

const temple = require('../default/modules/temple');
assert.strictEqual(typeof temple.isTempleRoom, 'function', 'isTempleRoom must exist');
assert.strictEqual(temple.isTempleRoom('E1N1'), true);
assert.strictEqual(temple.isTempleRoom('E2N2'), false);
assert.strictEqual(temple.isTempleRoom({name: 'E3N3', memory: {temple: true}}), true);
assert.strictEqual(temple.isTempleRoom({name: 'E4N4', memory: {}}), false);
assert.strictEqual(temple.isTempleRoom(null), false);
assert.strictEqual(temple.isTempleRoom(undefined), false);
if (typeof temple.templeRclCap === 'function') {
    assert.strictEqual(temple.templeRclCap('E1N1'), 7);
    assert.strictEqual(temple.templeRclCap('E2N2'), 8);
}

const root = path.join(__dirname, '..');
const consumers = [
    'default/modules/roomPlanner/planOrchestrator.js',
    'default/modules/terminal/termTransfers.js',
    'default/modules/bodies/bodyEconomic.js',
    'default/roles/role.upgrader.js',
];
for (const rel of consumers) {
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(src.includes('isTempleRoom'), rel + ' must consult isTempleRoom');
}
const orch = fs.readFileSync(path.join(root, consumers[0]), 'utf8');
assert.ok(orch.includes('mem.temple'), 'planOrchestrator fingerprint must include mem.temple');

console.log('temple-harness: ok');
