'use strict';
/**
 * Regression harness for PR #108: setupProduction must refuse a compound that
 * empireStockWouldSkip would halt, so an assigned UO cannot replace an
 * in-progress GH2O. Covers default/modules/module.labController.js.
 * Plain Node. Stubs live in memory only (Module._load hook).
 * Run: node test/lab-uo-retarget-skip-harness.js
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
    // labController's live-claim guard reads this. No claims in these cases.
    'module.boostClaim': {
        isLocked: () => false,
        clearClaim: () => {},
        sweep: () => 'clear',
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
function makeCase(roomName, warehouseUO, producing) {
    const room = {
        name: roomName,
        level: 8,
        memory: {producingBoost: producing},
        factory: null,
        labs: [],
        _warehouse: {UO: warehouseUO},
    };
    const mgr = new LabManager(room);
    mgr.getProductionCutoff = () => 6000;
    const hub = [{id: 'a', memory: {}}, {id: 'b', memory: {}}];
    return {mgr, room, hub};
}

check('setupProduction refuses assigned UO when empire is already filled', () => {
    setEmpireUO(7390);
    S.keep.UO = 0;
    const {mgr, room, hub} = makeCase('E39S16', 48, 'GH2O');
    assert.strictEqual(mgr.empireStockWouldSkip(room, 'UO'), true, 'precondition: skip at 7390');
    mgr.setupProduction(hub, 'UO', room);
    assert.strictEqual(room.memory.producingBoost, 'GH2O', 'must not replace GH2O with empire-filled UO');
    assert.ok(!room.memory.labProductionWaiting || room.memory.labProductionWaiting.boost !== 'UO',
        'must not leave a UO wait behind');
});

check('setupProduction still starts UO once empire is below the resume line', () => {
    setEmpireUO(5399);
    S.keep.UO = 0;
    const {mgr, room, hub} = makeCase('E39S16', 48, 'GH2O');
    assert.strictEqual(mgr.empireStockWouldSkip(room, 'UO'), false, 'precondition: no skip at 5399');
    mgr.setupProduction(hub, 'UO', room);
    assert.strictEqual(room.memory.producingBoost, 'UO', 'UO should start below the resume line');
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
