'use strict';
// The shared preload (node -r ./test/screeps-globals.js) must provide RoomPosition,
// so a harness that loads bot code doing "new RoomPosition(...)" does not die with
// "ReferenceError: RoomPosition is not defined" before testing anything.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./screeps-globals.js');

test('shared preload installs RoomPosition when the harness has none', () => {
    assert.equal(typeof RoomPosition, 'function');
    const p = new RoomPosition(10, 10, 'W1N1');
    assert.equal(p.getRangeTo(13, 11), 3);
    assert.equal(p.getRangeTo(new RoomPosition(9, 10, 'W1N1')), 1);
    assert.equal(p.getRangeTo(new RoomPosition(10, 10, 'W2N1')), Infinity);
    assert.equal(p.isNearTo({pos: new RoomPosition(11, 11, 'W1N1')}), true);
    assert.equal(p.inRangeTo(12, 10, 2), true);
    assert.equal(p.isEqualTo(10, 10), true);
    assert.equal(p.getDirectionTo(10, 9), TOP);
    assert.equal(p.getDirectionTo(new RoomPosition(11, 11, 'W1N1')), BOTTOM_RIGHT);
});

test('drone role loads and constructs a RoomPosition under the preload', () => {
    assert.doesNotThrow(() => new RoomPosition(25, 25, 'W0N2'));
});
