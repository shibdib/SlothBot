'use strict';
// Regression: nuke rampart targets must use the real blast radius (2), include
// towers and labs inside it, exclude storage outside it, and order by priority.
const assert = require('assert');
const path = require('path');
const {nukeRampartTargets, NUKE_DAMAGE_RANGE} = require(
    path.join(__dirname, '..', 'default', 'modules', 'module.nukeTargets.js')
);

let failed = 0;
let passed = 0;

function check(name, fn) {
    try {
        fn();
        passed++;
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}

function structure(type, x, y) {
    return {structureType: type, pos: {x, y}};
}

const nukes = [{pos: {x: 25, y: 25}}];

check('blast radius is 2', () => {
    assert.strictEqual(NUKE_DAMAGE_RANGE, 2);
});

check('tower at range 2 is included', () => {
    const out = nukeRampartTargets(nukes, [structure('tower', 27, 25)]);
    assert.deepStrictEqual(out, [{x: 27, y: 25}]);
});

check('lab at range 1 is included', () => {
    const out = nukeRampartTargets(nukes, [structure('lab', 26, 26)]);
    assert.deepStrictEqual(out, [{x: 26, y: 26}]);
});

check('storage at range 4 is excluded', () => {
    const out = nukeRampartTargets(nukes, [structure('storage', 29, 25)]);
    assert.deepStrictEqual(out, []);
});

check('structure at range 3 is excluded', () => {
    const out = nukeRampartTargets(nukes, [structure('tower', 28, 25)]);
    assert.deepStrictEqual(out, []);
});

check('already covered tiles are skipped', () => {
    const out = nukeRampartTargets(nukes, [structure('lab', 26, 26)], new Set(['26x26']));
    assert.deepStrictEqual(out, []);
});

check('spawn is ordered before lab and tower', () => {
    const out = nukeRampartTargets(nukes, [
        structure('lab', 24, 25),
        structure('tower', 25, 26),
        structure('spawn', 23, 25),
    ]);
    assert.deepStrictEqual(out, [{x: 23, y: 25}, {x: 25, y: 26}, {x: 24, y: 25}]);
});

check('non-target types are ignored', () => {
    const out = nukeRampartTargets(nukes, [structure('road', 25, 26), structure('container', 24, 24)]);
    assert.deepStrictEqual(out, []);
});

check('duplicate tiles are returned once', () => {
    const out = nukeRampartTargets(nukes, [structure('tower', 26, 25), structure('lab', 26, 25)]);
    assert.deepStrictEqual(out, [{x: 26, y: 25}]);
});

console.log(`${passed} passed, ${failed} failed`);
if (failed) process.exit(1);
