'use strict';
/*
 * SlothBot offline profiler: remoteHarvester travel / pad / container branches.
 *
 * Offline only. Production modules are read, never edited, and never gain a
 * new require. Movement and intent calls (travelRouteHops, shibMove, harvest,
 * build) are TEST STUBS, so their timings are not comparable to live native
 * PathFinder or shard move costs. Real JS is limited to the role.remoteHarvester.js
 * methods that are wrapped below (performRoleActions, harvestSource,
 * moveToContainerSpot, harvestThenBuildPad, handleContainer).
 *
 * CPU clock: Game.cpu.getUsed() is process.cpuUsage() since the last tick reset,
 * in milliseconds. Every measured call reads that same clock.
 */

const fs = require('fs');
const Module = require('module');
const path = require('path');
const crypto = require('crypto');
const {execSync} = require('child_process');

const ROOT = path.join(__dirname, '..');
const ROLE_PATH = path.join(ROOT, 'default', 'roles', 'role.remoteHarvester.js');
const WATCHED = [
    ROLE_PATH,
    path.join(ROOT, 'default', 'modules', 'pathFinder', 'pathRoute.js'),
    path.join(ROOT, 'default', 'modules', 'pathFinder', 'pathTraffic.js'),
    path.join(ROOT, 'default', 'modules', 'pathFinder', 'pathUtils.js'),
];

// Game.time 1001..1030 contains no multiple of 50, so time-gated housekeeping
// branches stay off. Game.time % 5 === 0 still exercises refreshContainerTarget.
const START_TIME = 1001;
const TICKS = 30;

const COLONY = 'W1N1';
const HOP = 'W2N1';
const DEST = 'W3N1';
const SOURCE_ID = 'src-W3N1-1';
const PAD_ID = 'pad-W3N1-1';
const SITE_ID = 'site-W3N1-1';

// Every name here gets a per-call attribution entry, even with zero calls.
const PERCALL_NAMES = [
    'performRoleActions', 'harvestSource', 'travelRouteHops', 'moveToContainerSpot',
    'harvestThenBuildPad', 'handleContainer', 'shibMove', 'checkForCreep',
    'isBumperCandidate', 'ensureSourceContainerSite', 'findBestContainerPos',
    'harvest', 'build',
];

// 'real' = production JS from role.remoteHarvester.js. 'stub' = test-provided.
const KIND = {
    performRoleActions: 'real',
    harvestSource: 'real',
    moveToContainerSpot: 'real',
    harvestThenBuildPad: 'real',
    handleContainer: 'real',
    travelRouteHops: 'stub',
    shibMove: 'stub',
    checkForCreep: 'stub',
    isBumperCandidate: 'stub',
    ensureSourceContainerSite: 'stub',
    findBestContainerPos: 'stub',
    harvest: 'stub',
    build: 'stub',
};

// Leaf-level names used for the stub-vs-real share verdict. Composite names
// (harvestSource, moveToContainerSpot, travelRouteHops, ...) include nested time.
const STUB_LEAVES = ['shibMove', 'checkForCreep', 'isBumperCandidate',
    'ensureSourceContainerSite', 'findBestContainerPos', 'harvest', 'build'];

