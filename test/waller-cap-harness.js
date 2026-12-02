'use strict';
/*
 * Waller cap: at most 2 wallers per room, or 1 when warehouse energy is
 * under 150k. Threat, armed hostiles, and nuke plans keep today's urgent
 * counts. Peaceful RCL8 at the 10M baseline never drops to 0. Plain Node.
 * Stubs live in memory only. Run: node test/waller-cap-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const BODY_PATH = path.join(ROOT, 'default', 'modules', 'bodies', 'bodyEconomic.js');
const ESS_PATH = path.join(ROOT, 'default', 'modules', 'spawning', 'spawnEssential.js');

global.ATTACK = 'attack';
global.RANGED_ATTACK = 'ranged_attack';
global.WORK = 'work';
global.CLAIM = 'claim';
global.RESOURCE_ENERGY = 'energy';
global.PRIORITIES = {};
global.Game = {time: 100};
global.INTEL = {};

const RCL8_FLOOR = 10000000;

const cfg = {target: 0, spend: 0, short: 0, band: 0, storage: 500000};

const stubs = {
    spawnState: {},
    spawnFlow: {
        getFlowContext() { return {}; },
        spawnEnergyState() { return 0; },
        RCL8_BARRIER_FLOOR: RCL8_FLOOR,
        usableEnergyState() { return 0; },
        barrierEnergyState() { return cfg.spend; },
        barrierHitsTarget() { return cfg.target; },
        nukeDefenseStatus() { return {short: cfg.short, eta: cfg.short ? 2000 : 0, worst: 0}; },
        wallerNukePlan(short) { return short ? {count: 3, band: 'soon'} : null; },
        spawnEnergyHungry() { return false; },
        hungryWallerPriority(p) { return p; },
        ENERGY_ACCRUAL_FLOOR: 10,
        upgraderFeedWorkCap() { return undefined; },
        rcl8SurplusUpgradeWork() { return 1; },
    },
    spawnCounts: {getCreepCount() { return 0; }},
    spawnQueue: {queueCreepIfNeeded() {}, clearRoomRoleQueue() {}},
    bodyHelpers: {},
    spawnHub: {},
    planCore: {},
    termKeep: {warehouseAmount() { return cfg.storage; }},
    'module.threatDecay': {
        readThreat(intel) { return (intel && intel.threat) || 0; },
        threatHolds() { return false; },
    },
    'module.homeDefense': {},
    'module.rampartThreat': {
        refreshRampartThreat() { return cfg.band; },
        rampartThreatLevel() { return cfg.band; },
    },
    planGeomRamparts: {
        roomAllowsBunkerPerimeter() { return true; },
        perimeterHasMissingBuilt() { return false; },
    },
    harvestCpu: {},
    powerSpec: {getRegenSourceOperatorForRoom() { return null; }},
};

// Real bodyEconomic.js so applyLowIncomeWallerCap is the shipped code.
let realBody = null;
const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (request === 'bodyEconomic') {
        if (!realBody) realBody = realLoad.call(this, BODY_PATH, parent, isMain);
        return realBody;
    }
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

const ess = require(ESS_PATH);
const body = require(BODY_PATH);

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}

function ramparts(list) {
    return list.map((h, i) => ({id: 'r' + i, hits: h, structureType: 'rampart'}));
}

function room(opts) {
    return Object.assign({
        name: 'W1N1',
        controller: {level: 8, my: true},
        level: 8,
        hostileCreeps: [],
        ramparts: [],
        constructionSites: [],
        towers: [],
        storage: {store: {energy: cfg.storage}},
    }, opts);
}

function armedHostile() {
    return {hasActiveBodyparts(part) { return part === global.ATTACK; }};
}

function need(r, barrierSites, spare) {
    return ess.resolveWallerNeed(r, barrierSites || 0, spare || 0);
}

function reset() {
    cfg.target = 0;
    cfg.spend = 0;
    cfg.short = 0;
    cfg.band = 0;
    cfg.storage = 500000;
    global.INTEL = {};
}

check('(a) peaceful RCL8 at 10M+, high spend, thin vs 20M target -> 2 wallers (general cap, still pumping)', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    const r = room({ramparts: ramparts([10500000, 12000000, 11000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.wallerCount, 2);
    assert.ok(res.wallerCount > 0, 'never 0 at the baseline');
});

check('(b1) peaceful RCL8 under 10M with min under floor/2 and storage >= 150k keeps the hungry count of 2', () => {
    reset();
    cfg.target = 10000000;
    cfg.spend = 2;
    const r = room({ramparts: ramparts([2000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.hungry, true);
    assert.strictEqual(res.wallerCount, 2);
});

check('(b2) peaceful RCL8 under 10M between floor/2 and floor with storage >= 150k keeps 2 (hungry)', () => {
    reset();
    cfg.target = 10000000;
    cfg.spend = 3;
    const r = room({ramparts: ramparts([7000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.hungry, true);
    assert.strictEqual(res.wallerCount, 2);
});

check('(c1) RCL8 at 10M+ with an armed hostile in the room keeps the uncapped count', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    const r = room({hostileCreeps: [armedHostile()], ramparts: ramparts([12000000, 12000000])});
    assert.strictEqual(need(r, 0, 0).wallerCount, 2);
});

check('(c2) RCL8 at 10M+ with a live threat keeps the uncapped count', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    global.INTEL = {W1N1: {threat: 5}};
    const r = room({ramparts: ramparts([12000000, 12000000])});
    assert.strictEqual(need(r, 0, 0).wallerCount, 2);
});

check('(d) RCL8 nuke plan wanting 3 wallers keeps 3 (cap does not apply)', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    cfg.short = 4;
    const r = room({ramparts: ramparts([12000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.nukeBand, 'soon');
    assert.strictEqual(res.wallerCount, 3);
});

check('(e) non-RCL8 with storage >= 150k still gets the general cap of 2', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    const r = room({controller: {level: 6, my: true}, level: 6, ramparts: ramparts([12000000, 12000000])});
    assert.strictEqual(need(r, 0, 0).wallerCount, 2);
});

check('(f) applyLowIncomeWallerCap still caps a low-spare at-target room to 1', () => {
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 1, 5, null, true), 1);
    reset();
    cfg.target = 5000000;
    cfg.spend = 1;
    const r = room({ramparts: ramparts([6000000, 6000000])});
    assert.strictEqual(need(r, 5, 5).wallerCount, 1);
});

check('(g) peaceful RCL8 at 10M+, not low storage, band bump 3 -> 2 and still pumping', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    cfg.band = 2;
    const r = room({ramparts: ramparts([12000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.wallerCount, 2);
    assert.strictEqual(res.pumping, true);
    assert.ok(res.wallerCount > 0, 'still pumping');
});

check('(h) peaceful RCL8 at 10M+, warehouse 36k -> 1 waller, never 0', () => {
    reset();
    cfg.target = 10000000;
    cfg.spend = 1;
    cfg.storage = 36000;
    const r = room({ramparts: ramparts([12000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.wallerCount, 1);
    assert.ok(res.wallerCount > 0, 'never 0 at the baseline');
});

check('(i) peaceful RCL8 under 10M, warehouse 36k -> 1 (low storage), still hungry', () => {
    reset();
    cfg.target = 10000000;
    cfg.spend = 1;
    cfg.storage = 36000;
    const r = room({ramparts: ramparts([2000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.hungry, true);
    assert.strictEqual(res.wallerCount, 1);
});

check('(j) peaceful RCL8 at 10M+, warehouse 84k -> 1 waller, never 0', () => {
    reset();
    cfg.target = 10000000;
    cfg.spend = 1;
    cfg.storage = 84000;
    const r = room({ramparts: ramparts([12000000, 12000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.wallerCount, 1);
    assert.ok(res.wallerCount > 0, 'never 0 at the baseline');
});

check('(k) peaceful RCL8 at 10M+, warehouse exactly 150k -> 2 (not under the cap)', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    cfg.storage = 150000;
    const r = room({ramparts: ramparts([10500000, 12000000, 11000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.wallerCount, 2);
});

check('(l) peaceful RCL8 at 10M+, warehouse 149999 -> 1', () => {
    reset();
    cfg.target = 20000000;
    cfg.spend = 3;
    cfg.storage = 149999;
    const r = room({ramparts: ramparts([10500000, 12000000, 11000000])});
    const res = need(r, 0, 0);
    assert.strictEqual(res.wallerCount, 1);
    assert.ok(res.wallerCount > 0, 'never 0 at the baseline');
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
