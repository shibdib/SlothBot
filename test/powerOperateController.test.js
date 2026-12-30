'use strict';

// Regression test: OPERATE_CONTROLLER casting must exist in the operator role
// and its eligibility gate must be enforced.

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const plan = require(path.join(root, 'default', 'modules', 'powerPlan.js'));
const operatorText = fs.readFileSync(path.join(root, 'default', 'roles', 'powerRole.operator.js'), 'utf8');
const bodyText = fs.readFileSync(path.join(root, 'default', 'modules', 'bodies', 'bodyEconomic.js'), 'utf8');
const govText = fs.readFileSync(path.join(root, 'default', 'modules', 'module.energyGovernor.js'), 'utf8');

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
    assert.strictEqual(plan.operateControllerFires(withOverride({effectTicks: 9})), true);
    assert.strictEqual(plan.operateControllerFires(withOverride({carriedOps: 200, opsCost: undefined})), true);
}

function testGateRejectsIneligibleRooms() {
    assert.strictEqual(plan.operateControllerFires(withOverride({controllerLevel: 7})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({upgradeBlocked: true})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({threatLevel: 3})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({carriedOps: 199})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({carriedOps: 199, opsCost: undefined})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({effectTicks: 10})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({consumerCapacity: 0})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({storageEnergy: 240000})), false);
    assert.strictEqual(plan.operateControllerFires(withOverride({governorSurplus: false})), false);
}

// upgradeBlocked on a controller is ticks remaining, not an absolute tick.
// A realistic remaining value must block the cast even when Game.time is huge.
function testUpgradeBlockedIsTicksRemaining() {
    const gameTime = 1000000;
    const remaining = 500;
    // The old comparison (remaining > Game.time) was false for this value.
    assert.strictEqual(remaining > gameTime, false);
    assert.strictEqual(plan.controllerUpgradeBlocked(remaining), true);
    assert.strictEqual(plan.controllerUpgradeBlocked(0), false);
    assert.strictEqual(plan.controllerUpgradeBlocked(undefined), false);
    assert.strictEqual(
        plan.operateControllerFires(withOverride({upgradeBlocked: plan.controllerUpgradeBlocked(remaining)})),
        false);
    assert.strictEqual(
        plan.operateControllerFires(withOverride({upgradeBlocked: plan.controllerUpgradeBlocked(0)})),
        true);
    assert.ok(/controllerUpgradeBlocked\(controller\.upgradeBlocked\)/.test(operatorText),
        'tryOperateController must use the ticks-remaining helper');
    assert.ok(!/upgradeBlocked \|\| 0\) > Game\.time/.test(operatorText),
        'upgradeBlocked must not be compared with Game.time');
}

function testEffectActivePredicate() {
    assert.strictEqual(plan.controllerOpActive(0), false);
    assert.strictEqual(plan.controllerOpActive(undefined), false);
    assert.strictEqual(plan.controllerOpActive(50), true);
    assert.strictEqual(plan.OPERATE_CONTROLLER_OPS_COST, 200);
}

function lastPowerInPlan(name) {
    const match = operatorText.match(new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\];'));
    assert.ok(match, name + ' exists');
    const powers = match[1].match(/PWR_[A-Z_]+/g) || [];
    return powers[powers.length - 1];
}

function testOperatorRoleWiresCasting() {
    assert.ok(/function tryOperateController\(powerCreep\)/.test(operatorText),
        'tryOperateController must exist in powerRole.operator.js');
    assert.ok(/module\.exports\.tryOperateController = tryOperateController;/.test(operatorText),
        'tryOperateController must be exported');
    assert.strictEqual(lastPowerInPlan('ECO_PLAN'), 'PWR_OPERATE_CONTROLLER');
    assert.strictEqual(lastPowerInPlan('GENERALIST_PLAN'), 'PWR_OPERATE_CONTROLLER');

    const ecoStart = operatorText.indexOf('function doEcoWork');
    const labStart = operatorText.indexOf('function doLabWork', ecoStart);
    assert.ok(ecoStart !== -1 && labStart !== -1, 'doEcoWork exists');
    const ecoText = operatorText.slice(ecoStart, labStart);
    assert.ok(ecoText.indexOf('tryExtensions(powerCreep)') !== -1);
    assert.ok(ecoText.indexOf('tryOperateController(powerCreep)') !== -1);
    assert.ok(ecoText.indexOf('tryExtensions(powerCreep)') < ecoText.indexOf('tryOperateController(powerCreep)'),
        'operate controller comes after extensions in doEcoWork');
}

function testGovernorAndPlannerWiring() {
    assert.ok(govText.indexOf('function controllerSurplusAllowed') !== -1);
    assert.ok(govText.indexOf('controllerSurplusAllowed: controllerSurplusAllowed') !== -1);
    assert.ok(govText.indexOf('controllerSurplusFloor: controllerSurplusFloor') !== -1);
    assert.ok(bodyText.indexOf('controllerOpActive(controllerOpTicks(room))') !== -1,
        'planUpgraderNeed reads the effect');
    assert.ok(bodyText.indexOf('!funnelSpendHeld(room)') !== -1,
        'planUpgraderNeed respects the funnel hold');
}

const tests = [
    testGateAcceptsEligibleRoom,
    testGateRejectsIneligibleRooms,
    testUpgradeBlockedIsTicksRemaining,
    testEffectActivePredicate,
    testOperatorRoleWiresCasting,
    testGovernorAndPlannerWiring,
];

if (typeof test === 'function') {
    for (const t of tests) test(t.name, t);
} else {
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
}
