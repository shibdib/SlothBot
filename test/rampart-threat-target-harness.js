/*
 * RCL8 rampart threat target. Covers the threat band cache, the threat floor in
 * barrierHitsTarget, and the waller counts in resolveWallerNeed.
 * No Screeps VM. Run: node test/rampart-threat-target-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
const THREAT_DECAY = path.join(ROOT, 'default/modules/module.threatDecay.js');
const RAMPART_THREAT = path.join(ROOT, 'default/modules/module.rampartThreat.js');
const BREACH_EVAC = path.join(ROOT, 'default/modules/module.breachEvac.js');
const SPAWN_FLOW = path.join(ROOT, 'default/modules/spawning/spawnFlow.js');
const SPAWN_ESSENTIAL = path.join(ROOT, 'default/modules/spawning/spawnEssential.js');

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
    termKeep: {warehouseAmount: function () { return 0; }},
    'module.homeDefense': {},
};

Module.prototype.require = function (id) {
    if (id === 'spawnFlow') return origRequire.call(this, SPAWN_FLOW);
    if (id === 'module.rampartThreat') return origRequire.call(this, RAMPART_THREAT);
    if (id === 'module.threatDecay') return origRequire.call(this, THREAT_DECAY);
    if (id === 'module.breachEvac') return origRequire.call(this, BREACH_EVAC);
    if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
    return origRequire.apply(this, arguments);
};

const DIST = Object.create(null);
let distCalls = 0;

function setDist(a, b, d) {
    DIST[a + '|' + b] = d;
    DIST[b + '|' + a] = d;
}

global.Game = {
    time: 1000,
    map: {
        getRoomLinearDistance(a, b) {
            distCalls++;
            const d = DIST[a + '|' + b];
            return d === undefined ? 99 : d;
        },
    },
};
global.MY_USERNAME = 'Bob';
global.FRIENDLIES = ['Ally'];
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
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.CLAIM = 'claim';
global.STRUCTURE_RAMPART = 'rampart';
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';

const flow = require(SPAWN_FLOW);
const rampartThreat = require(RAMPART_THREAT);
const essential = require(SPAWN_ESSENTIAL);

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
    const base = {
        name,
        controller: {my: true, level: 8, safeMode: 0},
        level: 8,
        towers: [{}],
        // roomAllowsBunkerPerimeter needs a built spawn and a hub. Without the real
        // Screeps constants that check threw (STRUCTURE_SPAWN undefined) and the
        // caller's fallback only looked at RCL and towers; with them it runs for real.
        spawns: [{}],
        hub: {x: 25, y: 25},
        hostileCreeps: [],
        ramparts: [],
        barriers: [],
        memory: {},
        _spawnEnergyState: 2,
        _usableEnergyTick: Game.time,
        _usableEnergyState: 2,
        _stockEnergyTick: Game.time,
        _stockEnergy: 0,
        _rawEnergyTick: Game.time,
        _rawEnergy: 0,
        _barrierReserveTick: Game.time,
        _barrierReserve: 0,
    };
    return Object.assign(base, over || {});
}

function ramparts(hitsList) {
    return hitsList.map((hits, i) => ({
        id: 'r' + i,
        hits,
        hitsMax: 300000000,
        structureType: 'rampart',
        pos: {x: i + 1, y: 1},
    }));
}

// (a) peaceful inland RCL8 stays on the 10M baseline
Game.time = 1000;
const peaceful = makeRoom('E1N1', {ramparts: ramparts([12000000])});
check(rampartThreat.refreshRampartThreat(peaceful) === 0, 'peaceful RCL8 has no threat band');
check(flow.barrierHitsTarget(peaceful, false) === 10000000, 'peaceful RCL8 targets the 10M baseline');

const surplusPeace = makeRoom('E1N2', {
    _spawnEnergyState: 3, _usableEnergyState: 3, _stockEnergy: 1000000,
});
check(flow.barrierHitsTarget(surplusPeace, false) === 20000000,
    'peaceful RCL8 with surplus keeps the stock table (20M) when it is higher');

// (b) hostile player room at linear distance 5 -> 30M band
Game.time = 1000;
setDist('E2N1', 'E7N1', 5);
INTEL.E7N1 = {owner: 'Raider', threatLevel: 0};
const near5 = makeRoom('E2N1', {ramparts: ramparts([12000000])});
check(rampartThreat.refreshRampartThreat(near5) === 1, 'hostile player at distance 5 gives band 1');
check(flow.barrierHitsTarget(near5, false) === 30000000, 'band 1 targets 30M');

// (c) hostile player room at linear distance 6 -> not the 30M band
Game.time = 1000;
setDist('E3N1', 'E9N1', 6);
INTEL.E9N1 = {owner: 'Raider', threatLevel: 0};
const near6 = makeRoom('E3N1');
check(rampartThreat.refreshRampartThreat(near6) === 0, 'hostile player at distance 6 does not set band 1');
check(flow.barrierHitsTarget(near6, false) === 10000000, 'distance 6 keeps the 10M baseline');

// (d) frontline -> 100M
Game.time = 1000;
INTEL.E4N1 = {owner: null, threatLevel: 3};
const frontThreat = makeRoom('E4N1');
check(rampartThreat.refreshRampartThreat(frontThreat) === 2, 'player threat on this room gives frontline');
check(flow.barrierHitsTarget(frontThreat, false) === 100000000, 'frontline targets 100M');

setDist('E5N1', 'E5N2', 1);
INTEL.E5N2 = {owner: 'Raider', threatLevel: 0};
const frontBorder = makeRoom('E5N1');
check(rampartThreat.refreshRampartThreat(frontBorder) === 2, 'hostile player in an exit-adjacent room gives frontline');
check(flow.barrierHitsTarget(frontBorder, false) === 100000000, 'hostile border targets 100M');

// (e) quiet period decays the band back toward 10M
Game.time = 1000;
setDist('E6N1', 'E6N2', 5);
INTEL.E6N2 = {owner: 'Raider', threatLevel: 0};
const decayNear = makeRoom('E6N1');
check(rampartThreat.refreshRampartThreat(decayNear) === 1, 'decay case starts at band 1');
delete INTEL.E6N2;
Game.time = 2100;
check(rampartThreat.rampartThreatLevel(decayNear) === 0, 'band 1 decays to 0 after the quiet window');
check(flow.barrierHitsTarget(decayNear, false) === 10000000, 'decayed band returns the 10M target');

Game.time = 1000;
INTEL.E6N3 = {owner: null, threatLevel: 3};
const decayFront = makeRoom('E6N3');
check(rampartThreat.refreshRampartThreat(decayFront) === 2, 'decay case starts at frontline');
INTEL.E6N3.threatLevel = 0;
Game.time = 1600;
check(rampartThreat.rampartThreatLevel(decayFront) === 1, 'frontline falls to band 1 after the front window');
check(flow.barrierHitsTarget(decayFront, false) === 30000000, 'falling frontline targets 30M');
Game.time = 2100;
check(rampartThreat.rampartThreatLevel(decayFront) === 0, 'frontline reaches 0 after the quiet window');
check(flow.barrierHitsTarget(decayFront, false) === 10000000, 'fully decayed frontline returns 10M');

// cadence: the INTEL walk runs on refresh only, never inside barrierHitsTarget
Game.time = 3000;
setDist('E8N1', 'E8N2', 2);
INTEL.E8N2 = {owner: 'Raider', threatLevel: 0};
const cadence = makeRoom('E8N1');
const beforeRefresh = distCalls;
check(rampartThreat.refreshRampartThreat(cadence) === 1, 'cadence room starts at band 1');
const afterRefresh = distCalls;
check(afterRefresh > beforeRefresh, 'a refresh walks INTEL');
Game.time = 3001;
rampartThreat.refreshRampartThreat(cadence);
check(distCalls === afterRefresh, 'a refresh inside the cadence window does not walk INTEL');
for (let i = 0; i < 3; i++) flow.barrierHitsTarget(cadence, false);
check(distCalls === afterRefresh, 'barrierHitsTarget reads the cache and does not walk INTEL');
Game.time = 3001;
check(flow.barrierHitsTarget(cadence, false) === 30000000, 'cached band 1 still targets 30M between refreshes');

// (f) below the frontline target: today's full count plus one frontline extra
Game.time = 4000;
setDist('E7N1', 'E7N2', 1);
INTEL.E7N2 = {owner: 'Raider', threatLevel: 0};
const frontWaller = makeRoom('E7N1', {ramparts: ramparts([20000000])});
const frontRes = essential.resolveWallerNeed(frontWaller, 0, 0);
check(frontRes.wallerCount === 2, 'frontline under 100M gets today\'s count plus one (2)');

const peaceWaller = makeRoom('E7N3', {ramparts: ramparts([20000000])});
const peaceRes = essential.resolveWallerNeed(peaceWaller, 0, 0);
check(peaceRes.wallerCount === 1, 'peaceful room above 10M keeps the single pumping waller');

// (g) above target with a surplus: one waller, never 0
Game.time = 5000;
const surplusSealed = makeRoom('E9N1', {
    _spawnEnergyState: 3, _usableEnergyState: 3, _stockEnergy: 1000000,
    ramparts: ramparts([25000000]),
});
const surplusRes = essential.resolveWallerNeed(surplusSealed, 0, 0);
check(surplusRes.wallerCount === 1, 'above target with surplus keeps exactly 1 pumping waller');

const surplusBare = makeRoom('E9N2', {
    _spawnEnergyState: 3, _usableEnergyState: 3, _stockEnergy: 1000000,
    ramparts: ramparts([25000000]), towers: [],
});
const bareRes = essential.resolveWallerNeed(surplusBare, 0, 0);
check(bareRes.wallerCount >= 1, 'above target with surplus is not 0 on the no-seal path');

// (h) a nuke plan still wins
Game.time = 6000;
const nukeRoom = makeRoom('E10N1', {
    memory: {nuke: 2000},
    ramparts: [{id: 'n', hits: 10000000, hitsMax: 300000000, structureType: 'rampart', pos: {x: 10, y: 10}}],
});
flow.noteNukeRepair(nukeRoom, [{pos: {x: 10, y: 10}, timeToLand: 2000}]);
const nukeRes = essential.resolveWallerNeed(nukeRoom, 0, 0);
check(nukeRes.wallerCount >= 3, 'nuke plan still asks for its wallers');
check(nukeRes.nukeBand === 'soon', 'nuke plan keeps its spawn band');

// (i) staged rebuild: no wallers while the layout moves (the old seal's barriers
// are not worth repairing), except a nuke plan, and a hostile lifts the guard
Game.time = 7000;
const rbRamparts = ramparts([20000000]);
const rbRoom = makeRoom('E11N1', {memory: {rebuild: {on: 1, mode: 'dynamic'}}, ramparts: rbRamparts});
const rbRes = essential.resolveWallerNeed(rbRoom, 0, 0);
check(rbRes.wallerCount === 0, 'rebuild on: no wallers (got ' + rbRes.wallerCount + ')');
check(rbRes.urgentWalls === false && rbRes.pumping === false, 'rebuild on: no urgent or pumping walls');
check(essential.rebuildWithoutWallers(rbRoom) === true, 'rebuildWithoutWallers is true while the rebuild runs');
const rbSites = essential.resolveWallerNeed(rbRoom, 5, 0);
check(rbSites.wallerCount === 0, 'rebuild on: barrier sites do not call for wallers either');

const rbFront = makeRoom('E11N2', {memory: {rebuild: {on: 1}}, ramparts: ramparts([20000000])});
setDist('E11N2', 'E11N3', 1);
INTEL.E11N3 = {owner: 'Raider', threatLevel: 0};
check(essential.resolveWallerNeed(rbFront, 0, 0).wallerCount === 0, 'a frontline room waits too (no frontline extra)');

const rbHostile = makeRoom('E11N4', {memory: {rebuild: {on: 1}}, hostileCreeps: [{id: 'h1', hasActiveBodyparts: () => true, owner: {username: 'Raider'}, body: [], pos: {x: 5, y: 5}}], ramparts: ramparts([20000000])});
check(essential.rebuildWithoutWallers(rbHostile) === false, 'a hostile in the room lifts the guard');
check(essential.resolveWallerNeed(rbHostile, 0, 0).wallerCount >= 1, 'with a hostile the wallers come back');

const rbDone = makeRoom('E11N5', {memory: {rebuild: {on: 0}}, ramparts: ramparts([20000000])});
check(essential.rebuildWithoutWallers(rbDone) === false, 'rebuild over: guard off');
check(essential.resolveWallerNeed(rbDone, 0, 0).wallerCount >= 1, 'rebuild over: wallers as before');

const rbNuke = makeRoom('E11N6', {
    memory: {nuke: 2000, rebuild: {on: 1}},
    ramparts: [{id: 'n', hits: 10000000, hitsMax: 300000000, structureType: 'rampart', pos: {x: 10, y: 10}}],
});
flow.noteNukeRepair(rbNuke, [{pos: {x: 10, y: 10}, timeToLand: 2000}]);
const rbNukeRes = essential.resolveWallerNeed(rbNuke, 0, 0);
check(rbNukeRes.wallerCount >= 3, 'rebuild on: the nuke plan keeps its wallers (got ' + rbNukeRes.wallerCount + ')');
check(rbNukeRes.nukeBand === 'soon', 'rebuild on: nuke plan keeps its spawn band');
if (failed) {
    console.error(failed + ' failed');
    console.error('rampart-threat-target-harness: FAIL');
    process.exit(1);
}
console.log('rampart-threat-target-harness: PASS');
process.exit(0);
