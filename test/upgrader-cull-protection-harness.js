'use strict';
// Regression: a parked 0-MOVE upgrader over the plan count with TTL > 500 and
// WORK > CULL_TINY_WORK must be retired once the surplus grace has passed.
// Before the fix, protectedFromCull() blocked shouldRetire() for it.

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');

const ROLE = path.join(__dirname, '..', 'default', 'roles', 'role.upgrader.js');
const src = fs.readFileSync(ROLE, 'utf8');

const stubs = {
    'tools.profiler': {registerClass() {}},
    // Real temple policy module: it is pure, so the stub stays honest. role.upgrader.js requires it by the bare id 'temple'.
    temple: require('../default/modules/temple.js'),
    bodyEconomic: {
        planUpgraderNeed: () => ({count: 1, maxWork: 12}),
        funnelSpendHeld: () => false,
        bootstrapEconomy: () => false,
        bootstrapExtensionSitesQueued: () => false,
    },
    bodyHelpers: {liveControllerLink: () => null, roomExpectsUpgradePad: () => false},
    planUtils: {
        pickLinkUpgradeStand: () => null,
        pickContainerUpgradeStand: () => null,
        linkUpgradeStandPenalty: () => 0,
    },
    pathUtils: {clearTrailerTowState() {}},
};

const game = {time: 1000};
const sandbox = {
    module: {exports: {}},
    require(name) {
        if (!(name in stubs)) throw new Error('unexpected require: ' + name);
        return stubs[name];
    },
    console: {log() {}, error() {}},
    Game: game,
    MOVE: 'move',
    WORK: 'work',
    CARRY: 'carry',
    RESOURCE_ENERGY: 'energy',
    STRUCTURE_EXTENSION: 'extension',
};
vm.runInNewContext(src, sandbox, {filename: ROLE});
const RoleUpgrader = sandbox.module.exports;

function makeCreep(name, work, ttl) {
    const body = [];
    for (let i = 0; i < work; i++) body.push({type: 'work', hits: 100});
    return {
        id: name,
        name: name,
        ticksToLive: ttl,
        spawning: false,
        body: body,
        memory: {role: 'upgrader', other: {}},
        store: {getFreeCapacity: () => 0, getCapacity: () => 0, getUsedCapacity: () => 0},
        getActiveBodyparts(t) { return body.filter(p => p.type === t).length; },
        hasActiveBodyparts(t) { return body.some(p => p.type === t); },
    };
}

const big = makeCreep('upgBig', 10, 1000);
const parked = makeCreep('upgParked', 8, 1000);
const room = {
    name: 'W1N1',
    controller: {level: 7, my: true},
    myCreeps: [big, parked],
    energyAvailable: 0,
    energyCapacityAvailable: 0,
    rawEnergy: 0,
    memory: {},
};
big.room = room;
parked.room = room;

function retireCheck(creep) {
    const obj = Object.create(RoleUpgrader.prototype);
    obj.creep = creep;
    obj.room = room;
    return obj.shouldRetire();
}

// Within the surplus grace the parked body is kept.
for (let t = 1000; t < 1050; t += 10) {
    game.time = t;
    retireCheck(parked);
}
game.time = 1050;
assert.strictEqual(retireCheck(big), false, 'top WORK body is never culled');

// After the grace the parked 0-MOVE body over plan count is retired.
game.time = 1060;
assert.strictEqual(retireCheck(parked), true,
    'parked 0-MOVE surplus upgrader with TTL > 500 must be retired after the grace');

// The wired temple module is the real policy module, and this room is an ordinary colony.
assert.strictEqual(stubs.temple.isTempleRoom(room), false, 'harness room is not a temple');

// The same parked surplus body in a temple room is never retired, grace or not.
room.memory.temple = true;
game.time = 1200;
assert.strictEqual(retireCheck(parked), false,
    'temple upgrader is never surplus-culled after the grace');
room.memory.temple = undefined;
console.log('PASS upgrader-cull-protection-harness');
