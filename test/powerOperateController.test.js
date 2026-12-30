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
'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const Module = require('module');

function run() {
    const root = path.join(__dirname, '..');
    const powerPlan = require(path.join(root, 'default', 'modules', 'powerPlan.js'));
    const energyGovernor = require(path.join(root, 'default', 'modules', 'module.energyGovernor.js'));
    const operatorText = fs.readFileSync(path.join(root, 'default', 'roles', 'powerRole.operator.js'), 'utf8');
    const bodyText = fs.readFileSync(path.join(root, 'default', 'modules', 'bodies', 'bodyEconomic.js'), 'utf8');
    const govText = fs.readFileSync(path.join(root, 'default', 'modules', 'module.energyGovernor.js'), 'utf8');

    function validOpts(overrides) {
        return Object.assign({
            controllerLevel: 8,
            upgradeBlocked: false,
            threatLevel: 0,
            effectTicks: 0,
            carriedOps: 200,
            opsCost: 200,
            consumerCapacity: 1,
            storageEnergy: 200000,
            surplusFloor: 150000,
            governorSurplus: true,
        }, overrides || {});
    }

    assert.strictEqual(powerPlan.operateControllerFires(validOpts()), true, 'valid cast fires');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({controllerLevel: 7})), false, 'RCL7 does not fire');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({upgradeBlocked: true})), false, 'upgradeBlocked does not fire');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({threatLevel: 3})), false, 'threatDefense level does not fire');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({effectTicks: 10})), false, 'live effect at refresh threshold does not fire');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({effectTicks: 9})), true, 'effect below refresh threshold fires');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({carriedOps: 199})), false, 'ops below cost does not fire');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({carriedOps: 199, opsCost: undefined})), false, 'ops cost defaults to 200');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({carriedOps: 200, opsCost: undefined})), true, 'default ops cost passes at 200');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({consumerCapacity: 0})), false, 'no consumer does not fire');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({storageEnergy: 150000})), false, 'storage at floor does not fire (strictly above)');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({storageEnergy: 150001})), true, 'storage above floor fires');
    assert.strictEqual(powerPlan.operateControllerFires(validOpts({governorSurplus: false})), false, 'governor off does not fire');
    assert.strictEqual(powerPlan.OPERATE_CONTROLLER_OPS_COST, 200);
    assert.strictEqual(powerPlan.controllerOpActive(1), true);
    assert.strictEqual(powerPlan.controllerOpActive(0), false);

    assert.strictEqual(typeof energyGovernor.controllerSurplusFloor, 'function');
    assert.strictEqual(typeof energyGovernor.controllerSurplusAllowed, 'function');
    assert.strictEqual(typeof energyGovernor.discretionarySpendAllowed, 'function');
    assert.ok(govText.indexOf('function controllerSurplusAllowed') !== -1, 'governor surplus predicate exists');
    assert.ok(govText.indexOf('controllerSurplusAllowed: controllerSurplusAllowed') !== -1, 'governor surplus predicate exported');

    const isJest = typeof jest !== 'undefined' || !!process.env.JEST_WORKER_ID;
    if (!isJest) {
        const originalLoad = Module._load;
        const savedGame = global.Game;
        const savedMemory = global.Memory;
        const savedRooms = global.MY_ROOMS;
        const fakeRoom = {
            name: 'W1N1',
            _target: 100000,
            controller: {my: true, level: 8},
            storage: {store: {energy: 500000}},
            terminal: null,
            factory: null,
        };
        try {
            Module._load = function (request, parent, isMain) {
                if (request === 'module.colonyProfile') {
                    return {
                        rawEnergyTarget: function (room) { return room._target || 0; },
                        isFunnelRoom: function () { return false; },
                    };
                }
                return originalLoad.apply(this, arguments);
            };
            global.Game = {time: 100, rooms: {W1N1: fakeRoom}};
            global.Memory = {};
            global.MY_ROOMS = ['W1N1'];
            assert.strictEqual(energyGovernor.controllerSurplusFloor(fakeRoom), 150000, 'surplus floor is 1.5x raw target');
            assert.strictEqual(energyGovernor.controllerSurplusAllowed(fakeRoom, 200000), true, 'above floor with governor on fires');
            assert.strictEqual(energyGovernor.controllerSurplusAllowed(fakeRoom, 150000), false, 'at floor does not fire');
            assert.strictEqual(energyGovernor.controllerSurplusAllowed(fakeRoom, 100000), false, 'below floor does not fire');
        } finally {
            Module._load = originalLoad;
            if (savedGame === undefined) delete global.Game; else global.Game = savedGame;
            if (savedMemory === undefined) delete global.Memory; else global.Memory = savedMemory;
            if (savedRooms === undefined) delete global.MY_ROOMS; else global.MY_ROOMS = savedRooms;
        }
    }

    assert.ok(operatorText.indexOf('function tryOperateController') !== -1, 'tryOperateController exists');
    assert.ok(operatorText.indexOf('operateControllerFires') !== -1, 'operator uses the pure gate');
    assert.ok(operatorText.indexOf('controllerSurplusAllowed') !== -1, 'operator uses governor surplus predicate');

    function lastPowerInPlan(name) {
        const match = operatorText.match(new RegExp('const ' + name + ' = \\[([\\s\\S]*?)\\];'));
        assert.ok(match, name + ' exists');
        const powers = match[1].match(/PWR_[A-Z_]+/g) || [];
        return powers[powers.length - 1];
    }
    assert.strictEqual(lastPowerInPlan('ECO_PLAN'), 'PWR_OPERATE_CONTROLLER', 'ECO_PLAN ends with OPERATE_CONTROLLER');
    assert.strictEqual(lastPowerInPlan('GENERALIST_PLAN'), 'PWR_OPERATE_CONTROLLER', 'GENERALIST_PLAN ends with OPERATE_CONTROLLER');

    const ecoStart = operatorText.indexOf('function doEcoWork');
    const labStart = operatorText.indexOf('function doLabWork', ecoStart);
    assert.ok(ecoStart !== -1 && labStart !== -1, 'doEcoWork exists');
    const ecoText = operatorText.slice(ecoStart, labStart);
    assert.ok(ecoText.indexOf('tryExtensions(powerCreep)') !== -1, 'doEcoWork tries extensions');
    assert.ok(ecoText.indexOf('tryOperateController(powerCreep)') !== -1, 'doEcoWork tries operate controller');
    assert.ok(
        ecoText.indexOf('tryExtensions(powerCreep)') < ecoText.indexOf('tryOperateController(powerCreep)'),
        'operate controller is after extensions in doEcoWork'
    );

    assert.ok(bodyText.indexOf('controllerOpActive(controllerOpTicks(room))') !== -1, 'planUpgraderNeed reads the effect');
    assert.ok(bodyText.indexOf('funnelSpendHeld(room)') !== -1, 'planUpgraderNeed respects funnel hold');
}

if (typeof test === 'function') {
    test('OPERATE_CONTROLLER gate and wiring', run);
} else {
    run();
    console.log('powerOperateController: ok');
}
