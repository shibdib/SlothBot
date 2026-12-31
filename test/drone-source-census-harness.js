'use strict';
/**
 * Per-tick drone harvest index matches a fresh myCreeps scan for source counts
 * (minus the calling drone) and for stationary harvesters on a source.
 *
 * Run: node test/drone-source-census-harness.js
 */

require('./screeps-resolve');

const path = require('path');
const Module = require('module');
const origRequire = Module.prototype.require;
const stubs = {
    'tools.profiler': {registerClass() {}},
    'module.expansion': {claimSupportLive: () => false},
    bodyHelpers: {
        isCriticalBuildStructureType: () => false,
        roomHasCriticalBuildSites: () => false,
        roomMissingUpgradePad: () => false,
        isSourcePadConstructionSite: () => false,
        droneDefersSourcePadSites: () => false,
        roomBootstrapping: () => false,
        bootstrapDefersStructure: () => false,
    },
    spawnFlow: {
        towerFillFloor: () => 0,
        closestTowerUnder: () => null,
        lowestTowerUnder: () => null,
        TOWER_FILL_URGENT: 500,
    },
    hcAuxiliaryOps: {rebuildIsSafe: () => true, rebuildWaitForGuard: () => false},
};
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global.Game = {time: 10};
global.MOVE = 'move';
global.WORK = 'work';
global.OK = 0;
global.ERR_NOT_IN_RANGE = -9;
global.ERR_NOT_ENOUGH_RESOURCES = -6;
global.STRUCTURE_SPAWN = 'spawn';
global.STRUCTURE_TOWER = 'tower';
global.STRUCTURE_WALL = 'constructedWall';
global.STRUCTURE_RAMPART = 'rampart';
global.ICONS = {castle: 'C'};
global.INTEL = {};
global.MY_USERNAME = 'Me';
global.CONTROLLER_DOWNGRADE = {8: 200000};

const RoleDrone = require(path.join(__dirname, '..', 'default', 'roles', 'role.drone.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function naiveCounts(room, exceptId) {
    const counts = {};
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || c.id === exceptId || c.spawning || !c.memory) continue;
        if (c.memory.role !== 'drone' || !c.memory.source) continue;
        counts[c.memory.source] = (counts[c.memory.source] || 0) + 1;
    }
    return counts;
}

function naiveStationary(room, source) {
    const creeps = room.myCreeps || [];
    for (let i = 0; i < creeps.length; i++) {
        const c = creeps[i];
        if (!c || !c.memory || c.memory.role !== 'stationaryHarvester') continue;
        const assigned = (c.memory.other && c.memory.other.source) || c.memory.source;
        if (assigned !== source.id) continue;
        if (c.memory.onContainer || c.pos.isNearTo(source)) return true;
        if (!c.hasActiveBodyparts(MOVE)) return true;
    }
    return false;
}

function sameMap(a, b) {
    const keys = {};
    for (const k in a) keys[k] = true;
    for (const k in b) keys[k] = true;
    for (const k in keys) {
        if ((a[k] || 0) !== (b[k] || 0)) return false;
    }
    return true;
}

function src(id, x, y) {
    return {id: id, energy: 3000, pos: {x: x, y: y}};
}

function nearPos(x, y) {
    return {
        x: x, y: y,
        isNearTo(s) {
            return Math.max(Math.abs(this.x - s.pos.x), Math.abs(this.y - s.pos.y)) <= 1;
        },
        getRangeTo(s) {
            return Math.max(Math.abs(this.x - s.pos.x), Math.abs(this.y - s.pos.y));
        },
    };
}

const sA = src('sa', 10, 10);
const sB = src('sb', 40, 10);
const room = {
    name: 'W1N1',
    sources: [sA, sB],
    myCreeps: [
        {id: 'd1', spawning: false, memory: {role: 'drone', source: 'sa'}, pos: nearPos(12, 10),
            hasActiveBodyparts: () => true},
        {id: 'd2', spawning: false, memory: {role: 'drone', source: 'sa'}, pos: nearPos(30, 10),
            hasActiveBodyparts: () => true},
        {id: 'd3', spawning: false, memory: {role: 'drone', source: 'sb'}, pos: nearPos(40, 12),
            hasActiveBodyparts: () => true},
        {id: 'h1', spawning: false, memory: {role: 'stationaryHarvester', other: {source: 'sb'}, onContainer: true},
            pos: nearPos(40, 10), hasActiveBodyparts: (p) => p !== MOVE},
        {id: 'h2', spawning: false, memory: {role: 'stationaryHarvester', source: 'sa'},
            pos: nearPos(10, 10), hasActiveBodyparts: () => true},
        {id: 'h3', spawning: false, memory: {role: 'stationaryHarvester', other: {source: 'sa'}},
            pos: nearPos(25, 25), hasActiveBodyparts: (p) => p !== MOVE},
    ],
};

