'use strict';

/*
 * Early-game upgrader harness (RCL2, 1 drone, 1 spawn, 300 energy, no containers).
 *
 * Runs the upgrader lifecycle (role.upgrader) against mocked Game/room/creep
 * state and asserts that a freshly spawned upgrader is never recycled or
 * suicided within its first 50 ticks, while a genuinely obsolete upgrader
 * still retires. Exits non-zero on the first failed assertion.
 */

const assert = require('assert');
const path = require('path');
const Module = require('module');

const OK = 0;
const ERR_NOT_IN_RANGE = -9;
const ERR_NOT_ENOUGH_RESOURCES = -6;
const WORK = 'work';
const CARRY = 'carry';
const MOVE = 'move';
const RESOURCE_ENERGY = 'energy';

Object.assign(global, {OK, ERR_NOT_IN_RANGE, ERR_NOT_ENOUGH_RESOURCES, WORK, CARRY, MOVE, RESOURCE_ENERGY});
global.Game = {time: 1000};

// Dependencies of role.upgrader that are outside this harness.
const stubs = {
    'tools.profiler': {registerClass() {}},
    'bodyEconomic': {
        planUpgraderNeed: (room) => room.__plan || {count: 0, maxWork: 0},
        funnelSpendHeld: () => false,
        bootstrapEconomy: () => false,
        bootstrapExtensionSitesQueued: () => false,
    },
    'bodyHelpers': {
        liveControllerLink: () => null,
        roomExpectsUpgradePad: () => true,
    },
    'planUtils': {
        pickLinkUpgradeStand: () => undefined,
        pickContainerUpgradeStand: () => undefined,
        linkUpgradeStandPenalty: () => 0,
    },
    'pathUtils': {
        clearTrailerTowState() {},
    },
};

const originalLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

global.resolveControllerContainer = () => null;

const RoleUpgrader = require(path.join(__dirname, '..', 'default', 'roles', 'role.upgrader.js'));

function makeRoom(name, plan) {
    return {
        name,
        level: 2,
        energyAvailable: 300,
        energyCapacityAvailable: 300,
        rawEnergy: 0,
        memory: {},
        myCreeps: [],
        energyInfo: {spareIncome: 0, trend: 0},
        controller: {level: 2, my: true},
        __plan: plan,
    };
}

function makeCreep(id, room, ttl, energy) {
    const calls = {recycle: 0, suicide: 0, upgrade: 0, withdraw: 0, shibMove: 0};
    const creep = {
        id,
        name: id,
        room,
        spawning: false,
        ticksToLive: ttl,
        body: [WORK, CARRY, MOVE].map((type) => ({type, hits: 100})),
        memory: {role: 'upgrader', other: {}},
        store: {energy},
        pos: {x: 25, y: 25, roomName: room.name, getRangeTo: () => 2, isNearTo: () => false, isEqualTo: () => false},
        calls,
        getActiveBodyparts: (type) => creep.body.filter((p) => p.type === type).length,
        hasActiveBodyparts: (type) => creep.getActiveBodyparts(type) > 0,
        tryToBoost: () => false,
        recycleCreep: () => { calls.recycle++; },
        suicide: () => { calls.suicide++; },
        upgradeController: () => { calls.upgrade++; return OK; },
        withdraw: () => { calls.withdraw++; return OK; },
        shibMove: () => { calls.shibMove++; },
        idleFor: () => {},
        locateEnergy: () => false,
        withdrawResource: () => {},
        transfer: () => OK,
    };
    room.myCreeps.push(creep);
    return creep;
}

// One upgrader tick: the role runs in its constructor, then the creep ages.
function runTicks(creep, ticks) {
    for (let i = 0; i < ticks; i++) {
        Game.time++;
        new RoleUpgrader(creep);
        creep.ticksToLive--;
    }
}

const failures = [];

function check(label, fn) {
    try {
        fn();
        console.log('ok   - ' + label);
    } catch (e) {
        failures.push(label + ': ' + e.message);
        console.log('FAIL - ' + label + ' :: ' + e.message);
    }
}

// Scenario 1: fresh upgrader (age ~0), no pad, plan wants none. Must not die.
check('fresh upgrader with no pad is not recycled or suicided in its first ticks', () => {
    const room = makeRoom('E14N28', {count: 0, maxWork: 0});
    const creep = makeCreep('young', room, 1499, 50);
    runTicks(creep, 5);
    assert.strictEqual(creep.calls.recycle, 0, 'young upgrader was recycled (spawn/recycle loop)');
    assert.strictEqual(creep.calls.suicide, 0, 'young upgrader was suicided');
    assert.ok(creep.calls.upgrade > 0, 'young upgrader did not upgrade the controller itself');
});

// Scenario 2: same room state, but the upgrader is old and surplus. Must retire.
check('obsolete surplus upgrader (age 500) still retires', () => {
    const room = makeRoom('E14N29', {count: 0, maxWork: 0});
    const creep = makeCreep('old', room, 1000, 0);
    runTicks(creep, 1);
    assert.strictEqual(creep.calls.recycle, 1, 'obsolete upgrader was not retired');
    assert.strictEqual(creep.calls.upgrade, 0, 'retiring upgrader should not upgrade');
});

// Scenario 3: fresh upgrader is spawned, then the room gets its pad. It keeps working.
check('fresh upgrader keeps working across ticks without recycle', () => {
    const room = makeRoom('E14N30', {count: 1, maxWork: 1});
    const creep = makeCreep('steady', room, 1499, 50);
    runTicks(creep, 10);
    assert.strictEqual(creep.calls.recycle, 0, 'steady upgrader was recycled');
    assert.strictEqual(creep.calls.upgrade, 10, 'steady upgrader did not upgrade every tick');
});

if (failures.length) {
    console.log(failures.length + ' early-game upgrader check(s) failed');
    process.exit(1);
}
console.log('early-game-upgrader-harness: ok');
