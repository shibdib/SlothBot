'use strict';
/**
 * Regression harness for PR #111: RCL8 low-income waller cap and drip.
 * Covers default/modules/bodies/bodyEconomic.js. Plain Node. Stubs live in
 * memory only (Module._load hook).
 * Run: node test/waller-scale-harness.js
 */
const assert = require('assert');
const path = require('path');
const Module = require('module');

const stubs = {
    bodyHelpers: {
        colonyRoadsBuilt: () => false,
        maxBodyNonMoveParts: () => 25,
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
    powerSpec: {
        getRegenSourceOperatorForRoom: () => null,
    },
    harvestCpu: {},
    spawnFlow: {
        ENERGY_ACCRUAL_FLOOR: 10,
        upgraderFeedWorkCap: () => undefined,
        usableEnergyState: (room) => (room && room._grade) || 0,
        barrierEnergyState: (room) => (room && room._barrier) || 0,
        spawnEnergyHungry: () => false,
        rcl8SurplusUpgradeWork: () => 1,
        barrierHitsTarget: (room) => (room && room._target) || 200000,
    },
};

const realLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return realLoad.apply(this, arguments);
};

let body = null;
try {
    body = require(path.join(__dirname, '..', 'default', 'modules', 'bodies', 'bodyEconomic.js'));
} catch (e) {
    console.log('FAIL load bodyEconomic.js: ' + e.message);
    process.exit(1);
}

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

check('drip constant and low-income spare threshold are exported', () => {
    assert.strictEqual(body.WALLER_DRIP_WORK, 2);
    assert.strictEqual(body.WALLER_LOW_INCOME_SPARE, 10);
});

check('low spare with seal at target caps the waller count to 1', () => {
    assert.strictEqual(body.applyLowIncomeWallerCap(1, 0, 5, null, true), 1);
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 0, 5, null, true), 1);
    assert.strictEqual(body.applyLowIncomeWallerCap(3, 1, 0, null, true), 1);
});

check('no cap when the seal is thin, income is surplus, spend is high, or a nuke plan exists', () => {
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 0, 5, null, false), 2, 'thin seal');
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 0, 20, null, true), 2, 'surplus income');
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 2, 5, null, true), 2, 'high spend');
    assert.strictEqual(body.applyLowIncomeWallerCap(2, 0, 5, {count: 2}, true), 2, 'nuke plan');
});

check('drip when ramparts are at target and spare is under 10', () => {
    const roomSafe = {
        ramparts: [{hits: 1049901}, {hits: 2000000}],
        _target: 200000,
    };
    assert.ok(body.wallerRampartsAtTarget(roomSafe));
    assert.ok(body.wallerShouldDrip(roomSafe, 5));
    assert.ok(!body.wallerShouldDrip(roomSafe, 10), 'spare 10 is not low');
    assert.ok(!body.wallerShouldDrip(roomSafe, 15));
});

check('no drip while min ramparts are under target', () => {
    const roomThin = {
        ramparts: [{hits: 50000}, {hits: 2000000}],
        _target: 200000,
    };
    assert.ok(!body.wallerRampartsAtTarget(roomThin));
    assert.ok(!body.wallerShouldDrip(roomThin, 0), 'do not drip while min hits are under target');
});

console.log(failed ? 'FAILED ' + failed : 'ALL TESTS PASSED');
process.exit(failed ? 1 : 0);
