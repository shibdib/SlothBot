/*
 * Hungry RCL8 waller helpers. No Screeps VM. Run: node test/waller-hungry-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
const SPAWN_FLOW = path.join(ROOT, 'default/modules/spawning/spawnFlow.js');
const HARVEST_CPU = path.join(ROOT, 'default/modules/harvestCpu.js');

Module.prototype.require = function (id) {
    if (id === 'spawnFlow') return origRequire.call(this, SPAWN_FLOW);
    if (id === 'harvestCpu') return origRequire.call(this, HARVEST_CPU);
    if (id === 'bodyHelpers') return {};
    if (id === 'powerSpec') return {getRegenSourceOperatorForRoom: function () { return null; }};
    if (id === 'termKeep') return {warehouseAmount: function () { return 0; }};
    if (id === 'module.energyGovernor') {
        return {
            batteryUnpackYield: function () { return 10; },
            roomInEnergyRecovery: function () { return false; },
            discretionarySpendAllowed: function () { return false; },
            stepSpendGrade: function (prev, raw, target) { return 0; },
        };
    }
    if (id === 'module.colonyProfile') {
        return {
            rawEnergyTarget: function () { return 0; },
            isFunnelRoom: function () { return false; },
        };
    }
    if (id === 'tools.profiler') return {registerClass: function () {}};
    if (id === 'module.threatDecay') return {readThreat: function () { return 0; }};
    return origRequire.apply(this, arguments);
};

global.WORK = 'work';
global.CARRY = 'carry';
global.MOVE = 'move';
global.BODYPART_COST = {work: 100, carry: 50, move: 50};
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.Game = {time: 1};
global.Memory = {};
global.PRIORITIES = {drone: 3, remoteBuilder: 7, upgrader: 6, hauler: 2, defender: 3};
global.STRUCTURE_RAMPART = 'rampart';
global.STRUCTURE_WALL = 'constructedWall';
global.OK = 0;
global.ICONS = {castle: 'castle'};
global.SAFE_RAMPART_HITS = 100000;
global.RAMPART_HITS_MAX = {8: 300000000};

const flow = require(SPAWN_FLOW);

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(flow.hungryWallerPriority(7, true, 0) === 4,
    'hungry with no live waller bumps to drone+1');
assert(flow.hungryWallerPriority(7, true, 1) === 7,
    'hungry with a live waller keeps the base priority');
assert(flow.hungryWallerPriority(7, false, 0) === 7,
    'not hungry keeps the base priority');
assert(flow.hungryWallerPriority(2, true, 0) === 2,
    'a better base priority is never lowered');

const ramparts = [
    {id: 'a', structureType: 'rampart', hits: 300000},
    {id: 'b', structureType: 'rampart', hits: 145772},
    {id: 'w', structureType: 'constructedWall', hits: 1000},
    {id: 'c', structureType: 'rampart', hits: 160000},
];

const pickNone = flow.pickLowestRampart(ramparts, null, undefined);
assert(pickNone && pickNone.id === 'b', 'lowest rampart is picked and walls are ignored');

const claimedB = new Set(['b']);
const pickUnclaimed = flow.pickLowestRampart(ramparts, claimedB, undefined);
assert(pickUnclaimed && pickUnclaimed.id === 'c', 'a claimed rampart is skipped for the next lowest');

const pickMine = flow.pickLowestRampart(ramparts, claimedB, 'b');
assert(pickMine && pickMine.id === 'b', 'a rampart claimed by this creep stays eligible');

const allClaimed = new Set(['a', 'b', 'c']);
const pickAllClaimed = flow.pickLowestRampart(ramparts, allClaimed, undefined);
assert(pickAllClaimed && pickAllClaimed.id === 'b', 'when all are claimed the lowest is used');

assert(flow.pickLowestRampart([], null, undefined) === null, 'empty list returns null');
assert(flow.pickLowestRampart([{id: 'w', structureType: 'constructedWall', hits: 1}], null, undefined) === null,
    'walls-only list returns null');

assert(flow.HUNGRY_POOR_WALL_CHUNK === 50000, 'the hungry poor chunk is 50k');

const RoleWaller = require(path.join(ROOT, 'default/roles/role.waller.js'));

assert(RoleWaller.shouldDropHungryTarget(1600000, 116000) === true,
    'a 1.6M target is dropped when the lowest rampart is 116k');
assert(RoleWaller.shouldDropHungryTarget(141000, 116000) === false,
    'a 141k target is kept when the lowest rampart is 116k');

const byId = {};
Game.creeps = {};
Game.getObjectById = function (id) { return byId[id] || null; };

function hungryRoom(name, list) {
    const ramparts = list.map((r, i) => ({id: r.id, structureType: STRUCTURE_RAMPART, hits: r.hits, pos: {x: i, y: 0}}));
    ramparts.forEach((s) => { byId[s.id] = s; });
    return {name, controller: {my: true, level: 8}, ramparts, barriers: ramparts, constructionSites: [], memory: {}, myCreeps: []};
}

function makeWaller(room, memory) {
    const w = Object.create(RoleWaller.prototype);
    w.room = room;
    w.creep = {
        memory, room, pos: {
            x: 0, y: 0,
            getRangeTo() { return 0; },
            isEqualTo() { return true; },
        },
        say() {}, repair() { return OK; }, holdRangedWork() {}, clearShibMove() {}, shibMove() {},
    };
    w.barriersNeedingRepair = () => room.ramparts;
    w.barrierRepairCap = () => 300000000;
    return w;
}

Game.time = 10;
const roomA = hungryRoom('E37S16', [{id: 'big', hits: 1633891}, {id: 'mid', hits: 141000}, {id: 'low', hits: 116801}]);
const wallerA = makeWaller(roomA, {currentTarget: 'big', targetWallHits: 1700000, task: 'waller'});
wallerA.walling();
assert(wallerA.creep.memory.currentTarget === 'low',
    'hungry room drops the 1.6M target and repairs the lowest rampart');

Game.time = 11;
const roomB = hungryRoom('E38S16', [{id: 'mid2', hits: 141000}, {id: 'low2', hits: 116000}]);
const wallerB = makeWaller(roomB, {currentTarget: 'mid2', targetWallHits: 150000, task: 'waller'});
wallerB.walling();
assert(wallerB.creep.memory.currentTarget === 'mid2',
    'a 141k target is kept when the lowest rampart is 116k');

Game.time = 12;
const roomC = hungryRoom('E39S16', [{id: 'a3', hits: 300000}, {id: 'b3', hits: 145772}, {id: 'c3', hits: 116000}]);
const wallerC = makeWaller(roomC, {});
wallerC.walling();
assert(wallerC.creep.memory.currentTarget === 'c3',
    'hungry room with no target picks the lowest rampart');

if (failed) {
    console.error(failed + ' failed');
    console.error('waller-hungry-harness: FAIL');
    process.exit(1);
}
console.log('waller-hungry-harness: PASS');
process.exit(0);
