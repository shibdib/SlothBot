'use strict';

// Regression test: OPERATE_CONTROLLER casting must exist in the operator role
// and its eligibility gate must be enforced.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const plan = require('../default/modules/powerPlan');

const eligible = {
    controllerLevel: 8,
    upgradeBlocked: false,
    threatLevel: 0,
    effectTicks: 0,
    carriedOps: 200,
    opsCost: 200,
    consumerCapacity: 1,
    storageEnergy: 300000,
    surplusFloor: 240000,
    governorSurplus: true,
};

function withOverride(patch) {
    return Object.assign({}, eligible, patch);
}

function testGateAcceptsEligibleRoom() {
    assert.strictEqual(plan.operateControllerFires(eligible), true);
}

function testGateRejectsIneligibleRooms() {
    assert.strictEqual(plan.operateControllerFires(withOverride({controllerLevel: 7})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({upgradeBlocked: true})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({threatLevel: 3})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({carriedOps: 199})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({effectTicks: 10})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({consumerCapacity: 0})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({storageEnergy: 240000})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({governorSurplus: false})), false);
}

function testEffectActivePredicate() {
    assert.strictEqual(plan.controllerOpActive(0), false);
    assert.strictEqual(plan.controllerOpActive(undefined), false);
    assert.strictEqual(plan.controllerOpActive(50), true);
}

function testOperatorRoleWiresCasting() {
    const src = fs.readFileSync(
        path.join(__dirname, '..', 'default', 'roles', 'powerRole.operator.js'), 'utf8');
    assert.ok(/function tryOperateController\(powerCreep\)/.test(src),
        'tryOperateController must exist in powerRole.operator.js');
    assert.ok(/PWR_OPERATE_CONTROLLER, max: 1\}/.test(src),
        'OPERATE_CONTROLLER must be in a power plan');
    assert.ok(/tryOperateController\(powerCreep\)\) return true;/.test(src),
        'tryOperateController must be called from doEcoWork');
}

const tests = [
    testGateAcceptsEligibleRoom,
    testGateRejectsIneligibleRooms,
    testEffectActivePredicate,
    testOperatorRoleWiresCasting,
];

let failed = 0;
for (const t of tests) {
    try {
        t();
        console.log('ok - ' + t.name);
    } catch (e) {
        failed++;
        console.error('not ok - ' + t.name + ': ' + e.message);
    }
}
if (failed) {
    process.exitCode = 1;
} else {
    console.log('test: regression test passes');
}
