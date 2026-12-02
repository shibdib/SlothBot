'use strict';
/*
 * Low-income / no-remote RCL8 economy mode. Plain Node, no Screeps VM.
 * Real spawnFlow, bodyEconomic, module.colonyProfile, and module.energyGovernor;
 * the rest are stubbed in memory (Module._load hook).
 * Run: node test/low-income-economy-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');

global.CREEP_LIFE_TIME = 1500;
global.WORK = 'work';
global.CARRY = 'carry';
global.MOVE = 'move';
global.BODYPART_COST = {work: 100, carry: 50, move: 50};
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.STRUCTURE_LINK = 'link';
global.Memory = {};

const LINK_OBJECTS = {
    HUB: {structureType: 'link'},
    L1: {structureType: 'link'},
    L2: {structureType: 'link'},
};
global.Game = {
    time: 1000,
    rooms: {},
    map: {describeExits: () => ({})},
    getObjectById: (id) => LINK_OBJECTS[id] || null,
};

const stubs = {
    bodyHelpers: {
        colonyRoadsBuilt: () => true,
        maxBodyNonMoveParts: () => 32,
        clampWorkCarryPair: (w, c) => ({work: w, carry: c}),
        roomHasCriticalBuildSites: () => false,
        roomInSpawnRecovery: () => false,
        roomSpawnEnergyStuck: () => false,
        isColonyEarlyRush: () => false,
        liveControllerLink: () => null,
        liveControllerContainer: () => null,
        roomHasLiveTowTruck: () => false,
        roomCanTowWeight: () => true,
        roomHasOffPadImmobileHarvester: () => false,
        roomHasOffPadImmobileUpgrader: () => false,
        sourceHasOnPadHarvester: () => false,
        roomNeedsRcl3StructureDump: () => false,
    },
    powerSpec: {getRegenSourceOperatorForRoom: () => null},
    harvestCpu: {},
    hcUtils: {roomNameToWorld: () => ({x: 0, y: 0})},
    'tools.profiler': {registerObject() {}, registerClass() {}},
};

const mapped = {
    spawnFlow: path.join(ROOT, 'default', 'modules', 'spawning', 'spawnFlow.js'),
    'module.colonyProfile': path.join(ROOT, 'default', 'modules', 'module.colonyProfile.js'),
    'module.energyGovernor': path.join(ROOT, 'default', 'modules', 'module.energyGovernor.js'),
    bodyEconomic: path.join(ROOT, 'default', 'modules', 'bodies', 'bodyEconomic.js'),
};

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    if (Object.prototype.hasOwnProperty.call(mapped, request)) {
        return realLoad.call(this, mapped[request], parent, isMain);
    }
    return realLoad.apply(this, arguments);
};

const flow = require('spawnFlow');
const profile = require('module.colonyProfile');
const gov = require('module.energyGovernor');
const body = require('bodyEconomic');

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

function ramparts(minHits) {
    return [{hits: minHits}, {hits: minHits + 100000}];
}

let tick = 1000;

/**
 * One RCL8 room. Each call moves the clock so per-tick caches (profile, spend
 * grade, low-income) never leak between scenarios.
 */
function mkRoom(name, o) {
    tick += 100;
    global.Game.time = tick;
    const room = {
        name: name,
        level: 8,
        controller: {my: true, level: 8},
        storage: {store: {energy: o.storage}},
        terminal: {store: {energy: o.terminal}},
        sources: [
            {memory: {link: o.linked ? 'L1' : undefined}},
            {memory: {link: o.linked ? 'L2' : undefined}},
        ],
        memory: {forceRole: o.role || 'frontier', hubLink: o.linked ? 'HUB' : undefined},
        energyInfo: {spareIncome: o.spare, flowSpare: o.spare, trend: 0, flowStressed: false},
        energyDiag: {upgradeExpense: 1},
        hostileCreeps: [],
        ramparts: ramparts(o.minHits),
        nuker: {store: {getFreeCapacity: () => 300000}},
        energyAvailable: 12000,
        energyCapacityAvailable: 12900,
        _rawEnergy: o.storage + o.terminal,
        _rawEnergyTick: tick,
    };
    global.MY_ROOMS = [name];
    global.Game.rooms = {};
    global.Game.rooms[name] = room;
    global.ROOM_REMOTE_TARGETS = {};
    if (o.remotes) global.ROOM_REMOTE_TARGETS[name] = [{room: 'E9S9'}];
    return room;
}

function wallerGen(room) {
    return {
        room: room,
        role: 'waller',
        energyAmount: 12900,
        creepInfo: {},
        spareIncome: room.energyInfo.spareIncome,
        trend: 0,
        flowScale: () => 1,
    };
}

// ---------------------------------------------------------------------------
// Pure predicate
// ---------------------------------------------------------------------------

check('lowIncomeFromSignals: no-remote RCL8 is low-income at any stock', () => {
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 8, hasStorage: true, noRemotes: true, usable: 3, spareIncome: 50}), true);
});

