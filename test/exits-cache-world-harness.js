/*
 * Local checks for the shared roomExits cache routing. Does not need the Screeps VM.
 * Run: node test/exits-cache-world-harness.js
 * SB-220: loads the real global.roomExits from default/misc/globals.Helpers.js instead of
 * testing a copy of the cache written inside this harness.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
require(path.join(__dirname, 'screeps-resolve.js'));

const EXIT_MAP = Object.freeze({
    E1N1: Object.freeze({1: 'E1S1', 3: 'W1N1', 5: 'E1N2', 7: 'E2N1'}),
    E2N2: Object.freeze({1: 'E2S2', 3: 'E1N2', 5: 'E2N3', 7: 'E3N2'}),
});

let describeCalls = 0;
global.Memory = {};
global.Game = {
    time: 1,
    creeps: {},
    rooms: {},
    map: {
        describeExits(roomName) {
            describeCalls++;
            return EXIT_MAP[roomName] || null;
        }
    }
};
if (!global._) global._ = {forEach(c, f) { Object.values(c || {}).forEach(f); }};
if (!global.log) global.log = {a() {}};

const helpers = require(path.join(ROOT, 'default', 'misc', 'globals.Helpers.js'));
helpers();
assert.strictEqual(typeof global.roomExits, 'function', 'globals.Helpers installs global.roomExits');

assert.strictEqual(describeCalls, 0, 'cache starts with no describeExits calls');

const first = global.roomExits('E1N1');
assert.strictEqual(describeCalls, 1, 'first lookup calls describeExits once');
assert.deepStrictEqual(first, EXIT_MAP.E1N1, 'first lookup returns the stub neighbor map');

const second = global.roomExits('E1N1');
assert.strictEqual(describeCalls, 1, 'second lookup does not call describeExits again');
assert.deepStrictEqual(second, EXIT_MAP.E1N1, 'cached lookup returns the same neighbors');
assert.strictEqual(second, first, 'cached lookup returns the cached exit object');

const missing = global.roomExits('E99N99');
assert.strictEqual(describeCalls, 2, 'missing room is looked up once');
assert.strictEqual(missing, null, 'missing room keeps the Helpers-style null fallback');
assert.deepStrictEqual(Object.values(missing || {}), [], 'missing room keeps the empty neighbor fallback');
assert.strictEqual(global.roomExits('E99N99'), null, 'missing room stays cached as null');
assert.strictEqual(describeCalls, 2, 'cached missing room does not call describeExits again');

const other = global.roomExits('E2N2');
assert.strictEqual(describeCalls, 3, 'a second room gets its own describeExits call');
assert.deepStrictEqual(other, EXIT_MAP.E2N2, 'second room returns its own stub neighbor map');
assert.notStrictEqual(other, first, 'different rooms keep separate cache entries');
assert.strictEqual(global.roomExits('E1N1'), first, 'first room cache entry is unchanged');
assert.strictEqual(describeCalls, 3, 'separate room entries do not re-describe');

assert.strictEqual(global.roomExits(), null, 'no room name keeps the null fallback');
assert.strictEqual(describeCalls, 3, 'no room name does not call describeExits');

// Wiring: callers route describeExits through the shared cache.
const FALLBACK_RE = /typeof global\.roomExits === 'function' \? global\.roomExits\([^)]*\) : Game\.map\.describeExits\([^)]*\)/;
const FALLBACK_GLOBAL = new RegExp(FALLBACK_RE.source, 'g');
const STABILITY_COMMENT = '// Exits are stable; use the shared roomExits cache when available.';
const EXPECTED_FALLBACKS = {
    'default/modules/module.expansion.js': 4,
    'default/modules/module.defense.js': 3,
    'default/modules/module.colonyProfile.js': 1,
    'default/modules/highCommand/hcMilitaryOps.js': 1,
    'default/modules/bodies/bodyHelpers.js': 1,
};

for (const rel of Object.keys(EXPECTED_FALLBACKS)) {
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const lines = src.split(/\r?\n/);
    const describeLines = [];
    for (let i = 0; i < lines.length; i++) {
        if (lines[i].includes('Game.map.describeExits')) {
            describeLines.push({line: i + 1, text: lines[i]});
        }
    }

    assert.strictEqual(
        describeLines.length,
        EXPECTED_FALLBACKS[rel],
        rel + ': expected ' + EXPECTED_FALLBACKS[rel] + ' roomExits fallbacks, found ' + describeLines.length
    );
    for (const hit of describeLines) {
        assert(
            FALLBACK_RE.test(hit.text),
            rel + ':' + hit.line + ' has Game.map.describeExits outside the roomExits fallback: ' + hit.text.trim()
        );
    }

    const stripped = src.replace(FALLBACK_GLOBAL, '');
    assert(!stripped.includes('Game.map.describeExits'), rel + ' has an unguarded Game.map.describeExits call');
    assert(src.includes(STABILITY_COMMENT), rel + ' is missing the roomExits stability comment');
}

const defenseSrc = fs.readFileSync(path.join(ROOT, 'default/modules/module.defense.js'), 'utf8');
assert(
    defenseSrc.includes("const exits = (typeof global.roomExits === 'function' ? global.roomExits(this.room.name) : Game.map.describeExits(this.room.name)) || {};"),
    'defense run() roomExits fallback changed'
);

console.log('exits cache world harness ok');
