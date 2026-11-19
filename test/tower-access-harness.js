'use strict';
/**
 * Regression harness for PR #110: tower hubs must not sit on reserved
 * corridor tiles. Covers default/modules/roomPlanner/planAccess.js.
 * planAccess.js has no bare-name requires, so no stubs are needed.
 * Run: node test/tower-access-harness.js
 */
const assert = require('assert');
const path = require('path');

let access = null;
try {
    access = require(path.join(__dirname, '..', 'default', 'modules', 'roomPlanner', 'planAccess.js'));
} catch (e) {
    console.log('FAIL load planAccess.js: ' + e.message);
    process.exit(1);
}

// pack = x + y*50, same as the live plan layer
function pack(x, y) {
    return x + y * 50;
}

// E44S23 live corridor tiles that already have towers
function corridorFixture() {
    const packed = [
        pack(10, 39),
        pack(13, 36),
        pack(13, 38),
        pack(13, 40),
        pack(13, 42),
        pack(12, 37),
    ];
    return {packed, reserved: access.reservedKeysFromPackedCorridors(packed)};
}

function towerHubs() {
    return [
        {x: 13, y: 38},
        {x: 10, y: 39},
        {x: 13, y: 40},
        {x: 13, y: 36},
        {x: 13, y: 42},
        {x: 9, y: 41},
    ];
}

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

check('packed corridor keys are reserved and unpack correctly', () => {
    const {reserved} = corridorFixture();
    assert.ok(reserved.has('10,39'));
    assert.ok(reserved.has('13,36'));
    assert.ok(reserved.has('13,42'));
    assert.ok(!reserved.has('9,41'), 'non-corridor tower tile is not reserved');
    assert.strictEqual(access.unpackCorridorKey(pack(13, 36)), '13,36');
    assert.ok(access.isAccessReservedTile(reserved, 13, 36));
    assert.ok(!access.isAccessReservedTile(reserved, 9, 41));
});

check('E44S23 fixture leaves only (9,41) after the hub filter', () => {
    const {reserved} = corridorFixture();
    const filtered = access.filterHubsOffReserved(towerHubs(), reserved);
    assert.deepStrictEqual(filtered, [{x: 9, y: 41}], 'only the off-corridor hub remains');
    assert.deepStrictEqual(access.filterHubsOffReserved(towerHubs(), new Set()), towerHubs(), 'empty reserved keeps all');
    assert.deepStrictEqual(access.filterHubsOffReserved([], reserved), []);
    assert.deepStrictEqual(access.filterHubsOffReserved(null, reserved), []);
});

check('a newly reserved walk tile rejects that candidate', () => {
    const {reserved} = corridorFixture();
    assert.deepStrictEqual(
        access.filterHubsOffReserved([{x: 16, y: 37}, {x: 8, y: 35}], reserved),
        [{x: 16, y: 37}, {x: 8, y: 35}]
    );
    reserved.add('16,37');
    assert.deepStrictEqual(
        access.filterHubsOffReserved([{x: 16, y: 37}, {x: 8, y: 35}], reserved),
        [{x: 8, y: 35}]
    );
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
