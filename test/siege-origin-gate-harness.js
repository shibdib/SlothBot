/*
 * Offensive-gate rule: a committed wave-ready / _boostHold origin is never
 * blocked (so resolveAssignment will not unassign it), and an attack's own
 * target does not count toward the near-threat rampart band that gates that
 * same attack. The live 10M / 30M / 100M pump targets stay unchanged.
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

// --- dojo-shaped case: dest is the only nearby hostile, hold is set ---
resetWorld();
const home = makeRoom('W0N1');
setDist('W0N1', 'W0N4', 3);
INTEL.W0N4 = {owner: 'Enemy'};
Memory.targetRooms.W0N4 = {type: 'roomDenial', assignedRoom: 'W0N1'};
rampartThreat.refreshRampartThreat(home, 154);
check(rampartThreat.rampartThreatLevel(home, 154) === 0,
    'waller cache stays band 0 when the only nearby hostile is the attack dest');
check(flow.barrierHitsTarget(home, false) === 10000000,
    'waller pump stays on the 10M floor when the dest is excluded from the scan');
check(flow.barrierHitsTarget(home, false, {excludeThreatDests: ['W0N4']}) === 10000000,
    'gate target ignores the attack dest and stays on the 10M floor');
check(rampartThreat.rampartThreatLevelExcluding(home, ['W0N4'], 154) === 0,
    'live gate band is 0 when the only nearby hostile is the attack dest');

const item = denial('W0N4');
const viewOpen = gate.roomView(home, item);
check(viewOpen.rampartTarget === 10000000 && viewOpen.rampartMin === 12000000,
    'roomView for this attack uses the dest-excluded 10M target');
check(gate.roomEligible(viewOpen) === true, '12M ramparts clear the dest-excluded 10M floor');
check(gate.roomBlocked(home, item) === false,
    'uncommitted origin is not blocked once the dest is excluded from the gate band');

// Hold-committed origin stays unblocked even if a *different* hostile would 30M-gate it.
setDist('W0N1', 'W0N2', 2);
INTEL.W0N2 = {owner: 'Other'};
home._offViewTick = 0;
home._offViews = {};
Game.time = 180;
check(rampartThreat.refreshRampartThreat(home, 180) === 1,
    'a third-party hostile still lifts the waller cache to band 1');
check(flow.barrierHitsTarget(home, false) === 30000000,
    'a third-party hostile still lifts the waller pump to 30M');
check(rampartThreat.rampartThreatLevelExcluding(home, ['W0N4'], 180) === 1,
    'a second hostile within 5 rooms still lifts the gate band to 1');
check(gate.roomView(home, item).rampartTarget === 30000000,
    'a third-party hostile still 30M-gates a new (uncommitted) attack');
check(gate.roomBlocked(home, item) === true,
    'uncommitted origin is blocked when another hostile lifts the target above 12M');

Memory._boostHold = {room: 'W0N1', dest: 'W0N4', tick: 154, since: 154, need: {XLHO2: 2000}};
check(gate.committedAttackOrigin(home, item) === true, 'hold + assignedRoom is a committed origin');
check(gate.roomBlocked(home, item) === false,
    'roomBlocked is false for a _boostHold origin, so resolveAssignment will not unassign');

// Forming wave, no hold.
Memory._boostHold = null;
STUBS.militaryBudget.opCounts = function () { return {forming: 2, live: 0}; };
check(gate.committedAttackOrigin(home, item) === true, 'a forming waitFor wave is a committed origin');
check(gate.roomBlocked(home, item) === false,
    'roomBlocked is false for a forming wave-ready origin');

// Hold for a different dest does not commit this attack.
STUBS.militaryBudget.opCounts = function () { return {forming: 0, live: 0}; };
Memory._boostHold = {room: 'W0N1', dest: 'W0N8', tick: 154, since: 154, need: {}};
check(gate.committedAttackOrigin(home, item) === false, 'a hold for another dest does not commit this attack');
check(gate.roomBlocked(home, item) === true, 'a foreign hold does not bypass the gate');

// Energy / governor floors still apply to uncommitted origins.
Memory._boostHold = null;
INTEL = {W0N4: {owner: 'Enemy'}};
home._offViewTick = 0;
home._offViews = {};
home._storedE = 561500;
check(gate.roomBlocked(home, item) === false, 'dest-only threat plus full energy is not blocked');
home._storedE = 100000;
home._offViewTick = 0;
home._offViews = {};
check(gate.roomBlocked(home, item) === true, 'uncommitted origin under the 150k energy floor is still blocked');
Memory._boostHold = {room: 'W0N1', dest: 'W0N4', tick: 154, since: 154, need: {}};
check(gate.roomBlocked(home, item) === false, 'a committed origin is not unassigned for a low energy floor either');

// --- remote ops: a 30M waller pump near an enemy must not gate a 12M home ---
function remoteItem(op, dest) {
    return {role: op === 'harass' ? 'harasser' : 'longbow', operation: op, destination: dest};
}

resetWorld();
const remoteHome = makeRoom('W0N1', {_storedE: 540000});
setDist('W0N1', 'W0N4', 3);
INTEL.W0N4 = {owner: 'Enemy'};
rampartThreat.refreshRampartThreat(remoteHome, 154);
check(flow.barrierHitsTarget(remoteHome, false, {excludeThreatDests: ['W0N3']}) === 30000000,
    'a nearby enemy room lifts the waller pump to 30M for a remote dest');
['harass', 'remoteDenial'].forEach((op) => {
    const ri = remoteItem(op, 'W0N3');
    const v = gate.roomView(remoteHome, ri);
    check(v.rampartTarget === 10000000, op + ' gates ramparts on the 10M floor, not the 30M waller pump');
    check(gate.roomEligible(v) === true, op + ' with 12M ramparts and 540k energy is eligible');
    check(gate.roomBlocked(remoteHome, ri) === false,
        op + ' is not blocked by the waller pump near an enemy room');
});
const siegeItem = {role: 'longbowSquad', operation: 'roomDenial', destination: 'W0N3'};
const strongholdItem = {role: 'longbowSquad', operation: 'stronghold', destination: 'W0N3'};
check(gate.roomView(remoteHome, siegeItem).rampartTarget === 30000000,
    'roomDenial still uses the 30M waller target');
check(gate.roomBlocked(remoteHome, siegeItem) === true,
    'uncommitted roomDenial stays blocked by the 30M target');
check(gate.roomBlocked(remoteHome, strongholdItem) === true,
    'uncommitted stronghold stays blocked by the 30M target');

// --- weak uncommitted origins still do not start work ---
resetWorld();
const weak = makeRoom('W0N1', {ramparts: [{id: 'r0', hits: 5000000}], _storedE: 540000});
check(gate.roomBlocked(weak, remoteItem('harass', 'W0N3')) === true,
    'a harass origin under the 10M floor is still blocked');
check(gate.roomBlocked(weak, remoteItem('remoteDenial', 'W0N3')) === true,
    'a remoteDenial origin under the 10M floor is still blocked');
check(gate.roomBlocked(weak, {role: 'longbowSquad', operation: 'roomDenial', destination: 'W0N3'}) === true,
    'uncommitted roomDenial from a weak room is blocked');

resetWorld();
const lowE = makeRoom('W0N1', {_storedE: 100000});
check(gate.roomBlocked(lowE, {role: 'longbowSquad', operation: 'roomDenial', destination: 'W0N3'}) === true,
    'uncommitted roomDenial from a room at 100k energy is blocked');

// --- an assigned remote op with no hold or wave keeps its home ---
resetWorld();
const committed = makeRoom('W0N1', {_storedE: 540000});
setDist('W0N1', 'W0N4', 3);
INTEL.W0N4 = {owner: 'Enemy'};
Memory.auxiliaryTargets.W0N3 = {type: 'harass', assignedRoom: 'W0N1'};
const hItem = remoteItem('harass', 'W0N3');
check(gate.committedAttackOrigin(committed, hItem) === true,
    'an assigned harass origin with no hold or wave is committed');
check(gate.committedAttackOrigin(committed, remoteItem('remoteDenial', 'W0N3')) === true,
    'an assigned remoteDenial origin with no hold or wave is committed');

committed._storedE = 100000;
committed._offViewTick = 0;
committed._offViews = {};
check(gate.roomEligible(gate.roomView(committed, hItem)) === false,
    'a harass origin under 150k energy is not eligible');
check(gate.roomBlocked(committed, hItem) === false,
    'a committed harass origin is not unassigned for low energy');
const energyWhy = gate.recordShortOpWait(committed, hItem);
check(/energy/.test(energyWhy), 'low energy records a harass wait reason');
check(Memory._spawnWhy && /energy/.test(Memory._spawnWhy.W0N3),
    'the energy wait reason is stamped on Memory._spawnWhy for the dest');

committed._storedE = 540000;
committed.ramparts = [{id: 'r0', hits: 5000000}];
committed._offViewTick = 0;
committed._offViews = {};
check(gate.roomBlocked(committed, hItem) === false,
    'a committed harass origin under the rampart floor is not unassigned');
const rampWhy = gate.recordShortOpWait(committed, hItem);
check(/ramparts/.test(rampWhy), 'weak ramparts record a harass wait reason');

if (failed) {
    console.error(failed + ' failure(s)');
    process.exit(1);
}
console.log('all tests passed');
