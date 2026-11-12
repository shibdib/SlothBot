/*
 * Local checks for tower target math. Does not need the Screeps VM.
 * Run: node test/defense-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const FILE = path.join(ROOT, 'default/modules/module.towerController.js');

global.Game = {time: 1000, getObjectById() { return null; }};
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.HEAL = 'heal';
global.CLAIM = 'claim';
global.TOUGH = 'tough';
global.MOVE = 'move';
global.HEAL_POWER = 12;
global.RANGED_HEAL_POWER = 4;
global.TOWER_ENERGY_COST = 10;
global.RESOURCE_ENERGY = 'energy';
global.TOWER_POWER_ATTACK = 600;
global.TOWER_POWER_HEAL = 100;
global.TOWER_TEST_POWER = 100;
global.TOWER_POWER_FROM_RANGE = function () {
    return global.TOWER_TEST_POWER;
};
global.CREEP_LIFE_TIME = 1500;
global.RAMPART_TOWER_SAVE_HITS = 1000;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.BOOSTS = {
    tough: {XGHO2: {damage: 0.3}},
    heal: {XLHO2: {heal: 4}}
};

function localRequire(name) {
    if (name === 'spawnFlow') {
        return {ENERGY_ACCRUAL_FLOOR: 1, markTowersEngaged() {}};
    }
    throw new Error('unexpected require ' + name);
}

const loaded = {exports: {}};
const src = fs.readFileSync(FILE, 'utf8');
vm.runInThisContext(
    '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
    {filename: FILE}
)(loaded.exports, localRequire, loaded, FILE, path.dirname(FILE));

const tower = loaded.exports;
let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const toughBody = [
    {type: 'tough', hits: 100, boost: 'XGHO2'},
    {type: 'move', hits: 100}
];
assert(tower.damageAfterArmor(toughBody, 600) === 367, 'one XGHO2 tough soaks only its own hits');
assert(tower.damageAfterArmor(toughBody, 2000) === 1767, 'armor does not scale the whole hit by 0.3');
assert(tower.damageAfterArmor([{type: 'move', hits: 100}], 600) === 600, 'unboosted body takes full damage');

assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: true, net: -400
}) === null, 'out-healed invader off the seal is not shot');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: true, structureThreat: true,
    cover: false, invader: true, net: -400
}) === 'defend', 'contact still draws fire when out-healed');
assert(tower.shotMode({
    kill: true, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: false, net: 50
}) === 'kill', 'lethal volley is a kill');
assert(tower.shotMode({
    kill: false, blacklisted: true, contact: false, structureThreat: true,
    cover: true, invader: true, net: 10
}) === null, 'blacklist stops a non-contact shot');
assert(tower.shotMode({
    kill: false, blacklisted: true, contact: true, structureThreat: true,
    cover: false, invader: false, net: -10
}) === 'defend', 'blacklist does not ignore a creep on the rampart');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: true, invader: false, net: -10
}) === 'defend', 'a friendly already in the fight still gets tower support');
assert(tower.shotMode({
    kill: false, blacklisted: false, contact: false, structureThreat: false,
    cover: false, invader: false, net: 500
}) === null, 'a border kite is not shot just because net damage is positive');

const profileCreep = {
    body: [
        {type: 'heal', hits: 100, boost: 'XLHO2'},
        {type: 'heal', hits: 0, boost: 'XLHO2'},
        {type: 'attack', hits: 100}
    ]
};
const profile = tower.combatProfile(profileCreep);
assert(profile.heal === 1 && profile.attack === 1 && profile.healMelee === 48, 'profile counts living parts once');
assert(tower.combatProfile(profileCreep) === profile, 'profile is cached on the creep for the tick');

function makeTower() {
    return {
        isActive() { return true; },
        store: {energy: 800},
        effects: null,
        attacks: 0,
        heals: 0,
        pos: {getRangeTo() { return 10; }},
        attack() { this.attacks++; },
        heal() { this.heals++; },
        repair() {}
    };
}

function makeRoom(name, extra) {
    return Object.assign({
        name,
        towers: [],
        hostileCreeps: [],
        friendlyCreeps: [],
        myCreeps: [],
        ramparts: [],
        spawns: [],
        labs: [],
        containers: [],
        roads: [],
        energyInfo: {trend: 0, spareIncome: 0},
        energyState: 0,
        controller: {my: true, safeMode: 0}
    }, extra);
}

global.Game.time = 2000;
global.TOWER_TEST_POWER = 50;
const idleTower = makeTower();
let rampartReads = 0;
const idleRoom = makeRoom('E1N1', {
    towers: [idleTower],
    get ramparts() {
        rampartReads++;
        return [];
    }
});
tower.towerController(idleRoom);
assert(rampartReads === 1, 'first peace tick scans ramparts');
global.Game.time = 2005;
tower.towerController(idleRoom);
assert(rampartReads === 1, 'idle peace tick does not scan ramparts');

global.Game.time = 3000;
global.TOWER_TEST_POWER = 50;
const drainTower = makeTower();
const drainer = {
    id: 'drain',
    hits: 4000,
    hitsMax: 4000,
    owner: {username: 'Invader'},
    pos: {x: 2, y: 2, getRangeTo() { return 20; }},
    body: [
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100},
        {type: 'heal', hits: 100}
    ]
};
tower.towerController(makeRoom('E2N2', {towers: [drainTower], hostileCreeps: [drainer]}));
assert(drainTower.attacks === 0, 'ten unboosted heals out-heal a 50-damage tower');

global.Game.time = 4000;
global.TOWER_TEST_POWER = 600;
const killTower = makeTower();
const healParts = [];
for (let i = 0; i < 21; i++) healParts.push({type: 'heal', hits: 100});
const armored = {
    id: 'armored',
    hits: 200,
    hitsMax: 200,
    owner: {username: 'Invader'},
    pos: {x: 2, y: 2, getRangeTo() { return 20; }},
    body: toughBody.map((part) => Object.assign({}, part)).concat(healParts)
};
const applied = tower.damageAfterArmor(armored.body, 600);
const flat = Math.round(600 * 0.3);
const incomingHeal = 21 * 12;
assert(applied > incomingHeal && applied < armored.hits + incomingHeal, 'waterfall beats the heal but does not quite finish');
assert(flat < incomingHeal, 'a flat 0.3 multiplier still loses to the heal');
tower.towerController(makeRoom('E3N3', {
    towers: [killTower],
    hostileCreeps: [armored],
    energyState: 2
}));
assert(killTower.attacks === 1, 'tower fires when real armor still loses hit points');

global.Game.time = 5000;
global.TOWER_TEST_POWER = 100;
const healA = makeTower();
const healB = makeTower();
const hurt = {
    id: 'hurt',
    hits: 50,
    hitsMax: 100,
    pos: {getRangeTo() { return 2; }}
};
tower.towerController(makeRoom('E4N4', {
    towers: [healA, healB],
    friendlyCreeps: [hurt]
}));
assert(healA.heals + healB.heals === 1, 'one tower covers a 50 hit deficit');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('defense harness ok');
