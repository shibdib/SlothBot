'use strict';
/*
 * Regression test: towers engage a hostile inside the base.
 *
 * A WORK hostile dismantling an extension inside the base, out-healed by
 * its own HEAL parts and with no friendly in cover range, was ignored:
 * isInContact only checked anchors/barriers (extensions are neither) and
 * shotMode ignored structureThreat. Towers must engage it in defend mode.
 * A border hostile far from any owned structure with the same net damage
 * must still be ignored (drain avoidance), and a blacklisted hostile not
 * in contact must still be ignored.
 *
 * Run with: node test/tower-inside-base.regression.js
 */
const assert = require('assert');

global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_EXTENSION = 'extension';
global.RESOURCE_ENERGY = 'energy';
global.TOWER_ENERGY_COST = 10;
global.TOWER_POWER_ATTACK = 600;
global.TOWER_POWER_HEAL = 400;
global.TOWER_POWER_FROM_RANGE = function (range, power) {
    if (range <= 5) return power;
    if (range >= 20) return Math.floor(power * 0.25);
    return Math.floor(power - power * 0.75 * (range - 5) / 15);
};
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.CLAIM = 'claim';
global.HEAL = 'heal';
global.MOVE = 'move';
global.ATTACK_POWER = 30;
global.RANGED_ATTACK_POWER = 10;
global.HEAL_POWER = 12;
global.RANGED_HEAL_POWER = 4;
global.BOOSTS = {};
global.PWR_OPERATE_TOWER = 'operateTower';
global.POWER_INFO = {operateTower: {effect: [0]}};
global.CREEP_LIFE_TIME = 1500;
global.EVENT_HEAL = 6;
global.EVENT_HEAL_TYPE_MELEE = 1;
global.Game = {time: 1000, getObjectById: function () { return null; }};
global.Memory = {};
global.INTEL = {};

const Module = require('module');
const originalLoad = Module._load;
Module._load = function (request) {
    if (request === 'spawnFlow') {
        return {ENERGY_ACCRUAL_FLOOR: 0, markTowersEngaged: function () {}};
    }
    if (request === 'module.threatDecay') {
        return {readThreat: function () { return 0; }};
    }
    return originalLoad.apply(this, arguments);
};

const towers = require('../default/modules/module.towerController.js');

assert.strictEqual(
    towers.shotMode({kill: false, blacklisted: false, contact: false, structureThreat: true, cover: false, invader: false, net: -50}),
    'defend',
    'structure threat inside base must be engaged even when out-healed');
assert.strictEqual(
    towers.shotMode({kill: false, blacklisted: false, contact: false, structureThreat: false, cover: false, invader: false, net: -50}),
    null,
    'out-healed border hostile with no cover must still be ignored');
assert.strictEqual(
    towers.shotMode({kill: false, blacklisted: true, contact: false, structureThreat: true, cover: false, invader: false, net: -50}),
    null,
    'blacklisted hostile not in contact must still be ignored');

function pos(x, y) {
    return {
        x: x,
        y: y,
        roomName: 'W1N1',
        getRangeTo: function (other) {
            const target = other.pos || other;
            return Math.max(Math.abs(this.x - target.x), Math.abs(this.y - target.y));
        }
    };
}

function makeHostile() {
    const body = [{type: 'work', hits: 100}];
    for (let i = 0; i < 20; i++) body.push({type: 'heal', hits: 100});
    body.push({type: 'move', hits: 100});
    return {
        id: 'hostile1',
        hits: 500,
        hitsMax: 1000,
        pos: pos(10, 10),
        owner: {username: 'Enemy'},
        body: body,
        store: {energy: 0}
    };
}

function makeRoom(extensionPos) {
    const tower = {
        id: 'tower1',
        pos: pos(10, 30),
        store: {energy: 1000},
        effects: [],
        isActive: function () { return true; }
    };
    const extension = {
        structureType: 'extension',
        my: true,
        pos: extensionPos,
        hits: 1000,
        hitsMax: 1000
    };
    const room = {
        name: 'W1N1',
        storage: null,
        terminal: null,
        factory: null,
        nuker: null,
        powerSpawn: null,
        controller: {pos: pos(40, 40), my: true},
        spawns: [],
        towers: [tower],
        labs: [],
        extensions: [extension],
        structures: [extension],
        barriers: [],
        energyState: 3
    };
    return {room: room, tower: tower};
}

const inside = makeRoom(pos(11, 10));
const insideHostile = makeHostile();
const insidePick = towers.findBestTarget(inside.room, [inside.tower], [insideHostile], {}, []);
assert.ok(insidePick, 'hostile dismantling an extension inside the base must be targeted');
assert.strictEqual(insidePick.target, insideHostile);
assert.strictEqual(insidePick.mode, 'defend');

const border = makeRoom(pos(40, 40));
const borderHostile = makeHostile();
const borderPick = towers.findBestTarget(border.room, [border.tower], [borderHostile], {}, []);
assert.strictEqual(borderPick, null, 'out-healed hostile far from owned structures must be ignored');

console.log('tower-inside-base regression: ok');
