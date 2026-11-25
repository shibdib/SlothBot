/*
 * Locks colony movement order: trailers, workers by priority, named ties,
 * a creep with no memory (hostile/ally), idle waiters, and tow-truck trailers.
 * Run: node test/sort-decorate-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default/modules/pathFinder/pathTraffic.js');

global.MOVE = 'move';
global.OK = 0;
global.ERR_TIRED = -11;
// pathTraffic builds its spawn-exit direction table at module load.
global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.PRIORITIES = {
    hauler: 2,
    drone: 3,
    upgrader: 6,
};
global.Game = {time: 100, rooms: {}};

const pathUtilsStub = {
    getShibMove: () => null,
    clearShibMove: () => {},
    isParkedWorkTile: () => false,
    isImmobileBlocker: () => false,
    isPullSwapBlocker: () => false,
    isOffAssignedRemote: () => false,
};

function loadTraffic() {
    const src = fs.readFileSync(FILE, 'utf8');
    const module = {exports: {}};
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module) {\n' + src + '\n})',
        {filename: FILE}
    );
    wrapper(module.exports, (name) => {
        if (name === 'pathUtils') return pathUtilsStub;
        throw new Error('unexpected require ' + name);
    }, module);
    return module.exports;
}

const traffic = loadTraffic();
let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function mk(name, memory) {
    return {name, id: name, my: true, fatigue: 0, memory};
}

const input = [
    mk('hauler_b', {role: 'hauler'}),
    mk('idle1', {role: 'drone', idle: Game.time + 100}),
    mk('hostile'),
    mk('upgrader_c', {role: 'upgrader'}),
    mk('tow1', {trailer: true, role: 'hauler'}),
    mk('hauler_a', {role: 'hauler'}),
    mk('trail2', {role: 'hauler', towDestination: {x: 1, y: 1}, towCreep: 'tow1'}),
];
const before = input.map((c) => c.name);

const expected = ['tow1', 'hauler_a', 'hauler_b', 'upgrader_c', 'hostile', 'idle1', 'trail2'];
const sorted = traffic.sortCreepsForMovement(input);
const got = sorted.map((c) => c.name);

assert(JSON.stringify(got) === JSON.stringify(expected),
    'order mismatch: got ' + got.join(',') + ' expected ' + expected.join(','));
assert(JSON.stringify(input.map((c) => c.name)) === JSON.stringify(before),
    'input array is not mutated');

const again = traffic.sortCreepsForMovement(sorted).map((c) => c.name);
assert(JSON.stringify(again) === JSON.stringify(expected), 'sort is stable on a second pass');

assert(traffic.sortCreepsForMovement([]).length === 0, 'empty input returns an empty list');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('sort decorate harness ok');
