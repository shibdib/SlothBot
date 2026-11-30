'use strict';

// Verifies the one-pass rampart scan in spawnEssential.js matches the
// original minRampartHits + countRampartsByHits results, and that
// resolveWallerNeed() still produces the same waller decisions.

const path = require('path');
const Module = require('module');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// Globals referenced at module load and at runtime by spawnEssential.js.
global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.CLAIM = 'claim';
global.PRIORITIES = {};
// Read by peacefulRcl8AtBaseline() via readThreat(intel, Game.time).
global.Game = {time: 1000};
global.INTEL = {};

// Mutable config read by the stubs below, one per fixture.
const cfg = {spend: 0, thin: 0};

const stubs = {
    spawnState: {},
    spawnFlow: {
        getFlowContext() { return {}; },
        spawnEnergyState() { return 0; },
        RCL8_BARRIER_FLOOR: 300000,
        usableEnergyState() { return 0; },
        barrierEnergyState() { return cfg.spend; },
        barrierHitsTarget() { return cfg.thin; },
        nukeDefenseStatus() { return {short: 0, eta: 0}; },
        wallerNukePlan() { return null; },
        spawnEnergyHungry() { return false; },
        hungryWallerPriority(p) { return p; },
    },
    spawnCounts: {getCreepCount() { return 0; }},
    spawnQueue: {queueCreepIfNeeded() {}, clearRoomRoleQueue() {}},
    bodyEconomic: {
        planShuttleForSource() { return {count: 0, other: {}}; },
        planUpgraderNeed() { return {count: 0, backlog: 0, maxWork: 0}; },
        planEarlyDroneNeed() { return 0; },
        DUMP_BACKLOG_SPAWN: 1,
        applyLowIncomeWallerCap(n) { return n; },
    },
    bodyHelpers: {},
    spawnHub: {},
    planCore: {},
    termKeep: {warehouseAmount() { return 0; }},
    'module.threatDecay': {readThreat() { return 0; }, threatHolds() { return false; }},
    'module.homeDefense': {},
    planGeomRamparts: {
        roomAllowsBunkerPerimeter() { return true; },
        perimeterHasMissingBuilt() { return false; },
    },
};

const realLoad = Module._load;
Module._load = function (request) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

const ess = require(path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnEssential.js'));

// Builds ramparts whose hits getter counts every read.
function makeRoom(hitsList, level, counter) {
    const ramparts = hitsList.map((h) => ({
        get hits() {
            counter.reads++;
            return h;
        },
    }));
    return {name: 'W1N1', controller: {level: level}, towers: [], ramparts: ramparts};
}

const DYING = 3000;
const UNSAFE = 10000;

const fixtures = [
    {
        name: 'mixed hits, RCL8 hungry',
        hits: [1000, 5000, 50000, 200000],
        level: 8, spend: 2, thin: 100000,
        expect: {wallerCount: 2, urgentWalls: true, hungry: true, nukeBand: null},
    },
    {
        name: 'empty ramparts, RCL8',
        hits: [],
        level: 8, spend: 2, thin: 100000,
        expect: {wallerCount: 1, urgentWalls: false, hungry: false, nukeBand: null},
    },
    {
        name: 'healthy ramparts, RCL8',
        hits: [400000, 500000],
        level: 8, spend: 2, thin: 100000,
        expect: {wallerCount: 1, urgentWalls: false, hungry: false, nukeBand: null},
    },
    {
        name: 'dying ramparts, RCL5',
        hits: [2000, 2000],
        level: 5, spend: 2, thin: 100000,
        expect: {wallerCount: 1, urgentWalls: true, hungry: false, nukeBand: null},
    },
];

for (const fx of fixtures) {
    const counter = {reads: 0};
    const room = makeRoom(fx.hits, fx.level, counter);
    cfg.spend = fx.spend;
    cfg.thin = fx.thin;

    // Reference values from the original helpers, computed before the call.
    const refMin = ess.minRampartHits(room);
    const refCounts = ess.countRampartsByHits(room, DYING, UNSAFE, fx.thin);
    const scan = ess.scanRampartHits(room, DYING, UNSAFE, fx.thin);

    assert(scan.min === refMin, fx.name + ': one-pass min matches minRampartHits');
    assert(scan.dying === refCounts.dying, fx.name + ': one-pass dying matches countRampartsByHits');
    assert(scan.unsafe === refCounts.unsafe, fx.name + ': one-pass unsafe matches countRampartsByHits');
    assert(scan.thin === refCounts.thin, fx.name + ': one-pass thin matches countRampartsByHits');

    counter.reads = 0;
    const res = ess.resolveWallerNeed(room, 0, 0);
    assert(res.wallerCount === fx.expect.wallerCount,
        fx.name + ': wallerCount ' + res.wallerCount + ' expected ' + fx.expect.wallerCount);
    assert(res.urgentWalls === fx.expect.urgentWalls,
        fx.name + ': urgentWalls ' + res.urgentWalls + ' expected ' + fx.expect.urgentWalls);
    assert(res.hungry === fx.expect.hungry,
        fx.name + ': hungry ' + res.hungry + ' expected ' + fx.expect.hungry);
    assert(res.nukeBand === fx.expect.nukeBand,
        fx.name + ': nukeBand ' + res.nukeBand + ' expected ' + fx.expect.nukeBand);
    assert(counter.reads === fx.hits.length,
        fx.name + ': rampart hits read ' + counter.reads + ' times, expected one pass of ' + fx.hits.length);
}

// Empty list: min stays Infinity exactly as minRampartHits reports today.
const emptyScan = ess.scanRampartHits({ramparts: []}, DYING, UNSAFE, 100000);
assert(emptyScan.min === Infinity, 'empty ramparts: min is Infinity');
assert(emptyScan.dying === 0 && emptyScan.unsafe === 0 && emptyScan.thin === 0,
    'empty ramparts: all counts are zero');

if (failed) {
    console.error(failed + ' assertion(s) failed');
    process.exitCode = 1;
} else {
    console.log('waller-rampart-onepass-harness: all assertions passed');
}
