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

// SK-2: a parked keeper room is not admitted, so it gets no successor guard.
global.Memory._netPark = {E24N24: {probe: global.Game.time + 5000, reset: 0, floor: 1}};
assert(remote.skDestinationAdmitted('E24N24', 'E23N24') === false,
    'a floor-parked keeper room is not admitted for a guard');
delete global.Memory._netPark;

// Stronghold (core + towers) suspends the stronghold room itself and remotes
// whose mining route crosses it. A neighbour whose route does not is pickable.
global.Game.time = 20000;
global.INTEL.E34S16 = {invaderCore: global.Game.time + 50000, towers: 2, sk: true};
assert(remote.neighborStrongholdSuspends('E34S16') === true, 'the stronghold room itself is suspended');
assert(remote.neighborStrongholdSuspends('E34S17') === false,
    'E34S17 stays pickable when its route does not cross E34S16');
assert(remote.neighborStrongholdSuspends('E33S16') === false,
    'E33S16 stays pickable when its route does not cross E34S16');
assert(remote.neighborStrongholdSuspends('E32S16') === false, 'a room two hops away is not a route pause');
remote.storeMiningRoute('E34S17', 'E35S17', ['E34S16', 'E34S17'], true);
global.Game.time = 20003;
assert(remote.neighborStrongholdSuspends('E34S17') === true,
    'E34S17 pauses when the mining route passes through the stronghold');
delete global.INTEL.E34S17;
global.Game.time = 20001;
global.INTEL.E34S16.towers = undefined;
assert(remote.neighborStrongholdSuspends('E34S16') === false, 'a tower-less core is not a formed stronghold');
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

// Path ticks, not a hop rank. Off-road swamp is 5; a road is 1 even for half-move.
assert(remote.haulTicksFromTiles({plain: 40}, false) === 40, 'off-road plains are 1 tick a tile');
assert(remote.haulTicksFromTiles({plain: 40}, true) === 80, 'half-move on plains is 2 ticks a tile');
assert(remote.haulTicksFromTiles({road: 40}, true) === 40, 'a road tile is 1 tick, not half a tick');
assert(remote.haulTicksFromTiles({swamp: 10}, false) === 50, 'off-road swamp is 5 ticks a tile');
assert(remote.haulTicksFromTiles({swamp: 4}, true) === 40, 'half-move swamp is 10 ticks a tile');

function fleetCovers(rate, tiles, onRoads, parts) {
    const one = remote.haulTicksFromTiles(tiles, onRoads);
    const need = remote.carryEnergyForRate(rate, one);
    const each = parts * global.CARRY_CAPACITY;
    const count = Math.max(1, Math.ceil(need / each));
    const trip = remote.haulRoundTrip(one);
    const throughput = count * each / trip;
    return {one: one, need: need, count: count, throughput: throughput,
        ok: throughput + 1e-9 >= rate * remote.HAUL_MARGIN};
}

const nearHaul = fleetCovers(10, {plain: 40}, false, 25);
assert(nearHaul.ok && nearHaul.count === 1,
    'a near reserved source fits in one 25-CARRY body, throughput ' + nearHaul.throughput);
const farHaul = fleetCovers(10, {plain: 160}, false, 25);
assert(farHaul.ok && farHaul.count >= 2,
    'a far source spawns enough 25-CARRY bodies, count ' + farHaul.count);
const swampHaul = fleetCovers(10, {plain: 20, swamp: 16}, false, 25);
assert(swampHaul.one === 100 && swampHaul.ok,
    '16 swamp tiles are 80 ticks and the fleet still covers 10/tick, got ' + swampHaul.throughput);
const unreserved = fleetCovers(5, {plain: 40}, false, 16);
assert(unreserved.ok, 'an unreserved 5/tick source is covered');

const farNeed = remote.carryEnergyForRate(10, 160);
const farCount = remote.planHaulerCount(10, 160, farNeed, 25, false, 8);
const farEach = 25 * global.CARRY_CAPACITY;
const farTrip = remote.haulRoundTrip(160);
assert(farCount * farEach / farTrip + 1e-9 >= 10 * remote.HAUL_MARGIN,
    'planHaulerCount meets far-source production, count ' + farCount);

global.INTEL.E40S20 = {
    swampRoom: false,
    miningRoutes: {
        E40S21: {route: ['E40S20'], routeLen: 1, estimateScore: 32, tick: global.Game.time, safe: true},
    },
};
const hopOnly = remote.haulWalkTicks('E40S21', 'E40S20', 32);
assert(hopOnly === 50, 'with no measured path a 1-hop floor stays 50, got ' + hopOnly);
global.INTEL.E40S20.swampRoom = true;
const swampFloor = remote.haulWalkTicks('E40S21', 'E40S20', 32, {onRoads: false});
assert(swampFloor === 150, 'an unpaved swamp room is not priced as open plains, got ' + swampFloor);
const pavedFloor = remote.haulWalkTicks('E40S21', 'E40S20', 32, {onRoads: true});
assert(pavedFloor === 50, 'a paved swamp room keeps the 1-tick road floor, got ' + pavedFloor);
remote.rememberHaulTicks('E40S21', 'srcFar', false, 140);
const measuredWalk = remote.haulWalkTicks('E40S21', 'E40S20', 32, {sourceId: 'srcFar', onRoads: false});
assert(measuredWalk === 140, 'a measured storage-to-source path replaces the hop floor, got ' + measuredWalk);

