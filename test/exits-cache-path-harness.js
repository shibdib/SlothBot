/*
 * Local checks that pathFinder exit lookups go through the lifetime roomExits cache.
 * Run: node test/exits-cache-path-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const HELPERS = path.join(ROOT, 'default/misc/globals.Helpers.js');
const PATH_FILES = [
    'default/modules/pathFinder/pathFormation.js',
    'default/modules/pathFinder/pathMatrix.js',
    'default/modules/pathFinder/pathNetwork.js',
    'default/modules/pathFinder/pathRoute.js',
    'default/modules/pathFinder/pathKite.js',
];

const EXITS = {
    E1N1: {1: 'E1N2', 3: 'E2N1', 5: 'E1N0', 7: 'E0N1'},
    E2N1: {1: 'E2N2', 3: 'E3N1', 5: 'E2N0', 7: 'E1N1'},
};

let describeCalls = 0;
global.Game = {
    time: 1000,
    map: {
        describeExits(roomName) {
            describeCalls++;
            const exits = EXITS[roomName];
            return exits ? Object.assign({}, exits) : null;
        },
    },
};

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function same(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
}

function loadHelpers() {
    const src = fs.readFileSync(HELPERS, 'utf8');
    const mod = {exports: {}};
    const wrapper = vm.runInThisContext('(function (module) {\n' + src + '\n})', {filename: HELPERS});
    wrapper(mod);
    mod.exports();
}

function cachedExitsFactory(file) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const match = /function cachedExits\(roomName\) \{[\s\S]*?\n\}/.exec(src);
    if (!match) return null;
    return new Function('global', 'Game', match[0] + '\nreturn cachedExits;');
}

loadHelpers();
assert(typeof global.roomExits === 'function', 'globals.Helpers installs global.roomExits');

describeCalls = 0;
const firstE1 = global.roomExits('E1N1');
assert(describeCalls === 1, 'first lookup of E1N1 calls describeExits once');
assert(same(firstE1, EXITS.E1N1), 'first lookup returns the stub exit map');
const callsAfterFirst = describeCalls;
const secondE1 = global.roomExits('E1N1');
assert(describeCalls === callsAfterFirst, 'second lookup of E1N1 is served from the cache');
assert(same(secondE1, EXITS.E1N1), 'cached lookup returns the same exit map');

const missing1 = global.roomExits('X9Y9');
const missingCallsAfter = describeCalls;
assert(missing1 === null, 'missing room returns null like describeExits');
const missing2 = global.roomExits('X9Y9');
assert(missing2 === null && describeCalls === missingCallsAfter,
    'missing room null is cached, no second describeExits call');

const beforeE2 = describeCalls;
const e2 = global.roomExits('E2N1');
assert(describeCalls === beforeE2 + 1, 'a second room gets its own cache entry');
assert(same(e2, EXITS.E2N1) && !same(e2, firstE1), 'two rooms keep separate exit maps');

for (const file of PATH_FILES) {
    const factory = cachedExitsFactory(file);
    assert(factory !== null, file + ' defines cachedExits(roomName)');
    if (!factory) continue;
    const local = factory(global, global.Game);
    const before = describeCalls;
    assert(same(local('E1N1'), EXITS.E1N1), file + ': cachedExits returns the stub exit map');
    assert(describeCalls === before, file + ': cachedExits hits the roomExits cache');
    assert(local('X9Y9') === null, file + ': missing room keeps the null fallback');
}

for (const file of PATH_FILES) {
    const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
    const lines = src.split(/\r?\n/);
    let raw = 0;
    for (const line of lines) {
        if (line.includes('Game.map.describeExits(') && !line.includes('roomExits')) raw++;
    }
    assert(raw === 0, file + ': no raw Game.map.describeExits call outside a roomExits fallback');
    const uses = src.split('cachedExits(').length - 1;
    assert(uses >= 2, file + ': routes exit lookups through cachedExits');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('exits cache path harness ok');
