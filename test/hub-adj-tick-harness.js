/*
 * Hub adjacent structures resolve once per creep per tick.
 * Run: node test/hub-adj-tick-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const stubs = {
    'tools.profiler': {registerClass: function () {}},
    spawnFlow: {
        roomCanFillNuker: function () { return false; },
        roomCanAffordNukerEnergy: function () { return false; },
        roomCanProcessPower: function () { return false; },
        noteNukerEnergyDeposit: function () {},
        towerFillFloor: function () { return 400; },
        rcl8HubShouldStage: function () { return false; },
    },
    'role.labTech': {
        planTerminalEnergyDrain: function () { return null; },
        planAllyExportTask: function () { return null; },
        planWarehouseTask: function () { return null; },
    },
    bodyEconomic: {hubManagerNeedsBiggerBody: function () { return false; }},
    bodyHelpers: {terminalEnergyFloor: function () { return 15000; }},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_NUKER = 'nuker';
global.CREEP_LIFE_TIME = 1500;
global.ICONS = {haul: 'H'};
global.TERMINAL_ENERGY_BUFFER = 15000;

let lookups = 0;
const objects = {
    s1: {id: 's1', structureType: 'spawn', store: {getFreeCapacity: function () { return 0; }}, spawning: null, my: true},
    e1: {id: 'e1', structureType: 'extension', store: {getFreeCapacity: function () { return 0; }}},
    t1: {id: 't1', structureType: 'tower', store: {getFreeCapacity: function () { return 0; }, energy: 1000}},
    hl: {id: 'hl', structureType: 'link', store: {getFreeCapacity: function () { return 0; }, energy: 0}},
    cl: {id: 'cl', structureType: 'link', store: {getFreeCapacity: function () { return 0; }, energy: 0}},
};
objects.t1.store[RESOURCE_ENERGY] = 1000;
objects.hl.store[RESOURCE_ENERGY] = 0;
objects.cl.store[RESOURCE_ENERGY] = 0;

global.Game = {
    time: 50,
    getObjectById: function (id) {
        lookups++;
        return objects[id] || null;
    },
};

const RoleHubManager = require(path.join(ROOT, 'default/roles/role.hubManager.js'));
const hubLive = RoleHubManager.hubLive;

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const creep = {
    memory: {
        other: {
            hubAdj: 1,
            hubX: 25,
            hubY: 25,
            hubSpawns: ['s1'],
            hubExts: ['e1'],
            hubTowers: ['t1'],
            hubPower: undefined,
            hubNuker: undefined,
        },
    },
    pos: {x: 25, y: 25},
    room: {memory: {hubLink: 'hl', controllerLink: 'cl'}},
};

lookups = 0;
const a = hubLive(creep);
const b = hubLive(creep);
assert(a === b, 'same-tick hubLive returns the same object');
assert(a.spawns[0] === objects.s1, 'spawn id resolves');
assert(a.exts[0] === objects.e1, 'extension id resolves');
assert(a.towers[0] === objects.t1, 'tower id resolves');
assert(a.hubLink === objects.hl && a.controllerLink === objects.cl, 'links resolve');
assert(lookups === 5, 'ids resolve once per tick (got ' + lookups + ')');

Game.time = 51;
lookups = 0;
const c = hubLive(creep);
assert(c !== a, 'next tick builds a new live set');
assert(lookups === 5, 'next tick resolves ids again (got ' + lookups + ')');

if (failed) {
    process.exit(1);
}
console.log('hub-adj-tick-harness: PASS');
process.exit(0);
