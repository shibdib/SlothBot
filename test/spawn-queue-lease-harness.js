/*
 * Queue lease: room queue entries whose producer stopped re-asserting must
 * expire, while re-asserted entries (including blocked waitFor waves) survive.
 * No Screeps VM. Run: node test/spawn-queue-lease-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

// Roles whose generated body is unavailable (missing boosts), like a guard
// wave the room cannot stock.
const BLOCKED_ROLES = new Set(['longbowSquad']);

const stubs = {
    'module.bodyGenerator': class {
        constructor(level, role) {
            this.role = role;
        }
        generateBody() {
            if (BLOCKED_ROLES.has(this.role)) return null;
            return {body: [global.MOVE], info: {}};
        }
    },
    spawnCounts: {
        getCreepCount: () => 0,
        creepExpiringSoon: () => false,
        invalidateCreepCountCache: () => {},
    },
    spawnOperations: {
        // Stubbed here; real once-per-tick routing in spawnOperations.js is
        // covered by test/spawn-global-routing-harness.js.
        collectGlobalOperations: () => ({}),
        considerGlobalEntry: (room, entry) => ({...entry}),
        releaseAssignmentIfStuck: () => {},
        generatedBodyMissingBoosts: () => false,
    },
    spawnFlow: {
        usableEnergyState: () => 0,
    },
    bodyHelpers: {
        roomInSpawnRecovery: (room) => !!(room && room._recovery),
        roomSpawnStarved: () => false,
        roomStorageCanFillSpawns: () => false,
        isRecoverySpawnRole: () => false,
    },
    'prototype.creep': {
        roleNamePrefix: (role) => role,
    },
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

global._ = {
    defaults(obj, defs) {
        for (const k in defs) if (obj[k] === undefined) obj[k] = defs[k];
        return obj;
    },
    size(o) {
        if (!o) return 0;
        return Array.isArray(o) ? o.length : Object.keys(o).length;
    },
    capitalize(s) {
        s = String(s);
        return s.charAt(0).toUpperCase() + s.slice(1);
    },
};
global.PRIORITIES = {
    priority: 1,
    stationaryHarvester: 1,
    hauler: 2,
    adjacentRemoteHarvester: 2.75,
    borderPatrol: 2,
    secondary: 4,
};
global.COMBAT_ROLES = ['attacker', 'longbow', 'longbowSquad'];
global.MOVE = 'move';
global.UNIT_COST = (body) => (body || []).length * 50;
global.Game = {time: 1, cpu: {getUsed: () => 0}, creeps: {}, rooms: {}};
global.Memory = {};
global.CREEP_QUEUES = {global: {}};

const spawnQueue = require(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function makeRoom(name) {
    return {
        name: name,
        level: 8,
        spawns: [],
        energyAvailable: 0,
        energyCapacityAvailable: 0,
        visual: {rect() {}, text() {}},
    };
}

function entryFor(room, role) {
    const q = CREEP_QUEUES[room.name] || {};
    for (const k in q) {
        if (q[k] && q[k].role === role) return q[k];
    }
    return null;
}

function getQueueAt(room, t) {
    Game.time = t;
    return spawnQueue.getQueue(room);
}

// (a) Never re-asserted: gone once older than the lease.
const ghost = makeRoom('E10S10');
Game.time = 1;
spawnQueue.queueCreep(ghost, 3, {role: 'drone', misc: {}, other: {}, numberNeeded: 1});
assert(entryFor(ghost, 'drone') !== null, 'a fresh entry is queued');
getQueueAt(ghost, 201);
assert(entryFor(ghost, 'drone') !== null, 'an entry 200 ticks old still holds its lease');
getQueueAt(ghost, 202);
assert(entryFor(ghost, 'drone') === null,
    'an entry never re-asserted is gone after the lease expires');

// (b) Re-asserted every 12 ticks on the early-return path: survives.
const steady = makeRoom('E11S11');
for (let t = 1; t <= 1000; t += 12) {
    Game.time = t;
    spawnQueue.queueCreepIfNeeded({room: steady, role: 'drone', priority: 3, numberNeeded: 1, misc: {}, other: {}});
    getQueueAt(steady, t);
}
getQueueAt(steady, 1000);
assert(entryFor(steady, 'drone') !== null,
    'an entry re-asserted every 12 ticks survives at t=1000');

// (c) Re-asserted with a better priority: replaced, and survives.
const better = makeRoom('E12S12');
Game.time = 1;
spawnQueue.queueCreep(better, 5, {role: 'drone', misc: {}, other: {}, numberNeeded: 1});
for (let t = 13; t <= 1000; t += 12) {
    Game.time = t;
    spawnQueue.queueCreep(better, 3, {role: 'drone', misc: {}, other: {}, numberNeeded: 1});
    getQueueAt(better, t);
}
getQueueAt(better, 1000);
const betterEntry = entryFor(better, 'drone');
assert(betterEntry !== null, 'a lower-priority re-assert keeps the entry alive');
assert(betterEntry && betterEntry.priority === 3,
    'a lower-priority re-assert replaces the entry with the new priority');

// (d) Blocked waitFor wave the producer keeps re-asserting: survives.
const blocked = makeRoom('E13S13');
for (let t = 1; t <= 1000; t += 12) {
    Game.time = t;
    spawnQueue.queueCreepIfNeeded({
        room: blocked,
        role: 'longbowSquad',
        priority: PRIORITIES.priority,
        numberNeeded: 4,
        destination: 'E39S16',
        operation: 'guard',
        misc: {waitFor: 4, boosts: ['rangedAttack', 'heal', 'move']},
        other: {},
    });
    getQueueAt(blocked, t);
}
getQueueAt(blocked, 1000);
const waveEntry = entryFor(blocked, 'longbowSquad');
assert(waveEntry !== null, 'a re-asserted blocked waitFor wave survives the lease');
assert(waveEntry && waveEntry.spawnBlocked !== undefined,
    'the surviving wave is the blocked one (spawnBlocked stamped)');

// (e) Visual gating: zero room.visual calls when showSpawnQueue is off.
// Tested through getQueue, which calls displayQueue internally, so a
// missing displayQueue export cannot silently skip this test.
{
    let visualCalls = 0;
    const vizRoom = makeRoom('E14S14');
    vizRoom.energyAvailable = 1000;
    vizRoom.energyCapacityAvailable = 10000;
    vizRoom.visual = {rect() { visualCalls++; }, text() { visualCalls++; }};
    Game.time = 2000;
    spawnQueue.queueCreep(vizRoom, 3, {role: 'drone', misc: {}, other: {}, numberNeeded: 1});
    assert(entryFor(vizRoom, 'drone') !== null, 'visual test room has a queued entry');
    Memory.showSpawnQueue = false;
    Game.time = 2001;
    spawnQueue.getQueue(vizRoom);
    assert(visualCalls === 0, 'getQueue makes zero visual calls when showSpawnQueue is off');
    Memory.showSpawnQueue = true;
    Game.time = 2002;
    spawnQueue.getQueue(vizRoom);
    assert(visualCalls > 0, 'getQueue draws when showSpawnQueue is on');
    Memory.showSpawnQueue = false;
}

// In-room homeDefense must hatch before 0-MOVE harvesters. The sort floor of
// 1 used to tie them; two miners ate the pad and a 50-part longbow queued at
// t13 never left the spawn in a 200-tick unsealed-kiter window.
{
    const room = makeRoom('W0N1');
    const homeBow = {
        role: 'longbow', operation: 'homeDefense', destination: 'W0N1',
        priority: PRIORITIES.hauler, military: true,
    };
    const miner = {role: 'stationaryHarvester', priority: PRIORITIES.stationaryHarvester};
    const hauler = {role: 'hauler', priority: PRIORITIES.hauler};
    const neighborBow = {
        role: 'longbow', operation: 'homeDefense', destination: 'W0N2',
        priority: PRIORITIES.borderPatrol, military: true,
    };
    const homeRank = spawnQueue.computeSortPriority(homeBow, room);
    const minerRank = spawnQueue.computeSortPriority(miner, room);
    assert(homeRank < minerRank,
        'in-room homeDefense outranks a stationary harvester, got ' + homeRank + ' vs ' + minerRank);
    assert(homeRank < spawnQueue.computeSortPriority(hauler, room),
        'in-room homeDefense outranks a hauler');
    assert(spawnQueue.computeSortPriority(neighborBow, room) >= minerRank,
        'a neighbor homeDefense does not steal the harvest slot');
    const hatch = (start, parts) => start + 3 * parts;
    const window = 200;
    const queued = 13;
    const kiterDead = 133;
    assert(hatch(queued, 16) < kiterDead,
        'a compact in-room bow queued at t13 hatches before towers finish the kiter');
    assert(hatch(queued, 50) <= window,
        'a first-in-line 50-part longbow hatches inside the 200-tick window');
    assert(hatch(queued + 3 * 15 + 3 * 15, 50) > window,
        'the same body behind two 15-part harvesters misses the window');
}

// Recovery used to skip every operation, so pickQueueItem never saw the
// in-room longbow while reboot harvesters spawned (unsealed-kiter t14–t58).
{
    const room = makeRoom('W0N1');
    room._recovery = true;
    Game.time = 4000;
    spawnQueue.queueCreep(room, 0.5, {
        role: 'longbow', destination: 'W0N1', operation: 'homeDefense',
        misc: {}, other: {}, numberNeeded: 1,
    });
    const q = spawnQueue.getQueue(room);
    const roles = (q || []).map((i) => i && i.role);
    assert(roles.indexOf('longbow') >= 0,
        'spawn recovery still prepares in-room homeDefense, got ' + roles);
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn queue lease harness ok');