check('lowIncomeFromSignals: remote-fed energyState 2 with spare is not', () => {
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 8, hasStorage: true, noRemotes: false, usable: 2, spareIncome: 25}), false);
});

check('lowIncomeFromSignals: poor and under the accrual floor is low-income even with remotes', () => {
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 8, hasStorage: true, noRemotes: false, usable: 1, spareIncome: 5}), true);
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 8, hasStorage: true, noRemotes: false, usable: 0, spareIncome: 10}), false,
        'spare at the floor is not under it');
});

check('lowIncomeFromSignals: pre-storage and early rooms never qualify', () => {
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 3, hasStorage: false, noRemotes: true, usable: 0, spareIncome: 0}), false);
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 4, hasStorage: true, noRemotes: true, usable: 0, spareIncome: 50}), false);
    assert.strictEqual(flow.lowIncomeFromSignals({rcl: 8, hasStorage: false, noRemotes: false, usable: 0, spareIncome: 0}), false);
});

check('rcl8UpgradeWorkFromSignals: low income holds the 1-WORK drip until spare is real', () => {
    const base = {
        rcl: 8, govOn: true, funnelActive: false, flowStressed: false, trend: 0,
        atRawTarget: true, spareIncome: 8, currentUpgrade: 6, recovery: false,
    };
    assert.ok(flow.rcl8UpgradeWorkFromSignals(base) > 1, 'unchanged without the flag');
    assert.strictEqual(flow.rcl8UpgradeWorkFromSignals(Object.assign({}, base, {lowIncome: true})), 1);
    const rich = Object.assign({}, base, {lowIncome: true, spareIncome: 30, currentUpgrade: 0});
    assert.ok(flow.rcl8UpgradeWorkFromSignals(rich) > 1, 'real surplus still grows the body');
});

check('applyLowIncomeWallerCap: low income caps to 1 even when not at target', () => {
    assert.strictEqual(body.applyLowIncomeWallerCap(3, 0, 50, null, false, true), 1);
    assert.strictEqual(body.applyLowIncomeWallerCap(3, 0, 50, {count: 3}, false, true), 3, 'nuke plan keeps the count');
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 0, 50, null, false, false), 2, 'unchanged without the flag');
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 1, 5, null, true), 1, 'existing at-target cap');
});

// ---------------------------------------------------------------------------
// No-remote RCL8 room, ~20 e/t harvest, 67k warehouse, ramparts under 10M
// ---------------------------------------------------------------------------

const poor = mkRoom('E36S13', {storage: 32670, terminal: 35000, spare: -0.83, minHits: 2770000, linked: true, remotes: false});

check('poor room: no assigned remotes and low-income', () => {
    assert.strictEqual(profile.roomHasNoRemotes(poor), true);
    assert.strictEqual(flow.roomLowIncomeEconomy(poor), true);
});

check('poor room: raw target is the no-remote floor, not 250k', () => {
    const target = profile.rawEnergyTarget(poor);
    assert.strictEqual(target, profile.NO_REMOTE_RAW_TARGET);
    assert.ok(target >= 80000 && target <= 100000, 'target ' + target);
});

check('poor room: stepWant is true below the floor and false once comfortably above it', () => {
    const target = profile.rawEnergyTarget(poor);
    assert.strictEqual(gov.stepWant(false, 50000, target), true, 'under the floor asks for a top-up');
    assert.strictEqual(gov.stepWant(true, 64000, target), true, 'a latched request holds until the exit');
    assert.strictEqual(gov.stepWant(false, 120000, target), false, 'well above the floor does not ask');
    assert.strictEqual(gov.stepWant(true, 120000, target), false, 'a latched request lets go once above');
});

check('poor room: spend grade is measured against the reachable floor', () => {
    assert.ok(flow.usableEnergyState(poor) <= 1);
    assert.strictEqual(poor._rawEnergy < 80000 * 1.0 + 1, true);
});

check('poor room: RCL8 upgrader stays at 1 WORK', () => {
    assert.strictEqual(flow.rcl8SurplusUpgradeWork(poor), 1);
});

check('poor room: waller body drips at 2 WORK while ramparts are under target', () => {
    assert.strictEqual(body.wallerShouldDrip(poor, -0.83), true);
    const built = body.builders.waller(wallerGen(poor));
    assert.strictEqual(built.work, body.WALLER_DRIP_WORK);
    assert.ok(built.carry <= 2);
});

check('poor room: an armed hostile or a nuke keeps the full waller body', () => {
    poor.hostileCreeps = [{}];
    assert.strictEqual(body.wallerLowIncomeDrip(poor), false);
    poor.hostileCreeps = [];
    poor.memory.nuke = 5000;
    assert.strictEqual(body.wallerLowIncomeDrip(poor), false);
    delete poor.memory.nuke;
    assert.strictEqual(body.wallerLowIncomeDrip(poor), true);
});

