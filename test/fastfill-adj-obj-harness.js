/*
 * Seated fast filler uses the liveList object already resolved this tick.
 * Run: node test/fastfill-adj-obj-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    return origRequire.apply(this, arguments);
};

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_CONTAINER = 'container';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_STORAGE = 'storage';
global.RESOURCE_ENERGY = 'energy';
global.OK = 0;
global.ERR_FULL = -8;
global.ERR_NOT_ENOUGH_RESOURCES = -6;

let lookups = 0;
const ext = {
    id: 'ext1',
    structureType: 'extension',
    store: {
        getFreeCapacity: function () { return 50; },
    },
};
ext.store[RESOURCE_ENERGY] = 0;

global.Game = {
    time: 10,
    getObjectById: function (id) {
        lookups++;
        return id === 'ext1' ? ext : null;
    },
};

const RoleFastFiller = require(path.join(ROOT, 'default/roles/role.fastFiller.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let transferred = 0;
const creep = {
    memory: {other: {ffAdj: 10, ffX: 10, ffY: 10, ffSinks: ['ext1'], ffSources: []}, seat: {x: 10, y: 10}, colony: 'W1'},
    pos: {x: 10, y: 10, roomName: 'W1'},
    room: {name: 'W1'},
    store: {
        getFreeCapacity: function () { return 0; },
    },
    transfer: function (target, res) {
        transferred++;
        assert(target === ext, 'transfer uses the liveList object');
        assert(res === 'energy', 'transfers energy');
        return 0;
    },
    withdraw: function () { throw new Error('should not withdraw'); },
};
creep.store[RESOURCE_ENERGY] = 50;

lookups = 0;
new RoleFastFiller(creep);
assert(transferred === 1, 'one transfer ran');
assert(lookups === 1, 'sink id resolved once via liveList (got ' + lookups + ')');

if (failed) {
    process.exit(1);
}
console.log('fastfill-adj-obj-harness: PASS');
process.exit(0);
