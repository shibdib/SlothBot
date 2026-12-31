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

// Several consolidated harnesses hand-stub 'pathUtils' and predate the
// maze-ops budget exports pathMove.js now imports at load time. Wire the real
// module's exports in for those three names only when the stub lacks them, so
// pathMove.js always sees the production helpers. Every other stub entry
// (call counters, overrides) is left exactly as the harness wrote it.
// This only covers harnesses that load pathMove.js through Module require.
// Harnesses that evaluate pathMove.js in a vm with their own require must
// build their stub as {...realPathUtils, <overrides>} instead.
const MAZE_OPS_EXPORTS = ['HOP_MAXOPS', 'ECON_MAZE_MAXOPS', 'mazeOpsCapForSearch'];
const realPathUtils = require(path.join(testDir, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));
const origRequire = Module.prototype.require;
Module.prototype.require = function (request) {
    const loaded = origRequire.apply(this, arguments);
    if (request === 'pathUtils' && loaded && loaded !== realPathUtils) {
        for (const key of MAZE_OPS_EXPORTS) {
            if (loaded[key] === undefined) loaded[key] = realPathUtils[key];
        }
    }
    return loaded;
};
const filename = path.join(testDir, asName);
const src = fs.readFileSync(file, 'utf8');
const fn = vm.runInThisContext(
    '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
    {filename}
);
const mod = {exports: {}};
fn(mod.exports, Module.createRequire(filename), mod, filename, testDir);