const cached = RoleDrone.droneSourceCounts(room, 'd1');
const naive = naiveCounts(room, 'd1');
assert(sameMap(cached, naive), 'counts excluding d1 match naive, cached=' + JSON.stringify(cached)
    + ' naive=' + JSON.stringify(naive));
assert(cached.sa === 1 && cached.sb === 1, 'd1 is not counted on sa');

assert(RoleDrone.sourceHasStationaryHarvester(room, sA) === naiveStationary(room, sA),
    'sA stationary matches naive');
assert(RoleDrone.sourceHasStationaryHarvester(room, sB) === naiveStationary(room, sB),
    'sB stationary matches naive');
assert(RoleDrone.sourceHasStationaryHarvester(room, sA) === true, 'h2 on sa pad counts');
assert(RoleDrone.sourceHasStationaryHarvester(room, sB) === true, 'h1 onContainer on sb counts');

const again = RoleDrone.droneSourceCounts(room, 'd2');
assert(sameMap(again, naiveCounts(room, 'd2')), 'same-tick counts excluding d2 still match');
assert(room._droneHarvestTick === Game.time, 'index is reused this tick');

Game.time += 1;
room.myCreeps[1].memory.source = 'sb';
const next = RoleDrone.droneSourceCounts(room, 'd1');
assert(sameMap(next, naiveCounts(room, 'd1')), 'next tick recounts after a reassignment');
assert(RoleDrone.sourceHasStationaryHarvester(room, sA) === naiveStationary(room, sA),
    'next tick stationary still matches');

