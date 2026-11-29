/*
 * warehouseBag always caches storage+terminal for the tick, even before
 * FIND_STRUCTURES has grouped factory/labs. A later filled pass upgrades
 * that bag in place.
 * Run: node test/whbag-always-tick-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const stubs = {
    'module.colonyProfile': {isLaunchRoom: function () { return false; }, isCoreRoom: function () { return false; }},
    spawnFlow: {powerSinkKeepAmount: function () { return 0; }},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.Game = {time: 100};

const termKeep = require(path.join(ROOT, 'default/modules/terminal/termKeep.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let storageReads = 0;
let factoryReads = 0;

function countingStore(base, counter) {
    return new Proxy(base, {
        ownKeys: function (target) {
            counter();
            return Reflect.ownKeys(target);
        },
        get: function (target, prop, recv) {
            if (prop === Symbol.iterator) return undefined;
            return Reflect.get(target, prop, recv);
        },
    });
}

function makeRoom() {
    const storageStore = countingStore({energy: 1000, X: 5}, function () { storageReads++; });
    const factoryStore = countingStore({energy: 50}, function () { factoryReads++; });
    return {
        name: 'W1',
        storage: {store: storageStore},
        terminal: null,
        factory: {store: factoryStore},
        labs: [],
        _structuresByType: null,
        _structuresByType_ts: 0,
    };
}

const room = makeRoom();
storageReads = 0;
factoryReads = 0;
assert(termKeep.warehouseAmount(room, 'energy') === 1000, 'cold bag uses storage energy');
assert(termKeep.warehouseAmount(room, 'energy') === 1000, 'second call same tick');
assert(termKeep.warehouseAmount(room, 'X') === 5, 'same bag serves another resource');
assert(storageReads === 1, 'storage store enumerated once while unfilled (got ' + storageReads + ')');
assert(factoryReads === 0, 'factory is not walked before structures fill');

room._structuresByType = {_allFilled: true};
room._structuresByType_ts = Game.time;
assert(termKeep.warehouseAmount(room, 'energy') === 1050, 'filled pass adds factory energy');
assert(termKeep.warehouseAmount(room, 'energy') === 1050, 'filled bag is reused');
assert(factoryReads === 1, 'factory store enumerated once after fill (got ' + factoryReads + ')');
assert(storageReads === 1, 'storage is not re-enumerated on the upgrade (got ' + storageReads + ')');

Game.time = 101;
assert(termKeep.warehouseAmount(room, 'energy') === 1000, 'next tick drops the bag before fill');
assert(storageReads === 2, 'next tick re-reads storage (got ' + storageReads + ')');

if (failed) {
    process.exit(1);
}
console.log('whbag-always-tick-harness: PASS');
process.exit(0);
