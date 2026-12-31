'use strict';
/*
 * Regression: the energy ledger read Game.creeps twice per sample tick
 * (stock pass plus snapshot/border pass). It must read it once per tick via
 * the shared creep index, and the window accounting must be unchanged.
 */
const assert = require('assert');
const Module = require('module');
const path = require('path');

const MODULES = path.join(__dirname, '..', 'default', 'modules');
const LEDGER_PATH = path.join(MODULES, 'module.energyLedger.js');
const TRACKER_PATH = path.join(MODULES, 'module.energyTracker.js');

const sliceBudget = {
    begin(name, cap) {
        return {cap, enter() {}, over() { return false; }, spent() { return 0; }, end() {}};
    },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'module.sliceBudget') return sliceBudget;
    if (request === 'tools.profiler') return {registerObject() {}};
    if (request === 'module.energyTracker') return origLoad.call(this, TRACKER_PATH, parent, isMain);
    return origLoad.apply(this, arguments);
};

Object.assign(global, {
    FIND_DROPPED_RESOURCES: 1,
    FIND_TOMBSTONES: 2,
    FIND_RUINS: 3,
    FIND_SOURCES: 4,
    FIND_HOSTILE_CREEPS: 5,
    EVENT_HARVEST: 1,
    EVENT_BUILD: 2,
    EVENT_REPAIR: 3,
    EVENT_ATTACK: 4,
    EVENT_HEAL: 5,
    EVENT_UPGRADE_CONTROLLER: 6,
    EVENT_TRANSFER: 7,
    BODYPART_COST: {work: 100, carry: 50, move: 50},
    CLAIM: 'claim',
    TOWER_ENERGY_COST: 10,
    LINK_LOSS_RATIO: 0.03,
});

let gameTime = 6;
let creepReads = 0;
const creeps = {};
global.Game = {
    get time() { return gameTime; },
    get creeps() {
        creepReads++;
        return creeps;
    },
    rooms: {},
    cpu: {bucket: 10000, getUsed() { return 0; }},
};

function makeRoom(name, energy) {
    return {
        name,
        storage: {id: name + '-storage', my: true, store: {energy}},
        find() { return []; },
        getEventLog() { return []; },
    };
}

const room = makeRoom('W1N1', 1000);
Game.rooms = {W1N1: room};
global.MY_ROOMS = ['W1N1'];

const ledger = require(LEDGER_PATH);
ledger.reset();

// Snapshot tick (phase 6).
gameTime = 6;
creepReads = 0;
assert.strictEqual(ledger.run(), true, 'snapshot tick should sample');
assert.strictEqual(creepReads, 1, 'snapshot must read Game.creeps once');

// Close tick (phase 7): storage grew by 200 with no logged flow, so the
// change stays in the residual.
gameTime = 7;
room.storage.store.energy = 1200;
creepReads = 0;
assert.strictEqual(ledger.run(), true, 'close tick should sample');
assert.strictEqual(creepReads, 1, 'close must read Game.creeps once');

const s = ledger.summary();
assert.ok(s, 'summary present after one closed pair');
assert.strictEqual(s.n, 1);
assert.strictEqual(s.res, 200, 'unexplained stock change stays in the residual');

console.log('energy ledger creep index regression: ok');
