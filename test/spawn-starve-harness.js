/*
 * Spawn stall: a short bank must not size bodies at energyCapacityAvailable,
 * and terminal energy under the send buffer has to reach the spawns.
 * No Screeps VM. Run: node test/spawn-starve-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (id === 'pathRoute') return {findRoute: function () { return null; }};
    if (id === 'remoteMining') return {getMiningRouteRooms: function () { return []; }};
    return origRequire.apply(this, arguments);
};

global.CARRY = 'carry';
global.MOVE = 'move';
global.WORK = 'work';
global.CARRY_CAPACITY = 50;
global.RESOURCE_ENERGY = 'energy';
global.SPAWN_ENERGY_CAPACITY = 300;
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

const helpers = require(path.join(ROOT, 'default/modules/bodies/bodyHelpers.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function part(type, n) {
    const out = [];
    for (let i = 0; i < n; i++) out.push({type: type, hits: 100});
    return out;
}

function creep(role, carry, extra) {
    const body = part('carry', carry).concat(part('move', carry));
    return Object.assign({
        spawning: false,
        memory: {role: role},
        body: body,
    }, extra);
}

function room(over) {
    return Object.assign({
        name: 'E31S16',
        controller: {my: true, level: 8},
        level: 8,
        storage: {store: {energy: 0}},
        terminal: {store: {energy: 3141}},
        energyAvailable: 834,
        energyCapacityAvailable: 12900,
        sources: [{id: 'a'}, {id: 'b'}],
        myCreeps: [
            creep('stationaryHarvester', 1),
            creep('stationaryHarvester', 1),
            creep('hauler', 3),
            creep('hubManager', 16),
        ],
    }, over);
}

assert(helpers.REFILL_CARRY_ENERGY === 300, 'a refill hauler moves one spawn load');
assert(helpers.STARVE_BODY_FLOOR === 550, 'the starve floor is the extension bank');
assert(helpers.TERMINAL_FEE_RESERVE === 1000, 'the terminal keeps a 1k fee reserve');
assert(helpers.SPAWN_STALL_TICKS === 10, 'an unaffordable head waits 10 ticks');

const small = creep('hauler', 3);
assert(helpers.roomHasRefillHauler({myCreeps: [small]}) === false,
    'a 3C hauler does not refill the room');
assert(helpers.roomHasRefillHauler({myCreeps: [creep('hauler', 6)]}) === true,
    '6 CARRY is one spawn load');
assert(helpers.roomHasRefillHauler({myCreeps: [creep('hauler', 8, {spawning: true})]}) === false,
    'a spawning hauler is not hauling yet');

global.Memory._energyRecovery = {E31S16: 1};
const stalled = room();
assert(helpers.roomHasRecoveryWorkingSet(stalled) === false,
    'two miners plus a 3C hauler are not a working set');
assert(helpers.roomRecoveryBankLow(stalled) === true,
    '834/12900 while latched is a low bank');
assert(helpers.roomInSpawnRecovery(stalled) === true,
    'a latched short bank is spawn recovery');
assert(helpers.roomSpawnStarved(stalled) === true, 'E31S16 is spawn-starved');
assert(helpers.starveSpawnBudget(stalled) === 834,
    'the body cap is the energy already in the bank');
assert(helpers.terminalEnergyFloor(stalled) === 1000,
    '3141 terminal energy is spendable down to the fee reserve');

global.Game.time = 2;
const richLatch = room({
    energyAvailable: 8000,
    storage: {store: {energy: 40000}},
    terminal: {store: {energy: 20000}},
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
        creep('hauler', 16),
        creep('hubManager', 16),
    ],
});
assert(helpers.roomRecoveryBankLow(richLatch) === false,
    'a latched room with a filled bank is not spawn recovery');
assert(helpers.roomInSpawnRecovery(richLatch) === false,
    '8000/12900 keeps full-size replacements');
assert(helpers.terminalEnergyFloor(richLatch) === 1000,
    'the latch still unlocks terminal energy under the buffer');

global.Game.time = 3;
global.Memory._energyRecovery = {};
const healthy = room({
    name: 'E48S22',
    storage: {store: {energy: 180000}},
    terminal: {store: {energy: 20000}},
    energyAvailable: 12000,
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
        creep('hauler', 16),
        creep('hubManager', 16),
    ],
});
assert(helpers.roomHasRecoveryWorkingSet(healthy) === true, 'a 16C hauler staffs the working set');
assert(helpers.roomInSpawnRecovery(healthy) === false, 'a full bank is not spawn recovery');
assert(helpers.roomSpawnStarved(healthy) === false, 'a full bank is not starved');
assert(helpers.terminalEnergyFloor(healthy) === 15000, 'a healthy room keeps the 15k buffer');
assert(helpers.starveSpawnBudget(healthy) === 12000, 'the budget does not exceed energy on hand above the floor');

global.Game.time = 4;
const emptyStore = room({
    name: 'E39S16',
    storage: {store: {energy: 0}},
    terminal: {store: {energy: 10346}},
    energyAvailable: 2000,
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
        creep('hauler', 12),
        creep('hubManager', 16),
        creep('drone', 2),
    ],
});
assert(helpers.roomHasRecoveryWorkingSet(emptyStore) === true,
    'a 12C hauler is a real refill body');
assert(helpers.roomInSpawnRecovery(emptyStore) === false,
    'an unlatched room with a refill hauler is not spawn recovery');
assert(helpers.roomSpawnStarved(emptyStore) === true,
    'empty storage and a half-empty bank is still starved');
assert(helpers.starveSpawnBudget(emptyStore) === 2000,
    'the cap follows energy on hand when that is above 550');
assert(helpers.terminalEnergyFloor(emptyStore) === 1000,
    '10346 in the terminal is not stuck behind the 15k buffer');

global.Game.time = 5;
const dry = room({
    name: 'E52S16',
    energyAvailable: 200,
    myCreeps: [creep('hauler', 3), creep('hubManager', 16)],
    sources: [{id: 'a'}],
});
assert(helpers.starveSpawnBudget(dry) === 550,
    'a nearly empty bank still sizes a 550 body, not a 200 one');
assert(helpers.starveSpawnBudget({energyCapacityAvailable: 300, energyAvailable: 100}) === 300,
    'an RCL1 room stays on the reboot body');

global.Game.time = 6;
const fullStockedCrew = [
    creep('hubManager', 16),
    creep('hauler', 4),
    {spawning: false, memory: {role: 'stationaryHarvester'}, body: part('work', 2)},
    {spawning: false, memory: {role: 'stationaryHarvester'}, body: part('work', 2)},
];
const fullStocked = room({
    name: 'E42S27',
    energyAvailable: 12900,
    storage: {store: {energy: 351982}},
    myCreeps: fullStockedCrew,
});
assert(helpers.roomHasRecoveryWorkingSet(fullStocked) === false,
    'a 4C hauler with no refill load is not a working set');
assert(helpers.roomInSpawnRecovery(fullStocked) === false,
    'full bank with stocked storage is not spawn recovery');

global.Game.time = 7;
const shortCrew = room({
    name: 'E42S27',
    energyAvailable: 2000,
    storage: {store: {energy: 351982}},
    myCreeps: fullStockedCrew,
});
assert(helpers.roomInSpawnRecovery(shortCrew) === true,
    'short bank with a thin crew is still recovery');

global.Game.time = 8;
const emptyStorageCrew = room({
    name: 'E42S27',
    energyAvailable: 12900,
    storage: {store: {energy: 0}},
    myCreeps: fullStockedCrew,
});
assert(helpers.roomInSpawnRecovery(emptyStorageCrew) === true,
    'empty storage keeps recovery');

global.Game.time = 9;
const richNoHauler = room({
    name: 'E60S10',
    energyAvailable: 12000,
    storage: {store: {energy: 200000}},
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
        creep('hubManager', 16),
    ],
});
assert(helpers.roomStorageCanFillSpawns(richNoHauler) === true,
    'stocked storage with a live hubManager can fill the spawns');
assert(helpers.roomNeedsSpawnReboot(richNoHauler) === false,
    'rich storage with a live hubManager and no hauler is not a reboot');
assert(helpers.roomInSpawnRecovery(richNoHauler) === false,
    'rich storage with a live hubManager and no hauler is not spawn recovery');
assert(helpers.roomSpawnStarved(richNoHauler) === false,
    'rich storage with a live hubManager and no hauler is not starved');

global.Game.time = 10;
const richNoDrone = room({
    name: 'E61S10',
    energyAvailable: 12000,
    storage: {store: {energy: 200000}},
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
    ],
});
assert(helpers.roomStorageCanFillSpawns(richNoDrone) === false,
    'stocked storage with no creep to carry it cannot fill the spawns');
assert(helpers.roomNeedsSpawnReboot(richNoDrone) === true,
    'rich storage with no drone, no filler, and two miners is still a reboot');

global.Game.time = 11;
const emptyNoFiller = room({
    name: 'E62S10',
    energyAvailable: 834,
    storage: {store: {energy: 0}},
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
    ],
});
assert(helpers.roomNeedsSpawnReboot(emptyNoFiller) === true,
    'empty storage with no filler keeps the reboot body');

global.Game.time = 12;
const richLowBank = room({
    name: 'E63S10',
    energyAvailable: 2000,
    storage: {store: {energy: 200000}},
    myCreeps: [
        creep('stationaryHarvester', 1),
        creep('stationaryHarvester', 1),
        creep('hubManager', 16),
    ],
});
assert(helpers.roomStorageCanFillSpawns(richLowBank) === true,
    'stocked storage with a live hubManager can fill the spawns');
assert(helpers.roomNeedsSpawnReboot(richLowBank) === false,
    'a low bank with stocked storage and a hubManager is not a reboot');
const termSrc = fs.readFileSync(path.join(ROOT, 'default/modules/terminal/termTransfers.js'), 'utf8');
const rescueStart = termSrc.indexOf('const RESCUE_LIQUID_CAP');
const rescueEnd = termSrc.indexOf('function planRecoveryRescue');
assert(rescueStart !== -1 && rescueEnd > rescueStart, 'recovery rescue ranks asks before it plans them');
const rescue = new Function(
    termSrc.slice(rescueStart, rescueEnd)
    + '\nreturn {recoveryRescueSortKey: recoveryRescueSortKey, recoveryRescueSkipped: recoveryRescueSkipped, rescueSpawnStall: rescueSpawnStall, RESCUE_LIQUID_CAP: RESCUE_LIQUID_CAP};'
)();

const asks = [
    {name: 'E44S21', liquid: 20000, stall: 0},
    {name: 'E49S27', liquid: 10000, stall: 0},
    {name: 'E31S16', liquid: 3141, stall: 1},
    {name: 'E52S16', liquid: 0, stall: 1},
    {name: 'E39S16', liquid: 10346, stall: 1},
];
asks.sort((a, b) => rescue.recoveryRescueSortKey(a.liquid, a.stall) - rescue.recoveryRescueSortKey(b.liquid, b.stall));
assert(asks.map(a => a.name).join(',') === 'E52S16,E31S16,E39S16,E49S27,E44S21',
    'rescue order is lowest liquid, with a stall ahead of a slightly richer room, got ' + asks.map(a => a.name).join(','));
assert(rescue.recoveryRescueSkipped(20000, true) === true,
    '20k does not take a send while a poorer room is asking');
assert(rescue.recoveryRescueSkipped(10000, true) === false,
    '10k is still poor enough to receive');
assert(rescue.recoveryRescueSkipped(20000, false) === false,
    '20k can receive when it is the poorest ask');
assert(rescue.rescueSpawnStall({energyCapacityAvailable: 12900, energyAvailable: 834}) === 1,
    '834/12900 is a stalled spawn');
assert(rescue.rescueSpawnStall({energyCapacityAvailable: 12900, energyAvailable: 8000}) === 0,
    '8000/12900 is not a stalled spawn');

const remoteSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'), 'utf8');
const haulModSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemoteHaul.js'), 'utf8');
assert(haulModSrc.indexOf('opts.starved && (tally.slots > 0 || tally.have > 0)') !== -1,
    'a starving room does not queue a near-max hauler behind a small one');
assert(remoteSrc.indexOf('starveSpawnBudget(room)') !== -1,
    'the first remote hauler is sized to the starve budget');
assert(remoteSrc.indexOf('if (roomSpawnStarved(room)) return;') !== -1,
    'reservers are not queued while the bank is short');

const queueSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'), 'utf8');
assert(queueSrc.indexOf("creep.role === 'remoteHauler'") !== -1,
    'spawn recovery still builds the remote hauler it queued');
assert(queueSrc.indexOf("creep.role === 'labTech' || creep.role === 'reserver'") !== -1,
    'lab tech and reserver wait while the room is starved');
assert(queueSrc.indexOf('roomSpawnStarved(room) && !roomStorageCanFillSpawns(room)') !== -1,
    'reservers and lab techs are not dropped while stocked storage can refill the bank');

const bodySrc = fs.readFileSync(path.join(ROOT, 'default/modules/module.bodyGenerator.js'), 'utf8');
assert(bodySrc.indexOf("this.role !== 'remoteHauler' || recovery || starved") !== -1,
    'a remote hauler in recovery is capped by the liquid budget');
assert(bodySrc.indexOf('starveSpawnBudget(this.room)') !== -1,
    'recovery uses the starve budget when the bank already holds more than 300');

const hubSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.hubManager.js'), 'utf8');
assert(hubSrc.indexOf('terminalEnergyFloor(this.room)') !== -1,
    'the hub withdraws terminal energy below the send buffer');
const labSrc = fs.readFileSync(path.join(ROOT, 'default/roles/role.labTech.js'), 'utf8');
assert(labSrc.indexOf('terminalEnergyFloor(this.room)') !== -1,
    'the lab tech warehouse retain drops to the fee reserve');

const buildSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnBuild.js'), 'utf8');
assert(buildSrc.indexOf('function shrinkStalledBody') !== -1,
    'an unaffordable queue head is rebuilt instead of idling the spawn');
assert(buildSrc.indexOf('SPAWN_STALL_TICKS') !== -1,
    'the rebuild waits for the stall window');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn starve harness ok');