let failed = 0;
function check(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// ---------------------------------------------------------------------------
// Clock and Game. getUsed is a real process.cpuUsage clock, reset per tick.
// ---------------------------------------------------------------------------
let cpuBase = process.cpuUsage();
function getUsed() {
    const u = process.cpuUsage(cpuBase);
    return (u.user + u.system) / 1000;
}

const objects = new Map();
global.Memory = {creeps: {}, rooms: {}};
global.Game = {
    time: START_TIME,
    rooms: {},
    creeps: {},
    cpu: {getUsed, tickLimit: 500},
    getObjectById(id) { return objects.get(id); },
};

// Constants the role reads as free identifiers.
Object.assign(global, {
    OK: 0,
    ERR_NOT_IN_RANGE: -9,
    ERR_NOT_ENOUGH_RESOURCES: -6,
    ERR_TIRED: -11,
    RESOURCE_ENERGY: 'energy',
    WORK: 'work',
    HARVEST_POWER: 2,
    LOOK_RESOURCES: 'resource',
    TERRAIN_MASK_WALL: 1,
    MY_USERNAME: 'slothbot',
    ENERGY_REGEN_TIME: 300,
    SOURCE_ENERGY_CAPACITY: 3000,
    SOURCE_ENERGY_NEUTRAL_CAPACITY: 1500,
    SOURCE_ENERGY_KEEPER_CAPACITY: 4000,
    CREEP_LIFE_TIME: 1500,
    SK_MINING: false,
    SK_MINING_LEVEL: 8,
    TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4,
    BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
});
global.INTEL = {[HOP]: {}, [DEST]: {}};
global.FRIENDLIES = [];
global.MY_ROOM_SET = new Set();

// Minimal lodash shim: the role only calls _.find on arrays.
global._ = {
    find(arr, fn) {
        for (let i = 0; i < arr.length; i++) {
            if (fn(arr[i], i)) return arr[i];
        }
        return undefined;
    },
};

// ---------------------------------------------------------------------------
// Attribution. Each wrapped call adds its own elapsed ms to its own entry.
// Composite entries (harvestSource, travelRouteHops) include nested calls.
// ---------------------------------------------------------------------------
let att = null;

function record(name, ms) {
    if (!att) return;
    const e = att[name] || (att[name] = {calls: 0, total: 0, max: 0});
    e.calls++;
    e.total += ms;
    if (ms > e.max) e.max = ms;
}

function measure(name, fn) {
    return function () {
        const t0 = Game.cpu.getUsed();
        try {
            return fn.apply(this, arguments);
        } finally {
            record(name, Game.cpu.getUsed() - t0);
        }
    };
}

function freshAttribution() {
    const a = {};
    for (const n of PERCALL_NAMES) a[n] = {calls: 0, total: 0, max: 0};
    return a;
}

// ---------------------------------------------------------------------------
// Test stubs for creep, room, and position objects.
// ---------------------------------------------------------------------------
function coords(o) {
    return o && (o.pos || o);
}

class Pos {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isEqualTo(o) {
        const p = coords(o);
        return !!p && p.x === this.x && p.y === this.y && p.roomName === this.roomName;
    }
    isNearTo(o) {
        const p = coords(o);
        if (!p || p.roomName !== this.roomName) return false;
        return Math.max(Math.abs(p.x - this.x), Math.abs(p.y - this.y)) <= 1;
    }
    getRangeTo(o) {
        const p = coords(o);
        if (!p || p.roomName !== this.roomName) return Infinity;
        return Math.max(Math.abs(p.x - this.x), Math.abs(p.y - this.y));
    }
    checkForCreep() { return null; }
    lookFor() { return []; }
}
// Timed: occupant checks run on every pad approach.
Pos.prototype.checkForCreep = measure('checkForCreep', Pos.prototype.checkForCreep);

const SHIB_MOVE = measure('shibMove', function () { return OK; });
const HARVEST = measure('harvest', function () { return OK; });
const BUILD = measure('build', function () { return OK; });

function makeContainerStore(free) {
    return {
        energy: 0,
        getUsedCapacity() { return 2000 - free; },
        getFreeCapacity() { return free; },
    };
}

function makeRoom(name) {
    return {
        name,
        memory: {},
        controller: undefined,
        hostileCreeps: [],
        spawns: [],
        creeps: [],
        myCreeps: [],
        powerCreeps: [],
        sources: [],
        droppedEnergy: [],
        structures: [],
        getTerrain() { return {get: () => 0}; },
    };
}

// A fresh creep per tick. Memory is fresh too, so onContainer and other
// per-tick flags never carry over and each tick stays on its branch.
function makeCreep(room, x, y, memory) {
    return {
        id: 'rh-1',
        name: 'rh-1',
        my: true,
        spawning: false,
        fatigue: 0,
        room,
        pos: new Pos(x, y, room.name),
        memory,
        body: [{type: 'work'}, {type: 'carry'}, {type: 'move'}],
        store: {
            energy: 0,
            getUsedCapacity() { return this.energy; },
            getFreeCapacity() { return 50 - this.energy; },
        },
        getActiveBodyparts(type) { return this.body.filter((p) => p.type === type).length; },
        hasActiveBodyparts(type) { return this.getActiveBodyparts(type) > 0; },
        shibMove: SHIB_MOVE,
        harvest: HARVEST,
        build: BUILD,
        transfer() { return OK; },
        withdraw() { return OK; },
        repair() { return OK; },
        pickup() { return OK; },
        idleFor() { return false; },
        recycleCreep() { return false; },
        fleeHome() { return false; },
        skSafety() { return false; },
    };
}

// Container/site state for the current scenario.
let world = {built: undefined, site: undefined};
global.resolveSourceContainer = function () { return world.built; };
global.resolveSourceContainerSite = function () { return world.site; };

// ---------------------------------------------------------------------------
// Module loading. Every require the role makes is stubbed here. Any bare id
// that is not stubbed is recorded and fails the no-new-cycle assert.
// ---------------------------------------------------------------------------
const STUBS = {
    'tools.profiler': {
        registerClass() {},
        registerObject() {},
        registerFN(fn) { return fn; },
        wrap(fn) { return fn(); },
    },
    bodyHelpers: {
        routeHasBuiltRoads: () => false,
    },
    remoteMining: {
        haulWalkTicks: () => 10,
        noteHaulPath() {},
        cachedHaulTicks: () => 0,
        carryEnergyForRate: () => 0,
        keeperTombstoneShare: () => 0,
        getMiningRouteRooms: (colony, dest) => ROUTES[colony + '|' + dest] || [],
        skGuardRoom: () => false,
        isKeeperYieldRoom: () => false,
        skGuardBlocksWork: () => false,
        remoteCombatBlocksMining: () => false,
        remoteEconomySuspended: () => false,
        remoteClosedToCivilians: () => false,
        civilianShouldFlee: () => false,
        obstaclesBlockMining: () => false,
    },
    pathRoute: {
        // STUB: issues one shibMove toward the next hop, like the real walk does.
        travelRouteHops: measure('travelRouteHops', function (creep, dest, route, options) {
            const idx = route.indexOf(creep.room.name);
            const next = idx >= 0 && idx < route.length - 1 ? route[idx + 1] : dest;
            creep.shibMove(new Pos(25, 25, next), {
                range: options.range,
                route: route.slice(Math.max(idx, 0)),
                maxRooms: 2,
            });
            return true;
        }),
    },
    planUtils: {
        // STUB: ensureSourceContainerSite only queues a site; no-op here.
        ensureSourceContainerSite: measure('ensureSourceContainerSite', () => undefined),
        findBestContainerPos: measure('findBestContainerPos', () => new Pos(12, 11, DEST)),
    },
    pathTraffic: {
        isBumperCandidate: measure('isBumperCandidate', (c) => !!(c && c.my)),
    },
    spawnCounts: {
        getCreepCount: () => 0,
    },
    skThreat: {
        // STUB: SK threat tracking is off for these non-SK scenarios.
        noteSkRoleCpu() {},
        trySkIdle: () => false,
    },
};

const ROUTES = {[COLONY + '|' + DEST]: [COLONY, HOP, DEST]};

const origRequire = Module.prototype.require;
const fileRequires = [];
const unexpectedRequires = [];
Module.prototype.require = function (id) {
    if (Object.prototype.hasOwnProperty.call(STUBS, id)) return STUBS[id];
    if (path.isAbsolute(id) || id.startsWith('.')) {
        fileRequires.push(path.resolve(id));
        return origRequire.apply(this, arguments);
    }
    if (Module.builtinModules.includes(id)) return origRequire.apply(this, arguments);
    unexpectedRequires.push(id);
    // Bare Screeps module ids do not resolve under node. Record the miss and
    // hand back an empty module so the no-unstubbed-requires assert reports it
    // instead of the load crashing with MODULE_NOT_FOUND.
    try {
        return origRequire.apply(this, arguments);
    } catch (e) {
        return {};
    }
};

const RoleRemoteHarvester = require(ROLE_PATH);
Module.prototype.require = origRequire;

// Wrap prototype methods from the test. The production file is unchanged.
const WRAP_METHODS = ['performRoleActions', 'harvestSource', 'moveToContainerSpot',
    'harvestThenBuildPad', 'handleContainer'];
for (const name of WRAP_METHODS) {
    RoleRemoteHarvester.prototype[name] = measure(name, RoleRemoteHarvester.prototype[name]);
}

// ---------------------------------------------------------------------------
// Scenarios. Each tick clones a fresh creep at the start position.
// ---------------------------------------------------------------------------
const SCENARIOS = [
    {
        name: 'A-mid-corridor',
        roomName: HOP,
        pos: [10, 10],
        inDest: false,
        mode: 'none',
        expectOnce: ['travelRouteHops', 'harvestSource', 'shibMove'],
        expectZero: ['moveToContainerSpot', 'harvestThenBuildPad', 'handleContainer', 'harvest'],
    },
    {
        name: 'B-dest-container-approach',
        roomName: DEST,
        pos: [9, 12],
        inDest: true,
        mode: 'built',
        expectOnce: ['moveToContainerSpot', 'shibMove', 'harvestSource'],
        expectZero: ['harvestThenBuildPad', 'travelRouteHops', 'handleContainer'],
    },
    {
        name: 'B2-dest-on-pad',
        roomName: DEST,
        pos: [12, 11],
        inDest: true,
        mode: 'built',
        expectOnce: ['moveToContainerSpot', 'handleContainer', 'harvest', 'harvestSource'],
        expectZero: ['shibMove', 'harvestThenBuildPad', 'travelRouteHops'],
    },
    {
        name: 'C1-dest-pad-not-built-site',
        roomName: DEST,
        pos: [9, 12],
        inDest: true,
        mode: 'site',
        expectOnce: ['harvestThenBuildPad', 'shibMove', 'harvestSource'],
        expectZero: ['moveToContainerSpot', 'travelRouteHops', 'handleContainer', 'ensureSourceContainerSite'],
    },
    {
        name: 'C2-dest-pad-not-built-no-site',
        roomName: DEST,
        pos: [9, 12],
        inDest: true,
        mode: 'none',
        expectOnce: ['harvestThenBuildPad', 'ensureSourceContainerSite', 'findBestContainerPos', 'shibMove'],
        expectZero: ['moveToContainerSpot', 'travelRouteHops', 'handleContainer'],
    },
];

function buildWorld(sc) {
    objects.clear();
    Game.rooms = {[HOP]: makeRoom(HOP), [DEST]: makeRoom(DEST)};
    global.ROOM_REMOTE_TARGETS = {[COLONY]: [{room: DEST, source: SOURCE_ID}]};
    world = {built: undefined, site: undefined};
    // Scenario A leaves the source unregistered, so Game.getObjectById misses and
    // resolveSource stays unresolved (harvestSource takes the travel branch).
    if (sc.inDest) {
        objects.set(SOURCE_ID, {id: SOURCE_ID, pos: new Pos(11, 11, DEST), energy: 3000, ticksToRegeneration: 300});
    }
    if (sc.mode === 'built') {
        world.built = {
            id: PAD_ID,
            pos: new Pos(12, 11, DEST),
            hits: 250000,
            hitsMax: 250000,
            store: makeContainerStore(2000),
        };
        objects.set(PAD_ID, world.built);
    }
    if (sc.mode === 'site') {
        world.site = {id: SITE_ID, pos: new Pos(12, 11, DEST), progress: 0, progressTotal: 5000};
        objects.set(SITE_ID, world.site);
    }
}

function creepMemory() {
    return {
        role: 'remoteHarvester',
        colony: COLONY,
        destination: DEST,
        // Pre-set so updateHaulingRequired's init path does not add noise.
        other: {haulingRequired: 10},
    };
}

function snapshotCalls() {
    const s = {};
    for (const n of PERCALL_NAMES) s[n] = att[n].calls;
    return s;
}

function round4(v) {
    return Math.round(v * 10000) / 10000;
}

function runScenario(sc) {
    buildWorld(sc);
    att = freshAttribution();
    const room = Game.rooms[sc.roomName];
    const ticks = [];

    for (let i = 0; i < TICKS; i++) {
        Game.time = START_TIME + i;
        // Reset the CPU clock at the start of every tick.
        cpuBase = process.cpuUsage();
        const before = snapshotCalls();
        const creep = makeCreep(room, sc.pos[0], sc.pos[1], creepMemory());
        try {
            new RoleRemoteHarvester(creep);
        } catch (e) {
            check(false, `${sc.name} tick ${Game.time}: role threw ${e && e.stack ? e.stack : e}`);
        }
        const tickCpu = getUsed();
        for (const n of sc.expectOnce) {
            check(att[n].calls - before[n] === 1,
                `${sc.name} tick ${Game.time}: ${n} called once (got ${att[n].calls - before[n]})`);
        }
        for (const n of sc.expectZero) {
            check(att[n].calls - before[n] === 0,
                `${sc.name} tick ${Game.time}: ${n} not called (got ${att[n].calls - before[n]})`);
        }
        ticks.push({time: Game.time, tickCpu: round4(tickCpu)});
    }

    for (const n of PERCALL_NAMES) {
        check(att[n] && typeof att[n].calls === 'number', `${sc.name}: attribution present for ${n}`);
    }
    // Nested sanity: travelRouteHops runs inside harvestSource, so its total
    // cannot exceed the harvestSource total (small tolerance for timer noise).
    if (sc.expectOnce.includes('travelRouteHops')) {
        check(att.travelRouteHops.total <= att.harvestSource.total + 0.01,
            `${sc.name}: travelRouteHops attributed inside harvestSource total`);
    }

    const perCall = {};
    for (const n of PERCALL_NAMES) {
        perCall[n] = {
            kind: KIND[n],
            calls: att[n].calls,
            total: round4(att[n].total),
            max: round4(att[n].max),
        };
    }

    const harvestTotal = att.harvestSource.total;
    let stubLeafTotal = 0;
    for (const n of STUB_LEAVES) stubLeafTotal += att[n].total;
    const stubShare = harvestTotal > 0 ? stubLeafTotal / harvestTotal : 0;
    const verdict = stubShare >= 0.5
        ? 'test-stub movement/intent time dominates measured leaves: inconclusive for live native PathFinder'
        : 'real JS helper time dominates measured leaves (stub share ' + round4(stubShare) + ')';

    return {
        name: sc.name,
        ticks: TICKS,
        sampleTicks: ticks,
        perCall,
        stubLeafShareOfHarvestSource: round4(stubShare),
        verdict,
    };
}

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
function hashFile(p) {
    try {
        return crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex');
    } catch (e) {
        return 'missing';
    }
}

function gitSha() {
    try {
        return execSync('git rev-parse HEAD', {cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore']})
            .toString().trim();
    } catch (e) {
        return 'unknown';
    }
}

const hashesBefore = {};
for (const p of WATCHED) hashesBefore[p] = hashFile(p);

const results = SCENARIOS.map(runScenario);

const hashesAfter = {};
for (const p of WATCHED) hashesAfter[p] = hashFile(p);

// Assert: production files unchanged by this harness.
for (const p of WATCHED) {
    check(hashesBefore[p] === hashesAfter[p], `production file unchanged: ${p}`);
}
// Assert: no new production require cycles. The role's own requires are all
// stubbed, so the only file-level require is the role entry itself.
check(unexpectedRequires.length === 0,
    `no unstubbed bare requires from role (got ${JSON.stringify(unexpectedRequires)})`);
check(fileRequires.every((p) => p === ROLE_PATH),
    `only the role entry is a file-level require (got ${JSON.stringify(fileRequires)})`);

const report = {
    harness: 'rh-travel-profile-harness',
    sha: gitSha(),
    source: 'offline profiler; inv-cpu-rh-travel-profile-1',
    clock: 'process.cpuUsage (ms since per-tick reset)',
    ticksPerScenario: TICKS,
    realLabels: Object.keys(KIND).filter((k) => KIND[k] === 'real'),
    stubLabels: Object.keys(KIND).filter((k) => KIND[k] === 'stub'),
    note: 'travelRouteHops, shibMove, harvest, build, checkForCreep, and the planUtils/pathTraffic helpers are test stubs. Live native PathFinder cost is NOT measured here.',
    productionHashes: hashesAfter,
    scenarios: results,
    failures: failed,
};

console.log(JSON.stringify(report, null, 2));
if (failed) {
    console.log('FAIL rh-travel-profile-harness: ' + failed + ' assert(s) failed');
} else {
    console.log('PASS rh-travel-profile-harness: all asserts passed');
}
process.exitCode = failed ? 1 : 0;
