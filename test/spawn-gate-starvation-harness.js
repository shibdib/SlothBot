/*
 * Spawn queue invariant: a gated, failing, or reused queue item never starves
 * the items behind it, and a renew hold needs a real renew on that one spawn.
 *
 * Live repro (E36S13, Nov 29 11:52-12:14 ET, ticks ~8718850-8719488): three
 * idle spawns, bank pinned at 12900/12900, queue 1 -> 6 with two
 * stationaryHarvesters missing, no errors in the console. The same signature
 * recurs in E36S13 and E36S11 since at least Nov 27 (before #227). Every free
 * spawn got one pick; a head item whose spawnCreep failed was re-picked by
 * every spawn every tick, and the renew fallback is off at usable energy
 * state 0, so nothing touched the bank.
 *
 * Drives the real processBuildQueue with stubbed collaborators.
 * No Screeps VM. Run: node test/spawn-gate-starvation-harness.js
 * SPAWN_BUILD_SRC=<path> runs the same checks against another copy (used to
 * show the pre-fix file fails).
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const SRC = process.env.SPAWN_BUILD_SRC
    ? path.resolve(process.env.SPAWN_BUILD_SRC)
    : path.join(ROOT, 'default/modules/spawning/spawnBuild.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// --- Screeps globals -------------------------------------------------------
global.OK = 0;
global.ERR_BUSY = -4;
global.ERR_NOT_ENOUGH_ENERGY = -6;
global.ERR_INVALID_ARGS = -10;
global.MOVE = 'move';
global.WORK = 'work';
global.CARRY = 'carry';
global.RANGED_ATTACK = 'ranged_attack';
global.HEAL = 'heal';
global.ATTACK = 'attack';
global.TOUGH = 'tough';
global.CLAIM = 'claim';
global.STRUCTURE_SPAWN = 'spawn';
global.RESOURCE_ENERGY = 'energy';
global.CREEP_LIFE_TIME = 1500;
global.LAB_BOOST_MINERAL = 30;
global.BODYPART_COST = {move: 50, work: 100, carry: 50, ranged_attack: 150, heal: 250, attack: 80, tough: 10, claim: 600};
global.UNIT_COST = (body) => body.reduce((s, p) => s + (BODYPART_COST[p] || 0), 0);
global.COMBAT_ROLES = ['attacker', 'defender', 'longbow', 'longbowSquad'];
global.BOOST_USE = {};
global.resolveBoostType = () => null;
global.log = {d() {}, e() {}, a() {}};
global.CREEP_QUEUES = {};
global.Memory = {};
global._ = {
    size(o) {
        if (!o) return 0;
        return Array.isArray(o) ? o.length : Object.keys(o).length;
    },
};

const objects = Object.create(null);
global.Game = {
    time: 1000,
    creeps: {},
    getObjectById(id) { return objects[id] || null; },
};

// --- fake spawn ------------------------------------------------------------
let started = [];
let failRoles = new Map(); // role -> error code
class FakeSpawn {
    constructor(id, room) {
        this.id = id;
        this.structureType = STRUCTURE_SPAWN;
        this.my = true;
        this.spawning = null;
        this.room = room;
        this.store = {energy: 300};
        this.pos = {x: 0, y: 0, isNearTo: () => true};
        objects[id] = this;
    }
    spawnCreep(body, name, opts) {
        const role = opts && opts.memory && opts.memory.role;
        if (failRoles.has(role)) return failRoles.get(role);
        const cost = UNIT_COST(body);
        if (cost > this.room.energyAvailable) return ERR_NOT_ENOUGH_ENERGY;
        this.room.energyAvailable -= cost;
        this.spawning = {name};
        started.push({spawn: this.id, role});
        return OK;
    }
    renewCreep() {
        if (this.spawning) return ERR_BUSY;
        return OK;
    }
}
global.StructureSpawn = FakeSpawn;

// --- collaborator stubs ----------------------------------------------------
let claimFn = () => null;
let nameSeq = 0;
let cleared = [];
const stubs = {
    spawnState: {
        energyOrder: {}, orderStored: {}, lastBuilt: {}, buildTick: {}, waveHud: {},
        throttleReady: () => true,
        noteContestBody: () => false,
    },
    spawnFlow: {usableEnergyState: () => 0, rcl8SurplusUpgradeWork: () => 0},
    spawnCounts: {
        getCreepCount: (room, role) => ((room && room.myCreeps) || []).filter(c => c.memory.role === role).length,
        notePendingSpawn: () => {},
    },
    bodyHelpers: {
        ownedSpawnCount: (room) => (room.spawns || []).length,
        isColonyEarlyRush: () => false,
        roomInSpawnRecovery: () => false,
        recoverySpawnEnergy: () => 300,
        SPAWN_STALL_TICKS: 10,
    },
    'module.bodyGenerator': class {
        generateBody() { return null; }
    },
    remoteMining: {isExitNeighbor: () => false},
    spawnQueue: {
        getQueue: (room) => room._queue,
        generateCreepName: (role) => role + (++nameSeq),
        queueCacheKey: () => 'k',
        isWaitForLongbowWave: (item) => !!(item && item.misc && item.misc.waitFor > 1),
        pickActiveWave: (items) => {
            for (let i = 0; i < (items || []).length; i++) {
                if (items[i].wave && items[i].remaining > 0) return items[i];
            }
            return null;
        },
        waveSpawnDemand: (w) => w,
        maxMilitaryReserve: () => 1,
        clearQueueEntry: (key) => cleared.push(key),
    },
    spawnHub: {spawnDirectionsForRole: () => undefined, hubSlotSpawnDirection: () => 1},
    idleReuse: {tryReassignIdle: () => false, REASSIGNED: 'reassigned'},
    termKeep: {warehouseAmount: () => 0},
    bodyEconomic: {assessSourceHaulBacklog: () => ({haulUrgent: false}), hubManagerNeedsBiggerBody: () => false},
    offensiveGate: {
        offensiveSpawnBusy: () => 0,
        roomBlocked: () => false,
        isOffensiveRequest: (item) => !!(item && item.military),
        SPAWN_CAP: 2,
    },
    spawnIdleMilitary: {claim: (room, queued, body) => claimFn(queued, body)},
    'module.reactionPlan': {isCombatClaim: () => false, applyBoostClaim: () => null},
};
const origRequire = Module.prototype.require;
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id];
    return origRequire.apply(this, arguments);
};

const build = require(SRC);

// --- fixtures --------------------------------------------------------------
function body(spec) {
    const out = [];
    for (const part in spec) for (let i = 0; i < spec[part]; i++) out.push(part);
    return out;
}
const HARVESTER = body({work: 12, carry: 1, move: 1}); // 1300
const HAULER = body({carry: 20, move: 10}); // 1500
const WALLER = body({work: 15, carry: 10, move: 13}); // 2650
const SQUAD = body({ranged_attack: 20, heal: 8, move: 22}); // 6100

function item(role, b, prio, extra) {
    return Object.assign({
        role, body: b, cacheKey: 'c_' + role + '_' + prio, remaining: 1, wave: false,
        priority: prio, sortPriority: prio, other: {}, misc: {},
    }, extra || {});
}

function e36s13(queue, creeps) {
    const room = {
        name: 'E36S13', level: 8,
        controller: {level: 8, my: true},
        energyAvailable: 12900, energyCapacityAvailable: 12900,
        energyInfo: {trend: -3},
        storage: {store: {energy: 72000}},
        sources: [{id: 'srcA'}, {id: 'srcB'}],
        memory: {},
        visual: {text() {}},
        myCreeps: creeps || [],
    };
    room.spawns = [new FakeSpawn('s1', room), new FakeSpawn('s2', room), new FakeSpawn('s3', room)];
    room._queue = queue;
    return room;
}

function hubCreep(needsRenewal) {
    const c = {
        id: 'hub1', name: 'hub7122',
        memory: {role: 'hubManager', needsRenewal: needsRenewal || undefined},
        pos: {isNearTo: () => true},
        ticksToLive: 900,
        body: [{type: 'carry'}],
    };
    objects[c.id] = c;
    return c;
}

function reset(t) {
    Game.time = t;
    started = [];
    cleared = [];
    failRoles = new Map();
    claimFn = () => null;
    Memory._spawnFail = undefined;
}

function rolesStarted() { return started.map(s => s.role).sort(); }

// 1. The live state: a head item that cannot spawn must not starve the
//    harvesters and hauler behind it. (Head here is the waller with a
//    spawnCreep error; any role and any non-energy code is the same case.)
reset(2000);
failRoles.set('waller', ERR_INVALID_ARGS);
let room = e36s13([
    item('waller', WALLER, 1),
    item('stationaryHarvester', HARVESTER, 1.5, {cacheKey: 'c_sh_a'}),
    item('stationaryHarvester', HARVESTER, 2, {cacheKey: 'c_sh_b'}),
    item('hauler', HAULER, 2.5),
], [hubCreep(false)]);
build.processBuildQueue(room);
assert(started.length === 3, 'failing head: all three spawns start an egg (got ' + started.length + ')');
assert(rolesStarted().join(',') === 'hauler,stationaryHarvester,stationaryHarvester',
    'failing head: both missing harvesters and the hauler spawn (got ' + rolesStarted().join(',') + ')');
assert(room.energyAvailable < 12900, 'failing head: the bank is spent, not pinned at capacity');
const note = Memory._spawnFail && Memory._spawnFail.E36S13;
assert(!!note && note.role === 'waller' && note.code === ERR_INVALID_ARGS,
    'failing head: the spawnCreep failure is kept in Memory._spawnFail for a memory read');

// 2. A stale needsRenewal flag on the hub (adjacent to all three spawns) with
//    no renew issued must not hold any spawn.
reset(2100);
room = e36s13([
    item('stationaryHarvester', HARVESTER, 1, {cacheKey: 'c_sh_a'}),
    item('stationaryHarvester', HARVESTER, 1.5, {cacheKey: 'c_sh_b'}),
    item('hauler', HAULER, 2),
], [hubCreep(true)]);
build.processBuildQueue(room);
assert(started.length === 3, 'stale renew flag: no spawn is held without a renew (got ' + started.length + ')');

// 3. A renew that actually landed this tick holds exactly that spawn.
reset(2200);
const hub = hubCreep(true);
room = e36s13([
    item('stationaryHarvester', HARVESTER, 1, {cacheKey: 'c_sh_a'}),
    item('stationaryHarvester', HARVESTER, 1.5, {cacheKey: 'c_sh_b'}),
    item('hauler', HAULER, 2),
], [hub]);
assert(room.spawns[1].renewCreep(hub) === OK, 'renewCreep on an idle spawn is OK');
build.processBuildQueue(room);
assert(started.length === 2, 'renew this tick: the other two spawns still spawn (got ' + started.length + ')');
assert(started.every(s => s.spawn !== 's2'), 'renew this tick: the renewing spawn is not overwritten');

// 4. A renew last tick holds that spawn only while the creep still asks.
reset(2201);
room = e36s13([
    item('stationaryHarvester', HARVESTER, 1, {cacheKey: 'c_sh_a'}),
    item('hauler', HAULER, 2),
], [hub]);
build.processBuildQueue(room);
assert(started.every(s => s.spawn !== 's2'), 'renew last tick + still asking: that spawn stays held');
reset(2202);
room = e36s13([
    item('stationaryHarvester', HARVESTER, 1, {cacheKey: 'c_sh_a'}),
    item('stationaryHarvester', HARVESTER, 1.5, {cacheKey: 'c_sh_b'}),
    item('hauler', HAULER, 2),
], [hub]);
build.processBuildQueue(room);
assert(started.length === 3, 'no renew for a tick: the stale flag no longer holds (got ' + started.length + ')');

// 5. An idle military body that takes the wave slot spends no spawn and no
//    energy: the same spawn goes on to the next item.
reset(2300);
let claims = 0;
claimFn = () => {
    claims++;
    return claims === 1 ? {name: 'lsq_idle'} : null;
};
room = e36s13([
    item('longbowSquad', SQUAD, 1, {military: true, operation: 'contestRemote', cacheKey: 'c_lsq'}),
    item('hauler', HAULER, 2),
    item('stationaryHarvester', body({work: 50}), 3, {cacheKey: 'c_sh_big'}), // 5000
    item('stationaryHarvester', body({work: 50}), 3.5, {cacheKey: 'c_sh_big2'}), // 5000
], [hubCreep(false)]);
room.spawns = [room.spawns[0], room.spawns[1]];
build.processBuildQueue(room);
assert(claims >= 1, 'reuse: the idle body was offered the squad slot');
assert(started.length === 2, 'reuse: both spawns still start an egg (got ' + started.length + ')');
assert(rolesStarted().join(',') === 'hauler,stationaryHarvester',
    'reuse: no phantom squad cost blocks the 5000 harvester (got ' + rolesStarted().join(',') + ')');

// 6. Energy failure on one item does not stop a cheaper one behind it.
reset(2400);
room = e36s13([
    item('waller', WALLER, 1),
    item('stationaryHarvester', HARVESTER, 2, {cacheKey: 'c_sh_a'}),
], [hubCreep(false)]);
room.spawns = [room.spawns[0]];
const realSpawn = room.spawns[0].spawnCreep.bind(room.spawns[0]);
room.spawns[0].spawnCreep = (b, n, o) => (o.memory.role === 'waller' ? ERR_NOT_ENOUGH_ENERGY : realSpawn(b, n, o));
room.energyAvailable = 12900;
build.processBuildQueue(room);
assert(rolesStarted().join(',') === 'stationaryHarvester',
    'energy refusal on the head: the next affordable item takes the spawn (got ' + rolesStarted().join(',') + ')');

// 7. Invariant over seeded random queues: after processBuildQueue, every
//    spawn is either busy or no queued item could have started on it.
function rng(seed) {
    let x = seed >>> 0 || 1;
    return () => {
        x ^= x << 13; x >>>= 0;
        x ^= x >>> 17;
        x ^= x << 5; x >>>= 0;
        return x / 4294967296;
    };
}
const ROLES = [
    ['stationaryHarvester', HARVESTER], ['hauler', HAULER], ['waller', WALLER],
    ['drone', body({work: 10, carry: 10, move: 10})], ['upgrader', body({work: 15, carry: 2, move: 4})],
    ['defender', body({attack: 20, move: 20})],
];
const CODES = [ERR_INVALID_ARGS, -3, -14];
for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed * 2654435761);
    reset(3000 + seed * 10);
    const n = 2 + Math.floor(r() * 6);
    const q = [];
    for (let i = 0; i < n; i++) {
        const pick = ROLES[Math.floor(r() * ROLES.length)];
        q.push(item(pick[0], pick[1], 1 + i * 0.5, {cacheKey: 'c_' + seed + '_' + i}));
    }
    const failing = new Set();
    for (let i = 0; i < ROLES.length; i++) {
        if (r() < 0.3) {
            failRoles.set(ROLES[i][0], CODES[Math.floor(r() * CODES.length)]);
            failing.add(ROLES[i][0]);
        }
    }
    room = e36s13(q, [hubCreep(r() < 0.5)]);
    room.energyAvailable = 12900;
    build.processBuildQueue(room);
    const spawnable = q.filter(it => !failing.has(it.role)).length;
    const want = Math.min(3, spawnable);
    // Bank is 12900; three bodies from this list always fit.
    assert(started.length === want,
        'seed ' + seed + ': ' + started.length + ' eggs, ' + want + ' spawnable (failing: ' + [...failing].join('/') + ')');
}

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('spawn-gate-starvation-harness ok');
