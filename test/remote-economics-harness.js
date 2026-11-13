/*
 * Local checks for remote-mining decisions that do not need the Screeps VM.
 * Run: node test/remote-economics-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const DIRS = [
    path.join(ROOT, 'default/modules/pathFinder'),
    path.join(ROOT, 'default/modules/spawning'),
    path.join(ROOT, 'default/misc'),
    path.join(ROOT, 'default/modules'),
    path.join(ROOT, 'default/prototypes'),
];

global.TOP = 1;
global.TOP_RIGHT = 2;
global.RIGHT = 3;
global.BOTTOM_RIGHT = 4;
global.BOTTOM = 5;
global.BOTTOM_LEFT = 6;
global.LEFT = 7;
global.TOP_LEFT = 8;
global.TERRAIN_MASK_WALL = 1;
global.CARRY = 'carry';
global.MOVE = 'move';
global.WORK = 'work';
global.CLAIM = 'claim';
global.CARRY_CAPACITY = 50;
global.CREEP_LIFE_TIME = 1500;
global.CREEP_CLAIM_LIFE_TIME = 600;
global.ENERGY_REGEN_TIME = 300;
global.SOURCE_ENERGY_CAPACITY = 3000;
global.SOURCE_ENERGY_NEUTRAL_CAPACITY = 1500;
global.SOURCE_ENERGY_KEEPER_CAPACITY = 4000;
global.BODYPART_COST = {move: 50, work: 100, carry: 50, claim: 600};
global.MY_USERNAME = 'Sloth';
global.FRIENDLIES = ['Sloth'];
global.INTEL = {};
global.BUCKET_MAX = 10000;
global.ROOM_REMOTE_TARGETS = {};
global.Memory = {};
global.CACHE = {ROUTE_CACHE: {}, PATH_CACHE: {}};

function roomCoords(roomName) {
    const m = /^([WE])(\d+)([NS])(\d+)$/.exec(roomName);
    if (!m) return null;
    let x = parseInt(m[2], 10);
    let y = parseInt(m[4], 10);
    if (m[1] === 'W') x = -x - 1;
    if (m[3] === 'S') y = -y - 1;
    return {x, y};
}

function roomNameFrom(x, y) {
    return (x < 0 ? 'W' + (-x - 1) : 'E' + x) + (y < 0 ? 'S' + (-y - 1) : 'N' + y);
}

global.Room = function Room() {};
global.Room.Terrain = function Terrain() {};
global.PathFinder = {CostMatrix: function CostMatrix() {}};
global.RawMemory = {};
[
    'ConstructionSite', 'Creep', 'Deposit', 'Flag', 'Mineral', 'Nuke', 'OwnedStructure',
    'PowerCreep', 'Resource', 'RoomObject', 'RoomPosition', 'RoomVisual', 'Ruin', 'Source', 'Store',
    'Structure', 'StructureContainer', 'StructureController', 'StructureExtension',
    'StructureExtractor', 'StructureFactory', 'StructureInvaderCore', 'StructureKeeperLair',
    'StructureLab', 'StructureLink', 'StructureNuker', 'StructureObserver', 'StructurePowerBank',
    'StructurePowerSpawn', 'StructurePortal', 'StructureRampart', 'StructureRoad',
    'StructureSpawn', 'StructureStorage', 'StructureTerminal', 'StructureTower',
    'StructureWall', 'Tombstone',
].forEach((name) => {
    if (global[name] == null) global[name] = function () {};
});

global.Game = {
    time: 10000,
    market: {},
    cpu: {bucket: 10000, getUsed() { return 0; }, tickLimit: 500},
    map: {
        describeExits(roomName) {
            const c = roomCoords(roomName);
            if (!c) return null;
            return {
                1: roomNameFrom(c.x, c.y + 1),
                3: roomNameFrom(c.x + 1, c.y),
                5: roomNameFrom(c.x, c.y - 1),
                7: roomNameFrom(c.x - 1, c.y),
            };
        },
        getRoomLinearDistance(a, b) {
            const ca = roomCoords(a);
            const cb = roomCoords(b);
            if (!ca || !cb) return 1;
            return Math.max(Math.abs(ca.x - cb.x), Math.abs(ca.y - cb.y));
        },
        getRoomTerrain() {
            return {get() { return 0; }};
        },
        findRoute() {
            return [];
        },
    },
    rooms: {},
    getObjectById() {
        return null;
    },
};
global.roomExits = global.Game.map.describeExits;

const cache = Object.create(null);

function resolve(name) {
    for (let i = 0; i < DIRS.length; i++) {
        const file = path.join(DIRS[i], name + '.js');
        if (fs.existsSync(file)) return file;
    }
    throw new Error('missing module ' + name);
}

function localRequire(name) {
    if (cache[name]) return cache[name].exports;
    const file = resolve(name);
    const module = {exports: {}};
    cache[name] = module;
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, localRequire, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const remote = localRequire('remoteMining');

// Visible controller with no reservation must not trust a stale expires stamp.
global.INTEL.E47S22 = {reservation: 'Sloth', reservationExpires: global.Game.time + 5000};
global.Game.rooms.E47S22 = {name: 'E47S22', controller: {}};
assert(remote.reservationTicksLeft('E47S22') === 0, 'visible unreserved controller is 0, not stale intel');
global.Game.rooms.E47S22.controller.reservation = {username: 'Sloth', ticksToEnd: 120};
assert(remote.reservationTicksLeft('E47S22') === 120, 'visible own reservation wins');
delete global.Game.rooms.E47S22;
assert(remote.reservationTicksLeft('E47S22') === 5000, 'without vision, intel expires still count');

// 1 CLAIM only when the remote is adjacent, already full, and two creeps fit.
// A 1-tile controller does not overlap the replacement, so 1 CLAIM bleeds out.
global.INTEL.E47S22.reserverCap = 2;
assert(remote.reserverClaimFloor('E47S21', 'E47S22') === 1, 'adjacent two-tile high reservation stays 1 CLAIM');
assert(remote.reserverClaimFloor('E47S20', 'E47S22') === 2, 'two-hop high reservation needs 2 CLAIM');
global.Game.time += 250;
global.INTEL.E47S22.reservationExpires = global.Game.time + 5000;
global.INTEL.E47S22.reserverCap = 1;
assert(remote.reserverClaimFloor('E47S21', 'E47S22') === 2, 'one stand tile needs 2 CLAIM even next door');
global.INTEL.E47S22.reservationExpires = global.Game.time + 100;
assert(remote.reserverClaimFloor('E47S21', 'E47S22') === 3, 'a dying reservation sizes a 3 CLAIM refill');

// Neighbor stronghold (core + towers) suspends the remote. The core room itself
// is not required to be the mine. A level-1 core (no towers) does not.
global.Game.time = 20000;
global.INTEL.E34S16 = {invaderCore: global.Game.time + 50000, towers: 2, sk: true};
assert(remote.neighborStrongholdSuspends('E34S17') === true, 'E34S17 pauses for the E34S16 stronghold');
assert(remote.neighborStrongholdSuspends('E33S16') === true, 'E33S16 pauses for the same stronghold');
assert(remote.neighborStrongholdSuspends('E32S16') === false, 'a room two hops away is not a neighbor pause');
global.Game.time = 20001;
global.INTEL.E34S16.towers = undefined;
assert(remote.neighborStrongholdSuspends('E34S17') === false, 'a tower-less core does not pause neighbors');
global.Game.time = 20002;
global.INTEL.E34S16.towers = 2;

global.INTEL.E32S16 = {owner: 'Invader', level: 0};
assert(remote.invaderOwnsController('E32S16') === true, 'Invader owner is closed even at level 0');
assert(remote.remoteEconomySuspended('E32S16') === true, 'Invader owner suspends the remote');
assert(remote.remoteClosedToCivilians(global.INTEL.E32S16) === true, 'level 0 Invader owner still sends civilians home');
global.INTEL.E32S16 = {reservation: 'Invader'};
assert(remote.remoteClosedToCivilians(global.INTEL.E32S16) === false, 'a short Invader reservation is not a close');
assert(remote.invaderOwnsController('E32S16') === false, 'reservation is not ownership');

// Miner at home does not cover. Miner in the source room does. One-room kite does.
const homeMiner = {spawning: false, room: {name: 'E35S15'}, memory: {destination: 'E35S17', colony: 'E35S15', other: {source: 's1'}}};
const onSite = {spawning: false, room: {name: 'E35S17'}, memory: {destination: 'E35S17', colony: 'E35S15', other: {source: 's1'}}};
const kite = {spawning: false, room: {name: 'E35S16'}, memory: {destination: 'E35S17', colony: 'E35S15', other: {source: 's1'}}};
assert(remote.harvesterCoversSource(homeMiner) === false, 'a miner still in the colony does not cover');
assert(remote.harvesterCoversSource(onSite) === true, 'a miner in the source room covers');
assert(remote.harvesterCoversSource(kite) === true, 'a one-room kite still covers');
assert(remote.harvesterCoversSource(null) === false, 'no miner does not cover');

// Existing haul math still caps a normal source well under the 10-hauler pile.
const n = remote.planHaulerCount(10, 50, 10 * 50 * 2 * 1.25, 32, true, 8);
assert(n >= 1 && n <= 6, 'planned haulers stay inside the pay-for-itself cap, got ' + n);

// Dead remotes drop haulers and builders. Reservers and defenders stay
// only where they would put the room back to work. N ticks is one window.
assert(remote.REMOTE_DEAD_TICKS === 500, 'idle remotes wait 500 ticks before the spawn cut');

function scale(extra) {
    return remote.remoteFleetScale(Object.assign({
        haulers: 4,
        builders: 2,
        deadTicks: remote.REMOTE_DEAD_TICKS,
    }, extra));
}

const healthy = scale({incomeKnown: true, income: 12, incomeIdle: 0});
assert(healthy.dead === false && healthy.haulers === 4 && healthy.builders === 2, 'a producing remote keeps its haulers and builders');
assert(healthy.reserver === true, 'a producing remote keeps its reserver');

const freshZero = scale({incomeKnown: true, income: 0, incomeIdle: 499});
assert(freshZero.dead === false && freshZero.haulers === 4, 'zero income under 500 ticks does not cut the fleet');

const reservedIdle = scale({incomeKnown: true, income: 0, incomeIdle: 500});
assert(reservedIdle.dead === true && reservedIdle.haulers === 0 && reservedIdle.builders === 0,
    'a reserved remote with 0 income for 500 ticks spawns no haulers or builders');
assert(reservedIdle.reserver === true && reservedIdle.defender === false,
    'that remote keeps a reserver and does not ask for a defender');

const lost = scale({reservationLost: true, reservationIdle: 500, incomeKnown: true, income: 0, incomeIdle: 500});
assert(lost.haulers === 0 && lost.builders === 0 && lost.reserver === true,
    'a lost reservation drops haulers and builders and keeps the reserver');

const hostile = scale({hostile: true, hostileIdle: 500, incomeKnown: true, income: 0, incomeIdle: 500});
assert(hostile.haulers === 0 && hostile.builders === 0 && hostile.defender === true && hostile.reserver === false,
    'a hostile remote keeps a defender and does not keep a reserver');

const denied = scale({denied: true, deniedIdle: 500, hostile: true, hostileIdle: 500});
assert(denied.haulers === 0 && denied.builders === 0 && denied.reserver === false && denied.defender === false,
    'a denied remote does not spawn haulers, builders, reservers, or defenders');

const unknown = scale({incomeKnown: false, income: 0, incomeIdle: 2000});
assert(unknown.dead === false && unknown.haulers === 4, 'no income samples is not a dead remote');

const claim = scale({
    incomeKnown: true, income: 0, incomeIdle: 500,
    claimPressure: true, minReserve: 1,
});
assert(claim.haulers === 1 && claim.builders === 1 && claim.reserver === true,
    'an active claim keeps one hauler and one builder');

global._remoteIdle = null;
const t0 = 20000;
let noted = remote.noteRemoteIdle('E42S22', {incomeKnown: true, income: 0, reserved: true}, t0);
let aged = scale({
    incomeKnown: noted.incomeKnown,
    income: noted.income,
    incomeIdle: noted.incomeIdle,
    reservationLost: noted.reservationLost,
    reservationIdle: noted.reservationIdle,
});
assert(aged.dead === false, 'the first zero-income sample does not cut spawn');
noted = remote.noteRemoteIdle('E42S22', {incomeKnown: true, income: 0, reserved: true}, t0 + 500);
aged = scale({
    incomeKnown: noted.incomeKnown,
    income: noted.income,
    incomeIdle: noted.incomeIdle,
    reservationLost: noted.reservationLost,
    reservationIdle: noted.reservationIdle,
});
assert(aged.haulers === 0 && aged.reserver === true, 'E42S22-style reserved 0 income cuts haulers after 500 ticks');

remote.noteRemoteIdle('E34S16', {incomeKnown: true, income: 8, reserved: true}, t0);
noted = remote.noteRemoteIdle('E34S16', {incomeKnown: true, income: 0, reserved: false}, t0 + 500);
assert(noted.reservationLost === true && noted.reservationIdle === 0, 'losing a reservation starts the timer');
noted = remote.noteRemoteIdle('E34S16', {incomeKnown: true, income: 0, reserved: false}, t0 + 1000);
aged = scale({
    reservationLost: noted.reservationLost,
    reservationIdle: noted.reservationIdle,
    incomeKnown: true,
    income: 0,
    incomeIdle: noted.incomeIdle,
});
assert(aged.haulers === 0 && aged.reserver === true, 'a lost reservation cuts haulers and keeps the reserver');

noted = remote.noteRemoteIdle('E32S16', {incomeKnown: true, income: 0, reserved: true, hostile: true}, t0);
noted = remote.noteRemoteIdle('E32S16', {incomeKnown: true, income: 0, reserved: true, hostile: true}, t0 + 500);
aged = scale({
    hostile: noted.hostile,
    hostileIdle: noted.hostileIdle,
    incomeKnown: true,
    income: 0,
    incomeIdle: noted.incomeIdle,
});
assert(aged.defender === true && aged.haulers === 0 && aged.reserver === false, 'a hostile remote keeps the defender only');

noted = remote.noteRemoteIdle('E42S22', {incomeKnown: true, income: 6, reserved: true}, t0 + 1000);
aged = scale({
    incomeKnown: noted.incomeKnown,
    income: noted.income,
    incomeIdle: noted.incomeIdle,
});
assert(aged.dead === false && aged.haulers === 4, 'income coming back restores hauler and builder spawn');

const neverReserved = remote.noteRemoteIdle('E49S29', {incomeKnown: true, income: 4, reserved: false}, t0 + 2000);
assert(neverReserved.reservationLost === false, 'a remote that never held a reservation is not a lost one');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('remote economics harness ok');
