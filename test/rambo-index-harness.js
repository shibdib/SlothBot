/*
 * ramboAlreadySent indexes Game.creeps once per tick. Same destinations as a
 * full scan, including a second room later in the same tick.
 * Run: node test/rambo-index-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const assert = require('assert');

const ROOT = path.resolve(__dirname, '..');

global.CREEP_LIFE_TIME = 1500;
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.WORK = 'work';
global.CLAIM = 'claim';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_TOWER = 'tower';
global.Game = {time: 100, cpu: {getUsed: () => 0}, creeps: {}};
global.INTEL = {};
global.FRIENDLIES = [];
global.MY_USERNAME = 'me';
global.MY_ROOMS = ['W1', 'W2'];
global.Memory = {};
global.log = {a() {}, e() {}, i() {}, w() {}, d() {}};
global.roomLink = (n) => n;

const stubs = {
    'tools.profiler': {registerClass() {}},
    'module.colonyProfile': {getColonyRole: () => 'core'},
    'module.towerController': {
        combatProfile: () => ({attack: 0, ranged: 0, work: 0}),
        noteIncomingDamage() {},
        towerVolleyPower: () => 0,
    },
    hcNukes: {addToMad() {}},
    spawnFlow: {getFlowContext: () => ({})},
    'module.notifications': {notify() {}, formatElapsed() { return ''; }, compactNumber() { return ''; }},
    'module.threatDecay': {readThreat: () => 0, threatHolds: () => false},
    'module.homeDefense': {NEIGHBOR_RAMBO_RANGE: 5, neighborRamboPlan: () => ({dispatch: false})},
};

function stubRequire(name) {
    if (Object.prototype.hasOwnProperty.call(stubs, name)) return stubs[name];
    throw new Error('unstubbed require: ' + name);
}

const src = fs.readFileSync(path.join(ROOT, 'default/modules/module.defense.js'), 'utf8');
const moduleObj = {exports: {}};
new Function('require', 'module', 'exports', src)(stubRequire, moduleObj, moduleObj.exports);
const ramboAlreadySent = moduleObj.exports.ramboAlreadySent;

function naive(creeps, room) {
    if (!creeps) return false;
    for (const name in creeps) {
        const creep = creeps[name];
        if (!creep || !creep.memory || creep.memory.operation !== 'rambo') continue;
        if (creep.memory.destination === room.name) return true;
    }
    return false;
}

let scans = 0;
const backing = {
    r1: {memory: {operation: 'rambo', destination: 'W1'}},
    r2: {memory: {operation: 'rambo', destination: 'W2'}},
    hauler: {memory: {role: 'hauler', destination: 'W1'}},
    none: {memory: {operation: 'rambo'}},
};
Game.creeps = new Proxy(backing, {
    ownKeys() {
        scans++;
        return Object.keys(backing);
    },
    getOwnPropertyDescriptor(target, prop) {
        return Object.getOwnPropertyDescriptor(target, prop);
    },
});

Game.time = 200;
assert.strictEqual(ramboAlreadySent({name: 'W1'}), true, 'W1 has a rambo');
assert.strictEqual(ramboAlreadySent({name: 'W2'}), true, 'W2 has a rambo');
assert.strictEqual(ramboAlreadySent({name: 'W3'}), false, 'W3 has no rambo');
assert.strictEqual(naive(backing, {name: 'W1'}), ramboAlreadySent({name: 'W1'}));
assert.strictEqual(naive(backing, {name: 'W3'}), ramboAlreadySent({name: 'W3'}));
assert.strictEqual(naive(backing, {name: 'W2'}), true, 'the W2 rambo is indexed');
assert.strictEqual(naive(backing, {name: 'W1'}), true, 'a hauler destination is not a rambo');
assert.strictEqual(scans, 1, 'Game.creeps is walked once per tick');

Game.time = 201;
assert.strictEqual(ramboAlreadySent({name: 'W1'}), naive(backing, {name: 'W1'}), 'next tick still matches a scan');
assert.ok(scans >= 2, 'the next tick walks Game.creeps again');

console.log('rambo-index-harness: ok');
