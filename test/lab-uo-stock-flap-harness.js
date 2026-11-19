'use strict';
/**
 * Regression harness for PR #107: an empire-filled UO must not flap the lab picker.
 * Covers default/modules/module.labController.js: empireStockWouldHalt,
 * empireStockWouldSkip, and the findProducible skip.
 * Plain Node. Stubs live in memory only (Module._load hook).
 * Run: node test/lab-uo-stock-flap-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

// Ambient Screeps globals read by module.labController.js.
global.CREEP_LIFE_TIME = 1500;
global.TERMINAL_COOLDOWN = 10;
global.LAB_REACTION_MINERAL = 5;
global.REACTION_AMOUNT = 10000;
global.BOOST_AMOUNT = () => 50000;
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_GHODIUM = 'G';
global.BASE_MINERALS = ['H', 'O', 'U', 'L', 'K', 'Z', 'X'];
global.BASE_COMPOUNDS = ['OH', 'UO', 'UL', 'ZK', 'G'];
global.BOOST_COMPONENTS = {UO: ['U', 'O'], UHO2: ['UO', 'OH'], XLHO2: ['LHO2', 'X']};
global.LAB_WAR_PRIORITY = ['XLHO2'];
global.LAB_PEACE_PRIORITY = ['XLHO2'];
global.HOSTILES = [];
global.log = {a() {}, e() {}, w() {}, i() {}};
global.roomLink = (name) => name;
global.Game = {rooms: {}, time: 1000, getObjectById: () => null};
global.Memory = {creeps: {}};

// Per-case fixture state read by the in-memory stubs.
const S = {keep: {}, empire: {}};

const stubs = {
    'tools.profiler': {
        registerClass() {},
        registerFN(fn) { return fn; },
    },
    termKeep: {
        getRoomKeepAmount: (room, res) => S.keep[res] || 0,
        warehouseAmount: (room, res) => (room && room._warehouse && room._warehouse[res]) || 0,
        warehouseEmpireAmount: (res) => S.empire[res] || 0,
    },
    'module.reactionPlan': {
        empireStockFilled(amount, cutoff) { return cutoff > 0 && amount >= cutoff; },
        soonestReactionCooldown: () => 0,
        chainUses: () => false,
        keepMakingPrecursor: () => false,
        planHubSetup: (labs, components) => (components ? components.slice() : null),
        claimExpired: () => false,
        boostUntilFor: () => 0,
        isSlowReaction: () => false,
        chooseReagentPair: () => null,
        secondReagentPair: () => null,
        SPIN_REAGENT_CAP: 2,
        NUKER_G_BATCH: 5,
        nukerGhodiumTarget: () => null,
    },
    siegeReserve: {
        combatPriorityActive: () => false,
        orderLabPriority: (list) => list,
        activeStagingRoom: () => null,
        waveAmount: () => 0,
        nukerGhodiumState: () => ({onHand: 0, unfilled: 0}),
        HEAL_WAVE: 0,
    },
    'module.reactionGovernor': {
        isCombatResource: (res) => res === 'XLHO2',
        setpoint: () => 0,
        intermediateInDemand: () => false,
        intermediateReserve: () => 0,
        stagingDeficits: () => ({}),
        assignedBoost: () => null,
        combatSellKeep: () => 0,
    },
    'module.energyGovernor': {
        roomInEnergyRecovery: () => false,
    },
};

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

let LabManager = null;
try {
    LabManager = require(path.join(__dirname, '..', 'default', 'modules', 'module.labController.js'));
} catch (e) {
    console.log('FAIL load module.labController.js: ' + e.message);
    process.exit(1);
}

let failed = 0;
function freshCase() {
    S.keep = {};
    S.empire = {};
    Game.time += 100; // drops the empireAmount TTL cache between cases
}
function check(name, fn) {
    freshCase();
    try {
        fn();
        console.log('PASS ' + name);
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ' - ' + e.message);
    }
}
function setEmpireUO(amount) {
    S.empire.UO = amount;
    Game.time += 100;
}
function makeManager(roomName, warehouseUO) {
    const room = {
        name: roomName,
        level: 8,
        memory: {},
        factory: null,
        labs: [],
        _warehouse: {UO: warehouseUO},
    };
    const mgr = new LabManager(room);
    mgr.getProductionCutoff = () => 6000;
    return {mgr, room};
}

check('UO at 7390 over cutoff 6000 halts, skips, and picker returns null', () => {
    setEmpireUO(7390);
    const {mgr, room} = makeManager('E43S22', 2000);
    assert.strictEqual(mgr.empireAmount('UO'), 7390);
    assert.strictEqual(mgr.empireStockWouldHalt(room, 'UO'), true, 'halt at 7390');
    assert.strictEqual(mgr.empireStockWouldSkip(room, 'UO'), true, 'skip at 7390');
    const made = mgr.findProducible(room, 'UO', true, true);
    assert.strictEqual(made, null, 'findProducible should skip filled UO, got ' + made);
});

check('resume hysteresis: exactly 90% keeps skip, below 90% releases', () => {
    const {mgr, room} = makeManager('E43S22', 1000);

    setEmpireUO(5400);
    assert.strictEqual(mgr.empireAmount('UO'), 5400);
    assert.strictEqual(mgr.empireStockWouldHalt(room, 'UO'), false, 'halt false at exactly 90%');
    assert.strictEqual(mgr.empireStockWouldSkip(room, 'UO'), true, 'skip still true at exactly 90%');

    setEmpireUO(5399);
    assert.strictEqual(mgr.empireAmount('UO'), 5399);
    assert.strictEqual(mgr.empireStockWouldHalt(room, 'UO'), false, 'halt false below 90%');
    assert.strictEqual(mgr.empireStockWouldSkip(room, 'UO'), false, 'skip false below 90%');
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
