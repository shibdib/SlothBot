/*
 * Funnel clear and the free-liquid cap on funnel unpack / upgrade spend.
 * No Screeps VM. Run: node test/funnel-drain-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const gov = require(path.join(ROOT, 'default/modules/module.energyGovernor.js'));

const stubs = {
    'tools.profiler': {
        registerClass() {},
        registerObject() {},
        registerFN(fn) { return fn; },
        wrap(fn) { return fn(); },
    },
    'hcUtils': {
        roomNameToWorld() { return {x: 0, y: 0}; },
    },
    'pathRoute': {
        findRoute() { return []; },
    },
    'remoteMining': {
        getMiningRouteRooms() { return []; },
    },
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.call(this, request, parent, isMain);
};

global.CREEP_LIFE_TIME = 1500;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_EXTENSION = 'extension';
global.STRUCTURE_STORAGE = 'storage';
global.STRUCTURE_LINK = 'link';
global.STRUCTURE_TERMINAL = 'terminal';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_LAB = 'lab';
global.STRUCTURE_FACTORY = 'factory';
global.STRUCTURE_POWER_SPAWN = 'powerSpawn';
global.STRUCTURE_CONTAINER = 'container';
global.MY_USERNAME = 'me';
global.FRIENDLIES = ['me'];
global.MY_ROOMS = [];
global.log = {a() {}};
global.roomLink = (name) => name;
global.Memory = {};
global.Game = {
    time: 1000,
    cpu: {limit: 292, bucket: 10000, getUsed() { return 0; }},
    rooms: {},
    map: {getRoomLinearDistance() { return 2; }},
    _objects: {},
    getObjectById(id) { return this._objects[id] || null; },
};

const profile = require(path.join(ROOT, 'default/modules/module.colonyProfile.js'));
const bodyHelpers = require(path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(gov.BATTERY_RESERVE_FLOOR === 5000, 'battery reserve floor is 5000');
assert(gov.batteryReserveCount(165000, 10) === 16500, 'reserve energy converts at unpack yield, got ' + gov.batteryReserveCount(165000, 10));
assert(gov.batteryReserveCount(1000, 10) === 5000, 'a small energy reserve still keeps 5000 batteries');
assert(gov.batteryReserveCount(0, 10) === 5000, 'a missing reserve still keeps 5000 batteries');

assert(gov.funnelUpgradeAllowed(-50000) === false, 'negative free liquid stops funnel upgrade spend');
assert(gov.funnelUpgradeAllowed(-1) === false, 'one under the reserve stops funnel upgrade spend');
assert(gov.funnelUpgradeAllowed(0) === true, 'free liquid sitting on the reserve can still upgrade');
assert(gov.funnelSpendShouldHold(true, false, -50000) === true, 'the live sink holds spend while free liquid is negative');
assert(gov.funnelSpendShouldHold(false, true, -50000) === true, 'a finished sink holds spend while free liquid is negative');
assert(gov.funnelSpendShouldHold(false, false, -50000) === false, 'a room that is not the sink does not take the funnel hold');
assert(gov.funnelSpendShouldHold(true, false, 1000) === false, 'a positive pool lets the sink spend');

assert(gov.funnelUnpackAllowed(-50000, 165000, 5000, 50) === false, 'negative free liquid stops funnel battery unpack');
assert(gov.funnelUnpackAllowed(10000, 5000, 5000, 50) === false, 'unpack stops on the battery reserve');
assert(gov.funnelUnpackAllowed(10000, 5049, 5000, 50) === false, 'a short batch does not cross the battery reserve');
assert(gov.funnelUnpackAllowed(10000, 5050, 5000, 50) === true, 'a full batch above the reserve can unpack');
assert(gov.funnelUnpackAllowed(0, 20000, 5000, 50) === true, 'a pool of 0 with batteries above the reserve can unpack');

function rawLiveControllerLink(targetRoom) {
    const remembered = targetRoom.memory && global.Game.getObjectById(targetRoom.memory.controllerLink);
    if (remembered && remembered.structureType === STRUCTURE_LINK) return remembered;
    const ctrl = targetRoom.controller;
    const links = targetRoom.links;
    if (!ctrl || !links || !links.length) return null;
    let best = null;
    let bestRange = 4;
    for (let i = 0; i < links.length; i++) {
        const link = links[i];
        if (!link || link.structureType !== STRUCTURE_LINK) continue;
        if (link.isActive && !link.isActive()) continue;
        const range = link.pos.getRangeTo(ctrl);
        if (range <= 3 && range < bestRange) {
            bestRange = range;
            best = link;
        }
    }
    return best;
}

function padLink(id, x, y, active = true) {
    return {
        id,
        structureType: STRUCTURE_LINK,
        isActive() { return active; },
        pos: {
            getRangeTo(target) {
                return Math.max(Math.abs(x - target.x), Math.abs(y - target.y));
            },
        },
    };
}

const padController = {x: 25, y: 25, level: 7};
const rememberedPadLink = padLink('rememberedPadLink', 20, 20);
global.Game._objects.rememberedPadLink = rememberedPadLink;
const rememberedPadRoom = {
    name: 'E1N1',
    controller: padController,
    memory: {controllerLink: 'rememberedPadLink'},
    links: [padLink('closerPadLink', 25, 26)],
};
const rememberedPadExpected = rawLiveControllerLink(rememberedPadRoom);
assert(bodyHelpers.liveControllerLink(rememberedPadRoom) === rememberedPadExpected, 'liveControllerLink matches the raw walk with memory.controllerLink');
assert(bodyHelpers.liveControllerLink(rememberedPadRoom) === rememberedPadExpected, 'liveControllerLink is stable within a tick with memory.controllerLink');
assert(bodyHelpers.roomExpectsUpgradePad(rememberedPadRoom) === true, 'RCL2+ rooms expect an upgrade pad');
assert(bodyHelpers.roomExpectsUpgradePad(rememberedPadRoom) === true, 'roomExpectsUpgradePad is stable within a tick');

const walkedPadRoom = {
    name: 'E2N1',
    controller: padController,
    memory: {},
    links: [
        padLink('farPadLink', 20, 20),
        padLink('nearPadLink', 25, 26),
        padLink('inactivePadLink', 25, 25, false),
    ],
};
const walkedPadExpected = rawLiveControllerLink(walkedPadRoom);
assert(walkedPadExpected && walkedPadExpected.id === 'nearPadLink', 'raw walk picks the closest active controller link');
assert(bodyHelpers.liveControllerLink(walkedPadRoom) === walkedPadExpected, 'liveControllerLink matches the raw walk without memory.controllerLink');
assert(bodyHelpers.liveControllerLink(walkedPadRoom) === walkedPadExpected, 'liveControllerLink is stable within a tick without memory.controllerLink');

function room(name, controllerLevel, spawnLevel, energy) {
    return {
        name: name,
        level: spawnLevel,
        controller: {my: true, level: controllerLevel, progress: 0, progressTotal: 1000},
        storage: {store: {energy: energy == null ? 80000 : energy}},
        terminal: {store: {energy: 0}},
        memory: {},
        sources: [],
        myCreeps: [],
    };
}

function reset() {
    global.Game.time += 1;
    global.Memory = {};
    global.MY_ROOMS = [];
    global.Game.rooms = {};
}

reset();
const climbing = room('E44S23', 7, 7, 5000);
global.MY_ROOMS = ['E44S23'];
global.Game.rooms.E44S23 = climbing;
assert(profile.pickFunnelRoom() === 'E44S23', 'an RCL7 room with low stock is the sink');
assert(global.Memory._funnelRoom === 'E44S23', 'the sink is stored on Memory._funnelRoom');

global.Game.time += 1;
climbing.controller.level = 8;
climbing.level = 7;
assert(profile.pickFunnelRoom() === null, 'controller RCL8 clears the sink even when spawn energy is still RCL7');
assert(global.Memory._funnelRoom == null, 'Memory._funnelRoom is removed');
assert(climbing.memory._funnelUnpackOff === 1, 'the finished room is marked so funnel unpack does not continue');

reset();
const finished = room('E44S23', 8, 0, 33000);
finished.memory._funnelUnpackOff = 1;
const next = room('E45S23', 6, 6, 40000);
global.Memory._funnelRoom = 'E44S23';
global.MY_ROOMS = ['E44S23', 'E45S23'];
global.Game.rooms.E44S23 = finished;
global.Game.rooms.E45S23 = next;
assert(profile.pickFunnelRoom() === 'E45S23', 'a lower controller becomes the sink after RCL8');
assert(global.Memory._funnelRoom === 'E45S23', 'memory follows the new sink');
assert(finished.memory._funnelUnpackOff === 1, 'the graduated room keeps the unpack hold');

reset();
const attacked = room('E44S23', 7, 7, 10000);
attacked.memory.dangerousAttack = true;
global.Memory._funnelRoom = 'E44S23';
global.MY_ROOMS = ['E44S23'];
global.Game.rooms.E44S23 = attacked;
assert(profile.pickFunnelRoom() === null, 'an attacked room is not a sink');
assert(global.Memory._funnelRoom == null, 'an invalid target clears Memory._funnelRoom');
assert(attacked.memory._funnelUnpackOff == null, 'leaving the sink before RCL8 does not freeze normal unpack');

reset();
global.Memory._funnelRoom = 'E44S23';
global.MY_ROOMS = [];
assert(profile.pickFunnelRoom() === null, 'a missing room is not a sink');
assert(global.Memory._funnelRoom == null, 'a room that is gone clears Memory._funnelRoom');

reset();
const spawnAhead = room('E44S23', 7, 8, 5000);
global.MY_ROOMS = ['E44S23'];
global.Game.rooms.E44S23 = spawnAhead;
assert(profile.pickFunnelRoom() === 'E44S23', 'spawn energy at 8 does not end a controller that is still 7');

const factory = fs.readFileSync(path.join(ROOT, 'default/modules/module.factoryController.js'), 'utf8');
const bodies = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyEconomic.js'), 'utf8');
const bodyHelpersSource = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'), 'utf8');
const upgrader = fs.readFileSync(path.join(ROOT, 'default/roles/role.upgrader.js'), 'utf8');
assert(factory.includes('funnelBlocksUnpack'), 'the factory asks the funnel unpack gate');
assert(factory.includes('funnelUnpackAllowed'), 'the factory stops funnel battery unpack from the governor');
assert(bodies.includes('funnelSpendHeld'), 'upgrader bodies hold funnel spend');
assert(upgrader.includes('funnelSpendHeld'), 'a live upgrader does not spend while the funnel drain is held');
assert(bodyHelpersSource.includes('_upgraderLinkTick'), 'liveControllerLink caches its result on the room for the tick');
assert(bodyHelpersSource.includes('_upgraderExpectsPadTick'), 'roomExpectsUpgradePad caches its result on the room for the tick');
assert(upgrader.includes('ensureUpgraderPadState(this.room)'), 'RoleUpgrader initializes room-tick pad state once');
assert(upgrader.includes('this.room._upgraderPadLink'), 'RoleUpgrader reads the cached link field');
assert(upgrader.includes('this.room._upgraderPadContainer'), 'RoleUpgrader reads the cached container field');
assert(upgrader.includes('this.room._upgraderPadExpects'), 'RoleUpgrader reads the cached pad expectation field');
assert(upgrader.includes('cachedLinkUpgradeStandPenalty'), 'stand penalty geometry is cached per room and tick');
assert(upgrader.includes('this.creep.upgradeController(this.room.controller)'), 'a parked upgrader still runs the upgrade intent');
assert(upgrader.includes('this.withdraw();'), 'a parked upgrader still withdraws after upgrading');
assert(upgrader.includes('this.creep.recycleCreep()'), 'recycle intents are still available');
assert(upgrader.includes('RETIRE_INTERVAL'), 'the retire interval cache is unchanged');
assert(upgrader.includes('retireCache[room.name] = state;'), 'retire state is still cached per room');
assert(upgrader.includes('retireBuiltAt[room.name] = Game.time;'), 'retire cache build time is still tracked');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('funnel drain harness ok');
