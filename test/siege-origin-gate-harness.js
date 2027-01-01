/*
 * Offensive-gate rule: our own rampart state does not gate offense for any op
 * type. An origin is blocked only by the 150k energy floor, the empire
 * governor, spawn readiness, or active threat / a recent attack on the origin
 * (room.memory.dangerousAttack, a hostile player creep in the room, or the
 * decaying INTEL threat anchor). A committed origin (boost hold, forming wave,
 * assigned harass/remote op) is never unassigned. The waller pump's
 * 10M / 30M / 100M targets stay unchanged.
 * No Screeps VM. Run: node test/siege-origin-gate-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const RAMPART_THREAT = path.join(ROOT, 'default/modules/module.rampartThreat.js');
const THREAT_DECAY = path.join(ROOT, 'default/modules/module.threatDecay.js');
const BREACH_EVAC = path.join(ROOT, 'default/modules/module.breachEvac.js');
const SPAWN_FLOW = path.join(ROOT, 'default/modules/spawning/spawnFlow.js');
const GATE = path.join(ROOT, 'default/modules/offensiveGate.js');
const STUBS = {
    spawnState: {},
    spawnCounts: {getCreepCount: function () { return 0; }},
    spawnQueue: {queueCreepIfNeeded: function () {}, clearRoomRoleQueue: function () {}},
    bodyEconomic: {
        planShuttleForSource: function () { return {count: 0, other: {}}; },
        planUpgraderNeed: function () { return {count: 0, backlog: 0, maxWork: 0}; },
        planEarlyDroneNeed: function () { return 0; },
        DUMP_BACKLOG_SPAWN: 1000,
        applyLowIncomeWallerCap: function (count) { return count; },
    },
    bodyHelpers: {},
    spawnHub: {},
    planCore: {},
    termKeep: {warehouseAmount: function (room, res) {
        if (res === 'energy' || res === RESOURCE_ENERGY) return room && room._storedE != null ? room._storedE : 561500;
        return 0;
    }},
    'module.homeDefense': {},
    'module.energyGovernor': {
        discretionarySpendAllowed: function () { return true; },
        roomInEnergyRecovery: function () { return false; },
    },
    hcReadiness: {militarySpawnHeld: function () { return false; }, militaryRenewAllowed: function () { return true; }},
    militaryBudget: {opCounts: function () { return {forming: 0, live: 0}; }},
    siegeReserve: {HOLD_TICKS: 3000},
};

Module.prototype.require = function (id) {
    if (id === 'spawnFlow') return origRequire.call(this, SPAWN_FLOW);
    if (id === 'module.rampartThreat') return origRequire.call(this, RAMPART_THREAT);
    if (id === 'module.threatDecay') return origRequire.call(this, THREAT_DECAY);
    if (id === 'module.breachEvac') return origRequire.call(this, BREACH_EVAC);
    if (id === 'offensiveGate') return origRequire.call(this, GATE);
    if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
    return origRequire.apply(this, arguments);
};

const DIST = Object.create(null);
function setDist(a, b, d) {
    DIST[a + '|' + b] = d;
    DIST[b + '|' + a] = d;
}

global.Game = {
    time: 154,
    map: {
        getRoomLinearDistance(a, b) {
            const d = DIST[a + '|' + b];
            return d === undefined ? 99 : d;
        },
    },
    rooms: {},
};
global.MY_USERNAME = 'Bob';
global.FRIENDLIES = [];
global.INTEL = {};
global.ROOM_HEAP = {};
// Same shape as the real accessor: byOwner is owner -> {roomName: intel}, built from INTEL.
global.getIntelIndexes = function () {
    const byOwner = {};
    for (const name in global.INTEL) {
        const owner = global.INTEL[name] && global.INTEL[name].owner;
        if (!owner) continue;
        if (!byOwner[owner]) byOwner[owner] = {};
        byOwner[owner][name] = global.INTEL[name];
    }
    return {byOwner};
};
global.roomHeap = function (name) {
    return global.ROOM_HEAP[name] || (global.ROOM_HEAP[name] = {});
};
global.RESOURCE_ENERGY = 'energy';
global.Memory = {
    targetRooms: {},
    auxiliaryTargets: {},
    _boostHold: null,
    _energyGov: 1,
};

const flow = require(SPAWN_FLOW);
const rampartThreat = require(RAMPART_THREAT);
const gate = require(GATE);

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    } else {
        console.log('ok   ' + msg);
    }
}

function makeRoom(name, over) {
    const room = Object.assign({
        name,
        controller: {my: true, level: 8, safeMode: 0},
        level: 8,
        towers: [{}],
        ramparts: [{id: 'r0', hits: 12000000}],
        barriers: [{id: 'r0', hits: 12000000}],
        memory: {},
        _storedE: 561500,
        _spawnEnergyState: 2,
        _usableEnergyTick: Game.time,
        _usableEnergyState: 2,
        _stockEnergyTick: Game.time,
        _stockEnergy: 0,
        _rawEnergyTick: Game.time,
        _rawEnergy: 0,
        _barrierReserveTick: Game.time,
        _barrierReserve: 0,
    }, over || {});
    Game.rooms[name] = room;
    return room;
}

function resetWorld() {
    Game.time = 154;
    global.INTEL = {};
    global.ROOM_HEAP = {};
    Memory.targetRooms = {};
    Memory.auxiliaryTargets = {};
    Memory._boostHold = null;
    Memory._energyGov = 1;
    Game.rooms = {};
    for (const k of Object.keys(DIST)) delete DIST[k];
    STUBS.militaryBudget.opCounts = function () { return {forming: 0, live: 0}; };
    STUBS['module.energyGovernor'].discretionarySpendAllowed = function () { return true; };
    STUBS.hcReadiness.militarySpawnHeld = function () { return false; };
}

function denial(dest) {
    return {role: 'longbowSquad', operation: 'roomDenial', destination: dest};
}

// --- constants unchanged ---
check(flow.RCL8_BARRIER_FLOOR === 10000000, 'RCL8 barrier floor stays 10M');
check(Array.isArray(flow.RAMPART_THREAT_TARGET)
    && flow.RAMPART_THREAT_TARGET[0] === 0
    && flow.RAMPART_THREAT_TARGET[1] === 30000000
    && flow.RAMPART_THREAT_TARGET[2] === 100000000,
    'threat bands stay 0 / 30M / 100M');
check(rampartThreat.NEAR_RANGE === 5, 'near-threat range stays 5 rooms');

const OPS = ['harass', 'remoteDenial', 'contestRemote', 'roomDenial', 'stronghold'];
function opItem(op, dest) {
    return {role: op === 'harass' ? 'harasser' : 'longbowSquad', operation: op, destination: dest};
}

// --- ramparts are not a gate, for every op type, even beside a hostile owner ---
resetWorld();
const home = makeRoom('W0N1', {_storedE: 540000});
setDist('W0N1', 'W0N4', 3);
setDist('W0N1', 'W0N2', 2);
INTEL.W0N4 = {owner: 'Enemy'};
INTEL.W0N2 = {owner: 'Other'};
rampartThreat.refreshRampartThreat(home, 154);
check(flow.barrierHitsTarget(home, false) === 30000000,
    'nearby hostile owners still lift the waller pump to 30M');
OPS.forEach((op) => {
    check(gate.roomBlocked(home, opItem(op, 'W0N3')) === false,
        op + ' from a 12M-rampart room is not blocked by the 30M waller target');
});
home.ramparts = [{id: 'r0', hits: 1}];
home.barriers = [{id: 'r0', hits: 1}];
home._offViewTick = 0;
OPS.forEach((op) => {
    check(gate.roomBlocked(home, opItem(op, 'W0N3')) === false,
        op + ' from a room with 1-hit ramparts is not blocked either');
});
home.ramparts = [];
home.barriers = [];
home._offViewTick = 0;
check(gate.roomBlocked(home, opItem('roomDenial', 'W0N3')) === false,
    'a room with no ramparts at all is not blocked on ramparts');
check(gate.roomEligible({energy: 540000, rampartMin: 0, rampartTarget: 100000000}) === true,
    'roomEligible ignores legacy rampart fields');

// --- quiet room passes, view caches per tick ---
resetWorld();
const quiet = makeRoom('W0N1', {_storedE: 540000});
check(gate.originThreat(quiet) === '', 'a quiet room has no origin threat');
check(gate.roomView(quiet).threat === '' && gate.roomView(quiet).energy === 540000,
    'quiet room view is energy only');
OPS.forEach((op) => {
    check(gate.roomBlocked(quiet, opItem(op, 'W0N3')) === false, op + ' passes from a quiet room');
});

// --- active threat blocks every op type ---
function blockedAll(room, label) {
    room._offViewTick = 0;
    OPS.forEach((op) => {
        check(gate.roomBlocked(room, opItem(op, 'W0N3')) === true, op + ' is blocked: ' + label);
    });
}
resetWorld();
const dangerous = makeRoom('W0N1', {_storedE: 540000, memory: {dangerousAttack: true}});
check(gate.originThreat(dangerous) === 'under attack', 'dangerousAttack reads as under attack');
blockedAll(dangerous, 'room.memory.dangerousAttack');

resetWorld();
const playerIn = makeRoom('W0N1', {_storedE: 540000, hostileCreeps: [{owner: {username: 'Enemy'}}]});
check(gate.originThreat(playerIn) === 'hostile player in room', 'a hostile player creep reads as a threat');
blockedAll(playerIn, 'hostile player creep in the room');

resetWorld();
const npcIn = makeRoom('W0N1', {_storedE: 540000, hostileCreeps: [{owner: {username: 'Invader'}}]});
check(gate.originThreat(npcIn) === '', 'an Invader creep alone is not a player-threat signal here');

// --- recent attack blocks, then clears when the decay window ends ---
resetWorld();
const hit = makeRoom('W0N1', {_storedE: 540000});
INTEL.W0N1 = {_tp: 4, _tt: 100};
Game.time = 154;
check(gate.originThreat(hit) === 'recently attacked', 'a threat-4 sighting 54 ticks ago is a recent attack');
blockedAll(hit, 'a recent attack (54 ticks ago)');
INTEL.W0N1 = {_tp: 4, _tt: 100};
Game.time = 100 + 199;
hit._offViewTick = 0;
check(gate.originThreat(hit) === 'recently attacked', 'still recent one tick before the 200-tick tail ends');
Game.time = 100 + 200;
hit._offViewTick = 0;
check(gate.originThreat(hit) === '', 'the recent-attack window ends after 200 ticks');
OPS.forEach((op) => {
    check(gate.roomBlocked(hit, opItem(op, 'W0N3')) === false, op + ' passes once the window has ended');
});
INTEL.W0N1 = {threatLevel: 3};
hit._offViewTick = 0;
check(gate.originThreat(hit) === 'recently attacked', 'live INTEL threat 3 blocks');
INTEL.W0N1 = {_tp: 2, _tt: 150};
Game.time = 154;
hit._offViewTick = 0;
check(gate.originThreat(hit) === '', 'an Invader-scale (2) contact does not count as a recent attack');

// --- hostile owner next door is not a threat on the origin ---
resetWorld();
const near = makeRoom('W0N1', {_storedE: 540000});
setDist('W0N1', 'W0N4', 1);
INTEL.W0N4 = {owner: 'Enemy', threatLevel: 5};
check(gate.originThreat(near) === '', 'a hostile room next door is not a threat on the origin');
check(gate.roomBlocked(near, opItem('harass', 'W0N4')) === false, 'harass vs the neighbor passes from a quiet origin');

// --- energy floor, governor, readiness unchanged ---
resetWorld();
const lowE = makeRoom('W0N1', {_storedE: 100000});
OPS.forEach((op) => {
    check(gate.roomBlocked(lowE, opItem(op, 'W0N3')) === true, op + ' under the 150k energy floor is blocked');
});
const okE = makeRoom('W0N1', {_storedE: 540000});
STUBS['module.energyGovernor'].discretionarySpendAllowed = function () { return false; };
check(gate.roomBlocked(okE, opItem('harass', 'W0N3')) === true, 'a closed empire governor blocks');
STUBS['module.energyGovernor'].discretionarySpendAllowed = function () { return true; };
okE._offViewTick = 0;
STUBS.hcReadiness.militarySpawnHeld = function () { return true; };
check(gate.roomBlocked(okE, opItem('harass', 'W0N3')) === true, 'militarySpawnHeld blocks');
STUBS.hcReadiness.militarySpawnHeld = function () { return false; };
check(gate.SPAWN_CAP === 1 && gate.canStartSpawn({offensive: true, energy: 540000, threat: '', busy: 1}) === false,
    'SPAWN_CAP still holds one offensive spawn per room');
check(gate.canStartSpawn({offensive: true, energy: 540000, threat: '', busy: 0}) === true, 'free spawn on a quiet room starts');
check(gate.canStartSpawn({offensive: true, energy: 540000, threat: 'under attack', busy: 0}) === false,
    'canStartSpawn respects the threat');
check(gate.roomEligible({defense: true, energy: 0, threat: 'under attack'}) === true, 'defense is never gated');

// --- committed origins: boost hold / forming wave never unassigned ---
resetWorld();
const hc = makeRoom('W0N1', {_storedE: 540000});
const denItem = opItem('roomDenial', 'W0N4');
Memory.targetRooms.W0N4 = {type: 'roomDenial', assignedRoom: 'W0N1'};
Memory._boostHold = {room: 'W0N1', dest: 'W0N4', tick: 154, since: 154, need: {XLHO2: 2000}};
check(gate.committedAttackOrigin(hc, denItem) === true, 'hold + assignedRoom is a committed origin');
hc._storedE = 100000;
hc.memory.dangerousAttack = true;
hc._offViewTick = 0;
check(gate.roomBlocked(hc, denItem) === false, 'a committed hold origin is not unassigned for low energy or threat');
Memory._boostHold = null;
STUBS.militaryBudget.opCounts = function () { return {forming: 2, live: 0}; };
check(gate.committedAttackOrigin(hc, denItem) === true, 'a forming waitFor wave is a committed origin');
check(gate.roomBlocked(hc, denItem) === false, 'roomBlocked is false for a forming wave origin');
STUBS.militaryBudget.opCounts = function () { return {forming: 0, live: 0}; };
Memory._boostHold = {room: 'W0N1', dest: 'W0N8', tick: 154, since: 154, need: {}};
check(gate.committedAttackOrigin(hc, denItem) === false, 'a hold for another dest does not commit this attack');
check(gate.roomBlocked(hc, denItem) === true, 'a foreign hold does not bypass the gate');

// --- an assigned remote op keeps its home and records why it waits ---
resetWorld();
const committed = makeRoom('W0N1', {_storedE: 540000});
Memory.auxiliaryTargets.W0N3 = {type: 'harass', assignedRoom: 'W0N1'};
const hItem = opItem('harass', 'W0N3');
check(gate.committedAttackOrigin(committed, hItem) === true, 'an assigned harass origin is committed');
check(gate.committedAttackOrigin(committed, opItem('remoteDenial', 'W0N3')) === true,
    'an assigned remoteDenial origin is committed');
check(gate.recordShortOpWait(committed, hItem) === '', 'a quiet, funded committed origin has no wait reason');

committed._storedE = 100000;
committed._offViewTick = 0;
check(gate.roomBlocked(committed, hItem) === false, 'a committed harass origin is not unassigned for low energy');
check(/energy/.test(gate.recordShortOpWait(committed, hItem)), 'low energy records a harass wait reason');
check(Memory._spawnWhy && /energy/.test(Memory._spawnWhy.W0N3),
    'the energy wait reason is stamped on Memory._spawnWhy for the dest');

committed._storedE = 540000;
committed.memory.dangerousAttack = true;
committed._offViewTick = 0;
check(gate.roomBlocked(committed, hItem) === false, 'a committed harass origin under attack is not unassigned');
const thWhy = gate.recordShortOpWait(committed, hItem);
check(/threat/.test(thWhy) && /under attack/.test(thWhy), 'active threat records a harass wait reason');
check(/origin wait: .*threat/.test(Memory._spawnWhy.W0N3), 'the threat wait reason is stamped on Memory._spawnWhy');

committed.memory.dangerousAttack = undefined;
committed._offViewTick = 0;
check(gate.recordShortOpWait(committed, hItem) === '', 'the wait clears once the origin is quiet');
committed.ramparts = [{id: 'r0', hits: 1}];
committed._offViewTick = 0;
check(gate.recordShortOpWait(committed, hItem) === '', 'weak ramparts never record a wait');

if (failed) {
    console.error(failed + ' failure(s)');
    process.exit(1);
}
console.log('all tests passed');
