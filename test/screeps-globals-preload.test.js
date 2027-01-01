'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('vm');
require('./screeps-globals');

test('shared preload provides Screeps constants, Game.cpu.getUsed, and lodash _', () => {
    assert.equal(globalThis.MOVE, 'move');
    assert.equal(globalThis.STRUCTURE_TOWER, 'tower');
    assert.equal(typeof globalThis.Game.cpu.getUsed, 'function');
    assert.equal(typeof globalThis.Game.cpu.getUsed(), 'number');
    assert.equal(typeof globalThis._, 'object');
    assert.deepEqual(globalThis._.filter([1, 2, 3, 4], (n) => n % 2 === 0), [2, 4]);
    assert.equal(globalThis._.sum([1, 2, 3]), 6);
});

test('shared preload populates vm contexts without overwriting harness overrides', () => {
    const ctx = vm.createContext({ MOVE: 'custom-move', Game: { time: 42 } });
    assert.equal(ctx.MOVE, 'custom-move');
    assert.equal(ctx.WORK, 'work');
    assert.equal(ctx.Game.time, 42);
    assert.equal(typeof ctx.Game.cpu.getUsed, 'function');
    assert.equal(typeof ctx._.filter, 'function');
});
