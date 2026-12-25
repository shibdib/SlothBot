'use strict';
/*
 * Harness for operateLabFires / labFlagBlocked in default/modules/powerPlan.js.
 * Run: node test/powerLabFires-harness.js (exit 0 = pass).
 */
const assert = require('assert');
const path = require('path');
const plan = require(path.join(__dirname, '../default/modules/powerPlan.js'));

let failed = 0;
function check(name, fn) {
    try {
        fn();
    } catch (e) {
        failed++;
        console.log('FAIL ' + name + ': ' + e.message);
    }
}

const ready = {
    isUnboost: false,
    isReagent: false,
    isBoostClaimed: false,
    isPaused: false,
    wrongMineral: false,
    hasFreeCapacity: true,
    hubReagentsReady: true,
};

check('healthy output lab with ready hub fires', () => {
    assert.strictEqual(plan.operateLabFires(ready), true);
});

check('unboost lab does not fire', () => {
    assert.strictEqual(plan.operateLabFires(Object.assign({}, ready, {isUnboost: true})), false);
});

check('full output lab does not fire', () => {
    assert.strictEqual(plan.operateLabFires(Object.assign({}, ready, {hasFreeCapacity: false})), false);
});

check('dry hub does not fire', () => {
    assert.strictEqual(plan.operateLabFires(Object.assign({}, ready, {hubReagentsReady: false})), false);
});

check('labFlagBlocked reads the same flags', () => {
    assert.strictEqual(plan.labFlagBlocked({unboost: 1}), true);
    assert.strictEqual(plan.labFlagBlocked({itemNeeded: 'L'}), true);
    assert.strictEqual(plan.labFlagBlocked({}), false);
    assert.strictEqual(plan.labFlagBlocked(undefined), false);
});

if (failed) {
    console.log(failed + ' check(s) failed');
    process.exit(1);
}
console.log('powerLabFires-harness: all checks passed');
process.exit(0);
