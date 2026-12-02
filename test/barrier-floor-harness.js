/*
 * Barrier floor: hungry RCL8 rooms must not target a rampart below 2M.
 * No Screeps VM. Run: node test/barrier-floor-harness.js
 */

'use strict';

const path = require('path');
const Module = require('module');

const ROOT = path.resolve(__dirname, '..');
const origRequire = Module.prototype.require;
const SPAWN_FLOW = path.join(ROOT, 'default/modules/spawning/spawnFlow.js');
const HARVEST_CPU = path.join(ROOT, 'default/modules/harvestCpu.js');

Module.prototype.require = function (id) {
    if (id === 'spawnFlow') return origRequire.call(this, SPAWN_FLOW);
    if (id === 'harvestCpu') return origRequire.call(this, HARVEST_CPU);
    if (id === 'bodyHelpers') return {};
    if (id === 'powerSpec') return {getRegenSourceOperatorForRoom: function () { return null; }};
    if (id === 'termKeep') return {warehouseAmount: function () { return 0; }};
    if (id === 'module.energyGovernor') {
        return {
            batteryUnpackYield: function () { return 10; },
            roomInEnergyRecovery: function () { return false; },
            discretionarySpendAllowed: function () { return false; },
            stepSpendGrade: function (prev, raw, target) { return 0; },
        };
    }
    if (id === 'module.colonyProfile') {
        return {
            rawEnergyTarget: function () { return 0; },
            isFunnelRoom: function () { return false; },
        };
    }
    return origRequire.apply(this, arguments);
};

global.WORK = 'work';
global.CARRY = 'carry';
global.MOVE = 'move';
global.BODYPART_COST = {work: 100, carry: 50, move: 50};
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_BATTERY = 'battery';
global.Game = {time: 1};
global.Memory = {};

const flow = require(SPAWN_FLOW);
const bodyEconomic = require(path.join(ROOT, 'default/modules/bodies/bodyEconomic.js'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

function room(rcl, state, extra) {
    return Object.assign({
        name: 'E1N1',
        controller: {my: true, level: rcl},
        level: rcl,
        ramparts: [],
        barriers: [],
        _spawnEnergyState: state,
        _usableEnergyTick: Game.time,
        _usableEnergyState: state,
        _rawEnergyTick: Game.time,
        _rawEnergy: 0,
    }, extra);
}

function withStock(r, stock) {
    r._rawEnergy = stock;
    return r;
}

assert(flow.RCL8_BARRIER_FLOOR === 10000000, 'the RCL8 floor is 10M');

assert(flow.barrierHitsTarget(room(8, 0), false) === 10000000,
    'RCL8 energyState 0 targets the 10M floor');
assert(flow.barrierHitsTarget(room(8, 1), false) === 10000000,
    'RCL8 energyState 1 targets the 10M floor');
assert(flow.barrierHitsTarget(room(8, 2), false) === 10000000,
    'RCL8 energyState 2 targets the 10M floor');
assert(flow.barrierHitsTarget(withStock(room(8, 3), 500000), false) === 10000000,
    'RCL8 energyState 3 under 1M stock is not lowered (10M)');
assert(flow.barrierHitsTarget(withStock(room(8, 3), 1000000), false) === 20000000,
    'RCL8 energyState 3 at 1M stock is 20M');
assert(flow.barrierHitsTarget(withStock(room(8, 3), 2000000), false) === 50000000,
    'RCL8 energyState 3 at 2M stock is 50M');
assert(flow.barrierHitsTarget(room(7, 0), false) === 200000,
    'RCL7 energyState 0 keeps the pre-RCL8 hungry cap');

assert(bodyEconomic.wallerShouldDrip(room(8, 0, {ramparts: [{hits: 200000}]}), 0) === false,
    'no drip while RCL8 min hits are 200k');
assert(bodyEconomic.wallerShouldDrip(room(8, 0, {ramparts: [{hits: 2000000}]}), 0) === false,
    'no drip while RCL8 min hits are under 10M');
assert(bodyEconomic.wallerShouldDrip(room(8, 0, {ramparts: [{hits: 10000000}]}), 0) === true,
    'drip is allowed once RCL8 min hits reach 10M');

if (failed) {
    console.error(failed + ' failed');
    console.error('barrier-floor-harness: FAIL');
    process.exit(1);
}
console.log('barrier-floor-harness: PASS');
process.exit(0);
