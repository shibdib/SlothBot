/*
 * warehouseBag always caches storage+terminal for the tick, even before
 * FIND_STRUCTURES has grouped factory/labs. A later filled pass upgrades
 * that bag in place.
 * Run: node test/whbag-always-tick-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');
require('./screeps-globals.js');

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
let terminalReads = 0;
let factoryReads = 0;
let labReads = 0;
let extraReads = 0;

// Count reads of one resource value per pass over a store, plus every access
// of a resource that is not actually in the store (the old RESOURCES_ALL walk).
function countingStore(base, counter, extraCounter) {
    for (const res of Object.keys(base)) {
        assert(RESOURCES_ALL.includes(res), 'mock store resource is a standard resource: ' + res);
    }
    return new Proxy(base, {
        get: function (target, prop, recv) {
            if (prop === RESOURCE_ENERGY) counter();
            if (typeof prop === 'string' && extraCounter && !(prop in target)
                && RESOURCES_ALL.includes(prop)) extraCounter();
            return Reflect.get(target, prop, recv);
        },
    });
}

function makeRoom() {
    const storageStore = countingStore({
        [RESOURCE_ENERGY]: 1000,
        [RESOURCE_CATALYZED_GHODIUM_ACID]: 5,
        [RESOURCE_HYDROGEN]: 0,
    }, function () { storageReads++; }, function () { extraReads++; });
    const terminalStore = countingStore({
        [RESOURCE_ENERGY]: 200,
        [RESOURCE_CATALYZED_GHODIUM_ACID]: 7,
    }, function () { terminalReads++; }, function () { extraReads++; });
    const factoryStore = countingStore({
        [RESOURCE_ENERGY]: 50,
        [RESOURCE_BATTERY]: 12,
    }, function () { factoryReads++; }, function () { extraReads++; });
    const labStore = countingStore({
        [RESOURCE_ENERGY]: 3,
        [RESOURCE_OXYGEN]: 9,
    }, function () { labReads++; }, function () { extraReads++; });
    return {
        name: 'W1',
        storage: {store: storageStore},
        terminal: {store: terminalStore},
        factory: {store: factoryStore},
        labs: [{store: labStore}],
        _structuresByType: null,
        _structuresByType_ts: 0,
    };
}

assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.includes(RESOURCE_ENERGY), 'full Screeps constants are preloaded');
assert(RESOURCES_ALL.length > 50, 'RESOURCES_ALL is the full official list, got ' + RESOURCES_ALL.length);

const room = makeRoom();
storageReads = 0;
terminalReads = 0;
factoryReads = 0;
labReads = 0;
extraReads = 0;
assert(termKeep.warehouseAmount(room, RESOURCE_ENERGY) === 1200, 'cold bag uses storage and terminal energy');
assert(termKeep.warehouseAmount(room, RESOURCE_ENERGY) === 1200, 'second call same tick');
assert(termKeep.warehouseAmount(room, RESOURCE_CATALYZED_GHODIUM_ACID) === 12, 'same bag serves another resource');
assert(termKeep.warehouseAmount(room, RESOURCE_HYDROGEN) === 0, 'zero amount stays zero');
assert(storageReads === 1, 'storage store read once while unfilled (got ' + storageReads + ')');
assert(terminalReads === 1, 'terminal store read once while unfilled (got ' + terminalReads + ')');
assert(factoryReads === 0, 'factory is not walked before structures fill');
assert(labReads === 0, 'labs are not walked before structures fill');
assert(extraReads === 0, 'sparse stores are not walked via RESOURCES_ALL (extraReads=' + extraReads + ')');

// The same tick's cache is extended when factories and labs become available.
room._structuresByType = {_allFilled: true};
room._structuresByType_ts = Game.time;
assert(termKeep.warehouseAmount(room, RESOURCE_ENERGY) === 1253, 'filled pass adds factory and lab energy');
assert(termKeep.warehouseAmount(room, RESOURCE_ENERGY) === 1253, 'filled bag is reused');
assert(termKeep.warehouseAmount(room, RESOURCE_BATTERY) === 12, 'factory commodity is included');
assert(termKeep.warehouseAmount(room, RESOURCE_OXYGEN) === 9, 'lab mineral is included');
assert(factoryReads === 1, 'factory store read once after fill (got ' + factoryReads + ')');
assert(labReads === 1, 'lab store read once after fill (got ' + labReads + ')');
assert(storageReads === 1, 'storage is not re-read on the upgrade (got ' + storageReads + ')');
assert(terminalReads === 1, 'terminal is not re-read on the upgrade (got ' + terminalReads + ')');
assert(extraReads === 0, 'filled factory/lab stores still skip RESOURCES_ALL (extraReads=' + extraReads + ')');

// Change the underlying stores through their targets; the same tick must keep
// returning the cached values, and the next tick must read the new ones.
Game.time = 101;
assert(termKeep.warehouseAmount(room, RESOURCE_ENERGY) === 1200, 'next tick drops the bag before fill');
assert(storageReads === 2, 'next tick re-reads storage (got ' + storageReads + ')');
assert(terminalReads === 2, 'next tick re-reads terminal (got ' + terminalReads + ')');
assert(factoryReads === 1, 'next tick does not use the previous filled structures');

const changing = {[RESOURCE_ENERGY]: 40, [RESOURCE_POWER]: 2};
const changeRoom = {
    name: 'W2',
    storage: {store: changing},
    terminal: null,
    factory: null,
    labs: [],
};
assert(termKeep.warehouseAmount(changeRoom, RESOURCE_ENERGY) === 40, 'first read of changing storage');
changing[RESOURCE_ENERGY] = 75;
delete changing[RESOURCE_POWER];
assert(termKeep.warehouseAmount(changeRoom, RESOURCE_ENERGY) === 40, 'same tick returns cached energy after a change');
assert(termKeep.warehouseAmount(changeRoom, RESOURCE_POWER) === 2, 'same tick returns cached resource after removal');
Game.time = 102;
assert(termKeep.warehouseAmount(changeRoom, RESOURCE_ENERGY) === 75, 'next tick returns changed energy');
assert(termKeep.warehouseAmount(changeRoom, RESOURCE_POWER) === 0, 'next tick drops removed resource');

// Every standard Screeps resource can be held by a store and must be counted.
const everyResource = {};
RESOURCES_ALL.forEach(function (res, i) { everyResource[res] = i + 1; });
const allRoom = {
    name: 'W3',
    storage: {store: everyResource},
    terminal: {store: {[RESOURCE_ENERGY]: 4}},
    factory: null,
    labs: [],
};
RESOURCES_ALL.forEach(function (res, i) {
    const expected = i + 1 + (res === RESOURCE_ENERGY ? 4 : 0);
    assert(termKeep.warehouseAmount(allRoom, res) === expected, 'standard resource is counted: ' + res);
});

if (failed) {
    process.exit(1);
}
console.log('whbag-always-tick-harness: PASS');
process.exit(0);
