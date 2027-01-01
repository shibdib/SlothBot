/*
 * Defender body cap: heal + combat + MOVE must fit in 50 parts.
 * No Screeps VM. Run: node -r ./test/screeps-globals.js test/defender-body-cap-harness.js
 */

'use strict';

try { require('./screeps-globals'); } catch (e) { /* runner already preloaded */ }

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'pathRoute') return {findRoute: function () { return null; }};
    if (id === 'remoteMining') return {getMiningRouteRooms: function () { return []; }};
    if (id === 'bodyHelpers') {
        return origRequire.call(this, path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'));
    }
    if (id === 'siegeSquad' || id === 'bodySiegeBoosts') return {};
    return path.isAbsolute(id) || id.startsWith('.') ? origRequire.apply(this, arguments) : {};
};

global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.TOUGH = 'tough';
global.CLAIM = 'claim';
global.MOVE = 'move';
global.WORK = 'work';
global.CARRY = 'carry';
global.BODYPART_COST = {
    move: 50, work: 100, carry: 50, attack: 80, ranged_attack: 150, heal: 250, tough: 10, claim: 600,
};
global.SPAWN_ENERGY_CAPACITY = 300;
global.CARRY_CAPACITY = 50;
global.RESOURCE_ENERGY = 'energy';
global.TERMINAL_ENERGY_BUFFER = 15000;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.Game = {time: 1};
global.Memory = {};
global._ = {some: function (list, fn) {
    if (!list) return false;
    for (let i = 0; i < list.length; i++) if (fn(list[i])) return true;
    return false;
}};

const {builders} = require(path.join(ROOT, 'default/modules/bodies/bodyMilitary.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Case 1: melee defender at RCL8 (halfMove).
const meleeGen = {
    energyAmount: 12900,
    room: {level: 8, myCreeps: [], hostileCreeps: []},
    creepInfo: {},
};
const melee = builders.defender(meleeGen);
assert(melee && melee.heal >= 1, 'melee defender keeps at least one HEAL');
assert(melee && melee.attack >= 1, 'melee defender has at least one ATTACK');
assert(melee && (melee.heal + melee.attack) <= 33,
    'melee heal + attack fits the 33 non-MOVE budget');
if (melee) {
    const size = melee.heal + melee.attack + Math.ceil((melee.heal + melee.attack) / 2);
    assert(size <= 50, 'melee full body fits 50 parts, got ' + size);
}

// Case 2: ranged defender at RCL8 (halfMove).
const rangedGen = {
    energyAmount: 12900,
    room: {
        level: 8,
        myCreeps: [{memory: {role: 'defender'}, hasActiveBodyparts: () => true}],
        hostileCreeps: [],
    },
    creepInfo: {},
};
const ranged = builders.defender(rangedGen);
assert(ranged && ranged.heal >= 1, 'ranged defender keeps at least one HEAL');
assert(ranged && ranged.rangedAttack >= 1, 'ranged defender has at least one RANGED_ATTACK');
assert(ranged && (ranged.heal + ranged.rangedAttack) <= 33,
    'ranged heal + rangedAttack fits the 33 non-MOVE budget');

// Case 3: explicit stance from the spawn queue.
const namedMelee = builders.defender({
    energyAmount: 12900,
    room: {level: 8, myCreeps: [], hostileCreeps: [{owner: 'Bob'}]},
    creepInfo: {misc: {melee: true}},
});
assert(namedMelee && namedMelee.attack >= 1, 'misc.melee keeps ATTACK even when no meleeMan exists');
assert(!namedMelee.rangedAttack, 'misc.melee does not emit RANGED_ATTACK');

const namedRanged = builders.defender({
    energyAmount: 12900,
    room: {level: 8, myCreeps: [], hostileCreeps: []},
    creepInfo: {misc: {ranged: true}},
});
assert(namedRanged && namedRanged.rangedAttack >= 1, 'misc.ranged emits RANGED_ATTACK on the first body');
assert(!namedRanged.attack, 'misc.ranged does not emit ATTACK');

// Case 4: RCL2 (no halfMove), 550 energy.
const lowGen = {
    energyAmount: 550,
    room: {level: 2, myCreeps: [], hostileCreeps: []},
    creepInfo: {},
};
const low = builders.defender(lowGen);
assert(low && ((low.heal || 0) + (low.attack || 0)) <= 25,
    'no-halfMove defender fits the 25 non-MOVE budget');

if (failed) {
    console.error(failed + ' failed');
    console.error('defender-body-cap-harness: FAIL');
    process.exit(1);
}
console.log('defender-body-cap-harness: PASS');
process.exit(0);