// Same-tick assignment: a drone that picks a source is seen by the drones after it.
{
    const sC = src('sc', 25, 40);
    const r2 = {
        name: 'W2N2',
        sources: [sA, sC],
        myCreeps: [
            {id: 'e1', spawning: false, memory: {role: 'drone'}, pos: nearPos(5, 5), hasActiveBodyparts: () => true},
            {id: 'e2', spawning: false, memory: {role: 'drone', source: 'sa'}, pos: nearPos(5, 6), hasActiveBodyparts: () => true},
            {id: 'e3', spawning: false, memory: {role: 'drone'}, pos: nearPos(5, 7), hasActiveBodyparts: () => true},
        ],
    };
    Game.time += 1;
    assert(sameMap(RoleDrone.droneSourceCounts(r2, 'e1'), naiveCounts(r2, 'e1')), 'r2 baseline matches naive');
    // e1 (no source) picks sc, e2 moves sa -> sc, in the same tick.
    RoleDrone.noteDroneAssigned(r2, r2.myCreeps[0], 'sc');
    r2.myCreeps[0].memory.source = 'sc';
    RoleDrone.noteDroneAssigned(r2, r2.myCreeps[1], 'sc');
    r2.myCreeps[1].memory.source = 'sc';
    const seen = RoleDrone.droneSourceCounts(r2, 'e3');
    assert(sameMap(seen, naiveCounts(r2, 'e3')), 'later drone sees same-tick assignments, got ' + JSON.stringify(seen)
        + ' naive=' + JSON.stringify(naiveCounts(r2, 'e3')));
    assert(seen.sc === 2 && !seen.sa, 'sc has both reassigned drones, sa is empty');
    // excluding a drone that was assigned this tick uses its new source
    assert(sameMap(RoleDrone.droneSourceCounts(r2, 'e1'), naiveCounts(r2, 'e1')),
        'exclude of a same-tick assigned drone uses the new source');
    // clearing a source
    RoleDrone.noteDroneAssigned(r2, r2.myCreeps[1], undefined);
    r2.myCreeps[1].memory.source = undefined;
    assert(sameMap(RoleDrone.droneSourceCounts(r2, 'e3'), naiveCounts(r2, 'e3')), 'cleared assignment is removed from counts');
    // a stale-tick index is not patched
    Game.time += 1;
    RoleDrone.noteDroneAssigned(r2, r2.myCreeps[2], 'sa');
    r2.myCreeps[2].memory.source = 'sa';
    assert(sameMap(RoleDrone.droneSourceCounts(r2, 'e1'), naiveCounts(r2, 'e1')), 'next tick rebuilds from memory');
}
// Per-room per-tick census: every helper shares one myCreeps walk.
{
    let walks = 0;
    const sC1 = src('ca', 10, 10);
    const sC2 = src('cb', 40, 10);
    const mkDrone = (id, spawning) => ({
        id: id, spawning: !!spawning, memory: {role: 'drone'}, pos: nearPos(5, 5),
        hasActiveBodyparts: () => true,
    });
    const list = [mkDrone('k1'), mkDrone('k2'), mkDrone('k3'), mkDrone('k4', true)];
    const r3 = {
        name: 'W3N3',
        sources: [sC1, sC2],
        controller: {my: true, level: 3},
        spawns: [{pos: {x: 25, y: 25}}],
        constructionSites: [],
        energyAvailable: 100,
        energyCapacityAvailable: 550,
        memory: {},
    };
    Object.defineProperty(r3, 'myCreeps', {get() { walks++; return list; }});

    global.SPAWN_ENERGY_CAPACITY = global.SPAWN_ENERGY_CAPACITY || 300;
    Game.time += 1;
    // Prime the harvest index so only the census walk is counted below.
    RoleDrone.droneSourceCounts(r3, 'k1');
    walks = 0;

    let sitters;
    let feeders;
    for (let pass = 0; pass < 2; pass++) {
        // Two drones' worth of helper calls in the same tick.
        assert(RoleDrone.hasLiveHauler(r3) === false, 'no hauler yet');
        assert(RoleDrone.countRoomDrones(r3) === 4, 'drone count includes the spawning drone');
        assert(RoleDrone.hasDedicatedUpgrader(r3) === false, 'no dedicated upgrader');
        sitters = RoleDrone.assignHarvestSitters(r3);
        feeders = RoleDrone.pickSpawnFeeders(r3, sitters, undefined, true);
        assert(RoleDrone.rcl1PraiseReady(r3) === false, 'level 3 is not rcl1 praise');
        RoleDrone.pickRcl2PraiseDrone(r3, true, sitters);
    }
    assert(walks === 1, 'helpers share one myCreeps walk per tick, walks=' + walks);
    assert(Object.keys(sitters).length === 1, 'one harvest sitter for three live drones');
    assert(Object.keys(feeders).length === 1, 'one spawn feeder while the bank is short');
    const sitterIds = Object.keys(sitters);
    assert(!feeders[sitterIds[0]], 'a sitter is not also a feeder');
    assert(!feeders.k4 && !sitters.k4, 'a spawning drone is neither sitter nor feeder');

    // New tick recomputes: a hauler present at the start of the tick is seen,
    // and with one live the spawn feeders stand down.
    Game.time += 1;
    list.push({id: 'hz', spawning: false, memory: {role: 'hauler'}, pos: nearPos(6, 6),
        hasActiveBodyparts: () => true});
    walks = 0;
    assert(RoleDrone.hasLiveHauler(r3) === true, 'new tick sees the hauler');
    assert(walks === 1, 'new tick walks myCreeps once, walks=' + walks);
    assert(Object.keys(RoleDrone.pickSpawnFeeders(r3, {}, undefined, true)).length === 0,
        'no feeders once a hauler is live');
    RoleDrone.hasLiveHauler(r3);
    RoleDrone.countRoomDrones(r3);
    assert(walks === 1, 'later calls in the new tick reuse the census, walks=' + walks);

    // A spawning hauler does not count.
    Game.time += 1;
    list[list.length - 1].spawning = true;
    assert(RoleDrone.hasLiveHauler(r3) === false, 'a spawning hauler is not live');

    // Dedicated upgrader: needs a pad or link, >=5 WORK, and energy.
    Game.time += 1;
    global.RESOURCE_ENERGY = 'energy';
    global.resolveControllerContainer = () => ({store: {energy: 100}});
    list.push({id: 'u1', spawning: false, memory: {role: 'upgrader'}, store: {energy: 0},
        pos: nearPos(7, 7), getActiveBodyparts: () => 5, hasActiveBodyparts: () => true});
    assert(RoleDrone.hasDedicatedUpgrader(r3) === true, 'fed 5-WORK upgrader on a pad is dedicated');
    Game.time += 1;
    list[list.length - 1].getActiveBodyparts = () => 4;
    assert(RoleDrone.hasDedicatedUpgrader(r3) === false, 'a 4-WORK upgrader is not dedicated');
    delete global.resolveControllerContainer;
}

if (failed) {
    console.error('drone-source-census-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('drone-source-census-harness: all assertions passed');
