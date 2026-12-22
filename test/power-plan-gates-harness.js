const assert = require('assert');
const path = require('path');
const plan = require(path.join(__dirname, '../default/modules/powerPlan.js'));

function testSpawnGate() {
    assert.strictEqual(plan.operateSpawnFires({threatLevel: 2, busySpawns: 0, queueDepth: 0}), true,
        'threat 2 always fires');
    assert.strictEqual(plan.operateSpawnFires({threatLevel: 0, busySpawns: 1, queueDepth: 0}), true,
        'a busy spawn fires');
    assert.strictEqual(plan.operateSpawnFires({threatLevel: 0, busySpawns: 0, queueDepth: 2}), true,
        'a queued spawn fires');
    assert.strictEqual(plan.operateSpawnFires({threatLevel: 0, busySpawns: 0, queueDepth: 0}), false,
        'idle and quiet does not fire');
}

function testPowerGate() {
    assert.strictEqual(plan.operatePowerFires({canProcessPower: true, powerAvailable: 50}), true,
        'processing room with stock fires');
    assert.strictEqual(plan.operatePowerFires({canProcessPower: true, powerAvailable: 0}), false,
        'no power stock does not fire');
    assert.strictEqual(plan.operatePowerFires({canProcessPower: false, powerAvailable: 50}), false,
        'non-processing room does not fire');
}

testSpawnGate();
testPowerGate();
console.log('power plan gates ok');