check('poor room: linked no-remote hauler is lean, not a max 32C body', () => {
    assert.strictEqual(body.roomHomeLinked(poor), true);
    assert.strictEqual(body.leanHaulerMode(poor), true);
    const built = body.builders.hauler({room: poor, energyAmount: 2500});
    assert.strictEqual(built.carry, body.LEAN_HAULER_CARRY);
    assert.ok(built.carry >= 4 && built.carry <= 8);
});

check('poor room: processPower, factory burn, and nuker fill are all closed', () => {
    assert.strictEqual(flow.roomCanProcessPower(poor), false);
    assert.strictEqual(flow.roomCanBurnSurplus(poor), false);
    assert.strictEqual(flow.roomCanFillNuker(poor), false);
    assert.strictEqual(flow.roomCanAffordNukerEnergy(poor, 1000), false);
    assert.strictEqual(flow.roomWantsNukerEnergy(poor), false);
});

// ---------------------------------------------------------------------------
// No-remote room that is rich: the sink gates stay closed by mode, not by stock
// ---------------------------------------------------------------------------

const rich = mkRoom('E36S14', {storage: 200000, terminal: 0, spare: 30, minHits: 12000000, linked: true, remotes: false});

check('rich no-remote room: still low-income, sinks closed even above the floor', () => {
    assert.strictEqual(flow.roomLowIncomeEconomy(rich), true);
    assert.ok(flow.usableEnergyState(rich) >= 3);
    assert.strictEqual(flow.roomCanFillNuker(rich), false);
    assert.strictEqual(flow.roomCanBurnSurplus(rich), false);
    assert.strictEqual(flow.roomCanProcessPower(rich), false);
});

// ---------------------------------------------------------------------------
// Unlinked low-income room: the hauler rule does not change
// ---------------------------------------------------------------------------

const unlinked = mkRoom('E36S15', {storage: 32670, terminal: 35000, spare: -0.83, minHits: 2770000, linked: false, remotes: false});

check('unlinked no-remote room keeps the max hauler', () => {
    assert.strictEqual(flow.roomLowIncomeEconomy(unlinked), true);
    assert.strictEqual(body.roomHomeLinked(unlinked), false);
    assert.strictEqual(body.leanHaulerMode(unlinked), false);
    assert.strictEqual(body.builders.hauler({room: unlinked, energyAmount: 2500}).carry, 32);
});

// ---------------------------------------------------------------------------
// Remote-fed, energyState 2 room: unchanged
// ---------------------------------------------------------------------------

const fed = mkRoom('E44S21', {storage: 200000, terminal: 60000, spare: 25, minHits: 2770000, linked: true, remotes: true});

check('remote-fed room: frontier raw target stays 250k', () => {
    assert.strictEqual(profile.roomHasNoRemotes(fed), false);
    assert.strictEqual(profile.rawEnergyTarget(fed), 250000);
});

check('remote-fed room: not low-income at energyState 2', () => {
    assert.strictEqual(flow.usableEnergyState(fed), 2);
    assert.strictEqual(flow.roomLowIncomeEconomy(fed), false);
});

check('remote-fed room: max hauler is still allowed', () => {
    assert.strictEqual(body.leanHaulerMode(fed), false);
    assert.strictEqual(body.builders.hauler({room: fed, energyAmount: 2500}).carry, 32);
});

check('remote-fed room: waller drip still needs at-target ramparts and low spare', () => {
    assert.strictEqual(body.wallerShouldDrip(fed, 5), false, 'ramparts under target, no drip');
    assert.strictEqual(body.wallerShouldDrip(fed, 25), false, 'spare is not low');
    fed.ramparts = ramparts(12000000);
    assert.strictEqual(body.wallerShouldDrip(fed, 5), true, 'at target with low spare still drips');
    assert.strictEqual(body.wallerShouldDrip(fed, 25), false);
    fed.ramparts = ramparts(2770000);
    assert.ok(body.builders.waller(wallerGen(fed)).work > body.WALLER_DRIP_WORK, 'full waller body');
});

check('remote-fed room: nuker fill follows today\'s surplus gate', () => {
    const wealthy = mkRoom('E44S22', {storage: 400000, terminal: 0, spare: 25, minHits: 12000000, linked: true, remotes: true});
    assert.strictEqual(flow.roomLowIncomeEconomy(wealthy), false);
    assert.strictEqual(flow.roomCanFillNuker(wealthy), true);
});

check('remote-fed core room keeps the 180k target', () => {
    const core = mkRoom('E44S23', {storage: 100000, terminal: 0, spare: 25, minHits: 12000000, linked: true, remotes: true, role: 'core'});
    assert.strictEqual(profile.rawEnergyTarget(core), 180000);
});

check('no-remote core room gets the lower floor', () => {
    const core = mkRoom('E44S24', {storage: 100000, terminal: 0, spare: 25, minHits: 12000000, linked: true, remotes: false, role: 'core'});
    assert.strictEqual(profile.rawEnergyTarget(core), profile.NO_REMOTE_RAW_TARGET);
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
