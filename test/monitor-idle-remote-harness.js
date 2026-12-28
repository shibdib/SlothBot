'use strict';
// Regression: idle remotes must report noHauler/sourceIdle when unparked,
// and a parked SK remote must not stay flagged for missing staff.

const assert = require('assert');
const monitor = require('../default/modules/module.monitor.js');

const idle = monitor.remoteWhy({
    h: 0, sk: false, res: 1000, haulerKnown: true, total: 1, covered: 0, haul: 0,
    active: 0, minerKnown: true, samples: 0, net: 0,
});
assert.ok(idle.why.indexOf('noHauler') >= 0, 'idle unparked remote should report noHauler');
assert.ok(idle.why.indexOf('sourceIdle') >= 0, 'idle unparked remote should report sourceIdle');

const parkedSk = monitor.remoteWhy({
    h: 0, sk: true, skip: 'budget', res: 0, haulerKnown: true, total: 3, covered: 0, haul: 0,
    active: 0, minerKnown: true, samples: 1, net: 0,
});
assert.strictEqual(parkedSk.why.indexOf('noHauler'), -1, 'parked SK remote must not report noHauler');
assert.strictEqual(parkedSk.why.indexOf('sourceIdle'), -1, 'parked SK remote must not report sourceIdle');
assert.strictEqual(parkedSk.why.indexOf('unreserved'), -1, 'parked SK remote must not report unreserved');

const parkedHostile = monitor.remoteWhy({
    h: 2, sk: false, parked: true, res: 1000, haulerKnown: true, total: 2, covered: 0, haul: 0,
    active: 0, minerKnown: true, samples: 5, net: -20,
});
assert.ok(parkedHostile.why.indexOf('hostile') >= 0, 'parked remote keeps hostile');
assert.ok(parkedHostile.why.indexOf('negativeNet') >= 0, 'parked remote keeps negativeNet');

console.log('monitor-idle-remote-harness: ok');
