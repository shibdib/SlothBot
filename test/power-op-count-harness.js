/*
 * Power-bank relay: a planned team of n attackers / 2n healers never asks for
 * more than 2x that crew, replacements are 1-for-1 inside lead time, queued and
 * pending bodies count, and haulers stay late. No Screeps VM.
 * Run: node test/power-op-count-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;

const stubs = {
    'module.bodyGenerator': class {
        generateBody() {
            return {body: ['move'], info: {}};
        }
    },
    hcCombatAdapt: {
        launchPull: () => 0,
        decayLevel: (level) => ({level: level}),
    },
    spawnOperations: {
        // Stubbed here; real once-per-tick routing in spawnOperations.js is
        // covered by test/spawn-global-routing-harness.js.
        collectGlobalOperations: () => ({}),
        considerGlobalEntry: (room, entry) => ({...entry}),
        releaseAssignmentIfStuck: () => {},
        generatedBodyMissingBoosts: () => false,
    },
    spawnFlow: {usableEnergyState: () => 0},
    bodyHelpers: {
        roomInSpawnRecovery: () => false,
        roomSpawnStarved: () => false,
        roomStorageCanFillSpawns: () => false,
        isRecoverySpawnRole: () => false,
    },
    'prototype.creep': {roleNamePrefix: (role) => role},
};

Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

const HOME = 'E40S20';
const DEST = 'E46S20';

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
global.PRIORITIES = {priority: 1, hauler: 2, secondary: 4};
global.COMBAT_ROLES = [];
global.MAX_LEVEL = 8;
global.findClosestOwnedRoom = () => HOME;
global.Memory = {};
global.CREEP_QUEUES = {global: {}};
global.Game = {
    time: 100,
    creeps: {},
    rooms: {},
    map: {getRoomLinearDistance: (a, b) => (a === b ? 0 : 6)},
    cpu: {getUsed: () => 0},
};

const spawnCounts = require(path.join(ROOT, 'default/modules/spawning/spawnCounts.js'));
stubs.spawnCounts = spawnCounts;
const spawnQueue = require(path.join(ROOT, 'default/modules/spawning/spawnQueue.js'));
const powerPlan = require(path.join(ROOT, 'default/modules/powerPlan.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

let tick = 100;
let seq = 0;

function begin() {
    tick += 10;
    Game.time = tick;
    Game.creeps = {};
    global.CREEP_QUEUES = {global: {}};
    spawnCounts.invalidateCreepCountCache();
}

function addLive(role, count, ttl, len) {
    for (let i = 0; i < count; i++) {
        const name = role + '_' + (seq++);
        Game.creeps[name] = {
            name: name,
            my: true,
            spawning: false,
            memory: {role: role, destination: DEST, colony: HOME, operation: 'power'},
            body: new Array(len),
            room: {name: DEST},
            ticksToLive: ttl,
        };
    }
    spawnCounts.invalidateCreepCountCache();
}

function ask(role, n) {
    return spawnQueue.queueCreepIfNeeded({
        role: role,
        numberNeeded: n,
        destination: DEST,
        closestRoom: true,
        operation: 'power',
        priority: 3,
    });
}

function queuedFor(role) {
    let n = 0;
    for (const roomName in CREEP_QUEUES) {
        const cache = CREEP_QUEUES[roomName];
        for (const key in cache) {
            const e = cache[key];
            if (e && e.role === role && e.destination === DEST) n++;
        }
    }
    return n;
}

function live(role) {
    return spawnCounts.getCreepCount(undefined, role, DEST, 'power');
}

// Simulate the spawner accepting every queued body of this role this tick.
function spawnQueued(role, len) {
    let spawned = 0;
    for (const roomName in CREEP_QUEUES) {
        const cache = CREEP_QUEUES[roomName];
        for (const key in cache) {
            const e = cache[key];
            if (!e || e.role !== role || e.destination !== DEST) continue;
            delete cache[key];
            spawnCounts.notePendingSpawn(role + '_pend' + (seq++),
                {role: role, destination: DEST, colony: HOME, operation: 'power'},
                new Array(len), HOME);
            spawned++;
        }
    }
    return spawned;
}

// (1) Plan and spawn use the same overlap model.
{
    const opts = {
        hits: 2000000, ticksLeft: 4500, linear: 6, dpsEach: 750, space: 3,
        creepLife: 1500, spawnTicks: 250, travelPerRoom: 50, exitHop: 1,
        minOnSite: 400, maxAttackers: 3,
    };
    assert(powerPlan.powerCalendarTicks(opts, 1) === 3921, 'overlap calendar for n=1 is 3921');
    assert(powerPlan.planPowerAttackers(opts) === 1, 'a 6-room 2M bank plans one attacker');
    const lead = spawnCounts.replacementLeadTime('powerAttacker', 50, HOME, DEST);
    assert(lead === 520, 'attacker lead is spawn 150 + travel 350 + overlap 20, got ' + lead);
    assert(lead - (150 + 350) <= 40, 'on-site overlap stays small');
    assert(spawnCounts.replacementLeadTime('powerHealer', 40, HOME, DEST) === 490, 'healer lead is 120 + 350 + 20');
}

// (2) creepExpiringSoon follows that lead.
{
    begin();
    addLive('powerAttacker', 1, 500, 50);
    assert(spawnCounts.creepExpiringSoon(undefined, 'powerAttacker', DEST, 'power') === true,
        'an attacker at 500 ttl is inside its 520 lead');
    begin();
    addLive('powerAttacker', 1, 600, 50);
    assert(spawnCounts.creepExpiringSoon(undefined, 'powerAttacker', DEST, 'power') === false,
        'an attacker at 600 ttl is not expiring');
}

// (3) Empty destination queues the planned crew once.
{
    begin();
    assert(ask('powerAttacker', 1) === true, 'a destination with no attacker queues one');
    assert(queuedFor('powerAttacker') === 1, 'one entry is queued');
    ask('powerAttacker', 1);
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 1, 'repeat asks do not stack entries');
}

// (4) A healthy planned crew asks for nothing.
{
    begin();
    addLive('powerAttacker', 1, 1400, 50);
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 0, 'n live bodies with plenty of ttl queue nothing');
}

// (5) Replacement is 1-for-1 and stops once it is pending.
{
    begin();
    addLive('powerAttacker', 1, 400, 50);
    assert(ask('powerAttacker', 1) === true, 'an expiring attacker queues its replacement');
    assert(queuedFor('powerAttacker') === 1, 'exactly one replacement is queued');
    assert(spawnQueued('powerAttacker', 50) === 1, 'the replacement spawns');
    assert(live('powerAttacker') === 2, 'live + pending is n+1');
    for (let i = 0; i < 5; i++) ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 0, 'no second replacement once the first is pending');
    assert(live('powerAttacker') === 2, 'the crew stays at n + one replacement');
}

// (6) A full wave of expiring attackers is replaced up to 2n, never more.
{
    begin();
    addLive('powerAttacker', 3, 300, 50);
    let maxLive = live('powerAttacker');
    for (let i = 0; i < 20; i++) {
        ask('powerAttacker', 3);
        if (!spawnQueued('powerAttacker', 50)) break;
        maxLive = Math.max(maxLive, live('powerAttacker'));
    }
    assert(live('powerAttacker') === 6, 'three expiring attackers get three replacements, got ' + live('powerAttacker'));
    assert(maxLive <= 6, 'attackers never exceed 2n');
}

// (7) Healers: 2n planned, 4n cap.
{
    begin();
    addLive('powerHealer', 2, 300, 40);
    for (let i = 0; i < 20; i++) {
        ask('powerHealer', 2);
        if (!spawnQueued('powerHealer', 40)) break;
        assert(live('powerHealer') <= 4, 'healers never exceed 2x the planned pair');
    }
    assert(live('powerHealer') === 4, 'two expiring healers get two replacements');
}

// (8) Already past 2n with everything expiring: nothing more is queued.
{
    begin();
    addLive('powerAttacker', 2, 300, 50);
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 0, 'at 2n bodies no further body is queued');
}

// (9) A queued replacement is dropped once a fresh body covers the plan.
{
    begin();
    addLive('powerAttacker', 1, 400, 50);
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 1, 'replacement queued');
    addLive('powerAttacker', 1, 1400, 50);
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 0, 'a fresh body covering the plan clears the stale queue entry');
}

// (10) Queued bodies count toward the cap.
{
    begin();
    addLive('powerAttacker', 1, 300, 50);
    CREEP_QUEUES.global.dupA = {role: 'powerAttacker', destination: DEST, operation: 'power'};
    CREEP_QUEUES.global.dupB = {role: 'powerAttacker', destination: DEST, operation: 'power'};
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 0, 'live + queued above 2n clears the extras');
}

// (11) Haulers stay late and use the general path.
{
    assert(powerPlan.haulersDue(2000000, 750, 600) === false, 'haulers wait while the bank is full');
    assert(powerPlan.haulersDue(450000, 750, 600) === true, 'haulers leave when the bank dies inside the walk');
    begin();
    ask('powerHauler', 2);
    assert(queuedFor('powerHauler') === 1, 'haulers queue through the general path');
    begin();
    addLive('powerHauler', 2, 1400, 20);
    ask('powerHauler', 2);
    assert(queuedFor('powerHauler') === 0, 'a full hauler set queues nothing');
}

// (12) Visual gating: queueing still works and no HUD draws when off.
// Tested through getQueue, which calls displayQueue internally, so a
// missing displayQueue export cannot silently skip this test.
{
    begin();
    if (!global.UNIT_COST) global.UNIT_COST = (body) => (body || []).length * 50;
    let visualCalls = 0;
    const room = {
        name: HOME,
        level: 8,
        controller: {level: 8, my: true},
        memory: {},
        spawns: [],
        energyAvailable: 1000,
        energyCapacityAvailable: 10000,
        find: () => [],
        visual: {rect() { visualCalls++; }, text() { visualCalls++; }},
    };
    Game.rooms[HOME] = room;
    spawnQueue.queueCreep(room, 3, {role: 'drone', misc: {}, other: {}, numberNeeded: 1});
    assert(CREEP_QUEUES[HOME] && Object.keys(CREEP_QUEUES[HOME]).length > 0,
        'visual test room has a queued entry');
    Memory.showSpawnQueue = false;
    Game.time += 1;
    spawnCounts.invalidateCreepCountCache();
    spawnQueue.getQueue(room);
    assert(visualCalls === 0, 'zero visual calls when showSpawnQueue is off, got ' + visualCalls);
    Memory.showSpawnQueue = true;
    Game.time += 1;
    spawnCounts.invalidateCreepCountCache();
    spawnQueue.getQueue(room);
    assert(visualCalls > 0, 'visual calls draw when showSpawnQueue is on, got ' + visualCalls);
    Memory.showSpawnQueue = false;
    ask('powerAttacker', 1);
    assert(queuedFor('powerAttacker') === 1, 'queueing still works with visuals off');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('power-op-count-harness ok');
