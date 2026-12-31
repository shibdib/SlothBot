'use strict';
// Helper for consolidated harnesses: runs a fixture harness as if it lived in
// test/, so its __dirname-relative paths to default/ resolve unchanged.
// Usage: node [-r ./test/screeps-resolve.js] test/fixtures/consolidated/run-as-test.js <fixture file> <name as in test/>
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const Module = require('module');
const file = process.argv[2];
const asName = process.argv[3];
const testDir = path.resolve(__dirname, '..', '..');

// Preload the full standard Screeps constants for every child harness. This
// also patches vm.createContext, so harnesses that evaluate bot source in a vm
// sandbox get the complete constants list too.
require(path.join(testDir, 'screeps-globals.js'));

// Fail fast if the preload did not install the full standard constants, both
// on the global object and in vm contexts the child harness creates.
const assert = require('assert');
assert.strictEqual(global.MOVE, 'move', 'full Screeps constants are preloaded (MOVE)');
assert.strictEqual(global.RIGHT, 3, 'full Screeps constants are preloaded (RIGHT)');
assert.strictEqual(vm.runInNewContext('MOVE + ":" + ERR_TIRED', {}), 'move:-11',
    'vm contexts receive the full Screeps constants');

// Fail fast if the real pathUtils lacks the maze-ops helpers that fixtures
// layer their stubs over ({...realPathUtils, <overrides>}). pathUtils has no
// top-level requires, so loading it here is side-effect free.
const realPathUtilsForCheck = require(path.join(testDir, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));
assert.strictEqual(typeof realPathUtilsForCheck.mazeOpsCapForSearch, 'function',
    'real pathUtils exports mazeOpsCapForSearch');
assert.strictEqual(typeof realPathUtilsForCheck.HOP_MAXOPS, 'number',
    'real pathUtils exports HOP_MAXOPS');
assert.strictEqual(typeof realPathUtilsForCheck.ECON_MAZE_MAXOPS, 'number',
    'real pathUtils exports ECON_MAZE_MAXOPS');

// Module stubs: a fixture that stubs a bot module such as 'pathUtils' must
// layer its overrides over the real module ({...realPathUtils, <overrides>},
// with realPathUtils required by relative path from the fixture) so exports
// added later are never missing from the stub. This runner does not patch
// require; each fixture owns its stub wiring. Fixtures preload the full
// standard Screeps constants with require(path.join(__dirname,
// 'screeps-globals.js')); __dirname is test/ here.
const filename = path.join(testDir, asName);
const src = fs.readFileSync(file, 'utf8');
const fn = vm.runInThisContext(
    '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
    {filename}
);
const mod = {exports: {}};
fn(mod.exports, Module.createRequire(filename), mod, filename, testDir);
