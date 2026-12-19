'use strict';

// Harness: each tower picks its nearest unclaimed repair target.
// The per-room tower repair energy baseline is not in the supplied data. It must be
// recorded from live telemetry before this change is compared against it.

const assert = require('assert');
const Module = require('module');
const path = require('path');

const origLoad = Module._load;
Module._load = function (request) {
    if (request === 'spawnFlow') return {ENERGY_ACCRUAL_FLOOR: 0, markTowersEngaged() {}};
    if (request === 'module.threatDecay') return {readThreat: () => 0};
    if (request === 'planGeomRoads') return {getOwnedRoadKeepSet: () => null};
    return origLoad.apply(this, arguments);
};

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';

const tc = require(path.join(__dirname, '../default/modules/module.towerController.js'));

function pos(x, y) {
    return {
        x, y,
        getRangeTo(o) {
            const p = o.pos || o;
            return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
        }
    };
}

function obj(id, x, y) {
    return {id, pos: pos(x, y)};
}

function testEachTowerPicksNearest() {
    const t1 = {pos: pos(0, 0)};
    const t2 = {pos: pos(20, 0)};
    const a = obj('A', 2, 0);
    const b = obj('B', 18, 0);
    const list = [a, b];
    const claimed = new Set();

    const pick1 = tc.nearestRepairTarget(t1, list, claimed);
    claimed.add(pick1);
    const pick2 = tc.nearestRepairTarget(t2, list, claimed);

    assert.strictEqual(pick1, a, 'tower at 0,0 picks the target at 2,0');
    assert.strictEqual(pick2, b, 'tower at 20,0 picks the target at 18,0');
}

function testSkipsClaimedNearTarget() {
    const t1 = {pos: pos(0, 0)};
    const t2 = {pos: pos(1, 0)};
    const a = obj('A', 2, 0);
    const b = obj('B', 30, 0);
    const list = [a, b];
    const claimed = new Set();

    claimed.add(tc.nearestRepairTarget(t1, list, claimed));
    const pick2 = tc.nearestRepairTarget(t2, list, claimed);

    assert.strictEqual(pick2, b, 'second tower skips claimed nearest target');
}

function testNearestUnclaimedBeatsNearerClaimed() {
    const t = {pos: pos(0, 0)};
    const a = obj('A', 1, 0);
    const b = obj('B', 5, 0);
    const claimed = new Set([a]);

    assert.strictEqual(tc.nearestRepairTarget(t, [a, b], claimed), b,
        'unclaimed target is chosen over a nearer claimed one');
}

function testFallbackWhenAllClaimed() {
    const t1 = {pos: pos(0, 0)};
    const t2 = {pos: pos(9, 0)};
    const a = obj('A', 2, 0);
    const claimed = new Set([a]);

    assert.strictEqual(tc.nearestRepairTarget(t1, [a], claimed), a, 'falls back to nearest overall');
    assert.strictEqual(tc.nearestRepairTarget(t2, [a], claimed), a, 'falls back for second tower too');
}

function testEmptyListReturnsNull() {
    assert.strictEqual(tc.nearestRepairTarget({pos: pos(0, 0)}, [], new Set()), null, 'empty list yields null');
}

testEachTowerPicksNearest();
testSkipsClaimedNearTarget();
testNearestUnclaimedBeatsNearerClaimed();
testFallbackWhenAllClaimed();
testEmptyListReturnsNull();
console.log('tower-nearest-target-harness: all tests passed');
