'use strict';
/*
 * Harness for readyPowerHealers() per-tick cache in role.powerAttacker.js.
 * Run: node test/power-attacker-ready-healers-harness.js
 */
const path = require('path');
const Module = require('module');

const stubs = {
    'tools.profiler': {registerClass() {}},
    'termKeep': {warehouseAmount: () => 0},
    'powerPlan': {powerBankGoneOutcome: () => 'complete', powerOpAlive: () => true},
};
const origLoad = Module._load;
Module._load = function (req, ...rest) {
    return Object.prototype.hasOwnProperty.call(stubs, req) ? stubs[req] : origLoad.call(this, req, ...rest);
};

global.Game = {time: 100, creeps: {}};
global.world = undefined;

const role = require(path.join(__dirname, '../default/roles/role.powerAttacker.js'));
Module._load = origLoad;

const readyPowerHealers = role.readyPowerHealers;
const reset = role._resetReadyHealerCache;

function fake(role, dest, extra) {
    const c = {my: true, spawning: false, memory: {role, destination: dest}};
    Object.assign(c, extra || {});
    return c;
}

function makeFixtures() {
    return {
        healerA: fake('powerHealer', 'E1S1', {memory: {role: 'powerHealer', destination: 'E1S1', boostAttempt: true}}),
        healerB: fake('powerHealer', 'E1S1'),
        healerC: fake('powerHealer', 'E1S1', {memory: {role: 'powerHealer', destination: 'E1S1', boostAttempt: false, misc: {boosts: ['heal']}}}),
        healerD: fake('powerHealer', 'E2S2', {spawning: true}),
        attacker: fake('powerAttacker', 'E1S1'),
    };
}

let failed = 0;
function check(name, fn) {
    try {
        fn();
        console.log('ok - ' + name);
    } catch (e) {
        failed++;
        console.error('FAIL ' + name + ': ' + e.message);
    }
}
function assertEq(actual, expected, msg) {
    if (actual !== expected) {
        throw new Error(`${msg} (expected ${expected}, got ${actual})`);
    }
}

check('counts only ready healers per destination', () => {
    reset();
    const f = makeFixtures();
    global.world = {militaryCreeps: [f.healerA, f.healerB, f.healerC, f.healerD, f.attacker]};
    assertEq(readyPowerHealers('E1S1'), 2, 'E1S1 ready healers');
    assertEq(readyPowerHealers('E2S2'), 0, 'E2S2 ready healers');
});

check('result is cached within the same tick', () => {
    reset();
    const f = makeFixtures();
    global.world = {militaryCreeps: [f.healerA, f.healerB, f.healerC, f.healerD, f.attacker]};
    Game.time = 100;
    assertEq(readyPowerHealers('E1S1'), 2, 'initial count');
    global.world.militaryCreeps.push(fake('powerHealer', 'E1S1'));
    assertEq(readyPowerHealers('E1S1'), 2, 'same tick should stay cached');
    Game.time++;
    assertEq(readyPowerHealers('E1S1'), 3, 'next tick should rebuild');
});

check('fallback to Game.creeps when world.militaryCreeps is absent', () => {
    reset();
    const f = makeFixtures();
    global.world = undefined;
    Game.creeps = {healerA: f.healerA, healerB: f.healerB, healerC: f.healerC, healerD: f.healerD, attacker: f.attacker};
    Game.time++;
    reset();
    assertEq(readyPowerHealers('E1S1'), 2, 'fallback E1S1');
    assertEq(readyPowerHealers('E2S2'), 0, 'fallback E2S2');
});

if (failed) {
    console.error('power-attacker-ready-healers-harness: FAIL (' + failed + ')');
    process.exit(1);
}
console.log('power-attacker-ready-healers-harness: PASS');
process.exit(0);