const biggest = remote.bestEnergyPile([
    {id: 'small', amount: 120, resourceType: 'energy'},
    {id: 'big', amount: 900, resourceType: 'energy'},
    {id: 'mid', amount: 400, resourceType: 'energy'},
]);
assert(biggest && biggest.id === 'big', 'standing energy is taken largest first');
const tied = remote.bestEnergyPile([
    {id: 'first', amount: 800, resourceType: 'energy'},
    {id: 'second', amount: 800, resourceType: 'energy'},
]);
assert(tied && tied.id === 'first', 'equal piles keep the first, which dies on the same clock');

// ellgC2: a dropped remote is eligible again through the normal probe path.
// (1) re-admitted after the probe window when net and CPU are good,
// (2) not re-admitted before the probe window ends,
// (3) not re-admitted while still under the energy-per-CPU floor after a full window.
(function readmitAfterProbe() {
    const rb = localRequire('remoteBudget');
    const ROOM = 'RX1';
    const DROP_TIME = 9000;
    const probeAt = DROP_TIME + rb.MIN_SAMPLE;
    const prevTime = global.Game.time;
    const prevPark = global.Memory._netPark;
    const prevBudget = global.Memory._remoteBudget;

    // (2) Before the probe window ends the dropped remote stays out.
    global.Game.time = probeAt - 1;
    global.Memory._netPark = {};
    global.Memory._netPark[ROOM] = {probe: probeAt, reset: 1, floor: 1};
    global.Memory._remoteBudget = {rooms: [ROOM], closed: 1};
    assert(rb.admit(ROOM) === false,
        '(2) a dropped remote is not re-added before its probe window ends');

    // (1) After the probe window, a clean full window with good net and CPU clears the hold.
    global.Game.time = probeAt;
    const good = rb.applyNetDecision({probe: probeAt, reset: 1, floor: 1},
        {net: 5, measured: true, epc: 2.5, keeper: false}, probeAt);
    assert(good.veto === false && good.hold === null,
        '(1) a dropped remote with good net and CPU after the probe is not vetoed');
    global.Memory._netPark = {};
    assert(rb.admit(ROOM) === true,
        '(1) a dropped remote is re-admitted after the probe window when net and CPU are good');

    // (3) After the probe window, a full window still under the floor keeps it out.
    const low = rb.applyNetDecision({probe: probeAt, reset: 1, floor: 1},
        {net: 5, measured: true, epc: 1.2, keeper: false}, probeAt);
    assert(low.veto === true && !!low.hold && low.hold.floor === 1,
        '(3) a dropped remote still under the energy-per-CPU floor stays vetoed');
    assert(!!low.hold && low.hold.probe === probeAt + rb.MIN_SAMPLE,
        '(3) a floor hold waits another full MIN_SAMPLE before its next probe');
    global.Memory._netPark = {};
    global.Memory._netPark[ROOM] = low.hold;
    assert(rb.admit(ROOM) === false,
        '(3) a dropped remote still under the floor is not re-added');

    global.Game.time = prevTime;
    global.Memory._netPark = prevPark;
    global.Memory._remoteBudget = prevBudget;
})();

const localBodies = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyEconomic.js'), 'utf8');
const haulerAt = localBodies.indexOf('function buildHauler');
const haulerFn = localBodies.slice(haulerAt, haulerAt + 700);
assert(haulerAt > 0 && haulerFn.indexOf('colonyRoadsBuilt') !== -1,
    'local haulers still size off the colony road flag');
assert(haulerFn.indexOf('haulTicksFromTiles') === -1 && haulerFn.indexOf('noteHaulPath') === -1,
    'local hauler bodies do not use the remote path clock');
['role.hauler.js', 'role.upgrader.js', 'role.stationaryHarvester.js', 'role.labTech.js', 'role.mineralHarvester.js'].forEach((name) => {
    const file = path.join(ROOT, 'default/roles', name);
    assert(fs.existsSync(file), name + ' is still in the tree');
    const src = fs.readFileSync(file, 'utf8');
    assert(src.indexOf('noteHaulPath') === -1 && src.indexOf('haulTicksFromTiles') === -1,
        name + ' is not on the remote haul clock');
});

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('remote economics harness ok');
