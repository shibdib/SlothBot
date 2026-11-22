'use strict';

/*
 * Plain-Node harness for the nuker fill rate cap in spawnFlow.js.
 * No Screeps VM: bare-name requires are stubbed through Module._load.
 * spawnFlow.js is loaded unmodified.
 */

const path = require('path');
const Module = require('module');

const RAW_TARGET = 100000;
const FILL_CAP = 3000;

// Screeps constants and globals used at call time.
global.RESOURCE_ENERGY = 'energy';
global.RESOURCE_POWER = 'power';
global.STRUCTURE_NUKER = 'nuker';
global.STRUCTURE_STORAGE = 'storage';
global.Game = {time: 1000, rooms: {}};

// Stubs for the bare-name requires inside spawnFlow.js.
const governor = {
    RECOVERY_EXIT_ENERGY: 0,
    RESERVE_FLOOR: 0,
    roomInEnergyRecovery: () => false,
    discretionarySpendAllowed: () => true,
    stepSpendGrade(prev, raw, target) {
        if (!(target > 0)) return 2;
        if (raw > target * 1.5) return 3;
        if (raw >= target) return 2;
        if (raw > target * 0.5) return 1;
        return 0;
    },
    stepDonate: () => false,
    stepWant: () => false,
    batteryUnpackYield: () => 10,
};

const colonyProfile = {
    rawEnergyTarget: () => RAW_TARGET,
    isFunnelRoom: () => false,
    isCoreRoom: () => false,
    pickFunnelRoom: () => null,
};

const termKeep = {
    warehouseAmount: (room, resource) => (resource === RESOURCE_ENERGY ? (room.rawEnergy || 0) : 0),
};

const breachEvac = {
    stackedIncoming: () => 0,
    nukeIncoming: () => 0,
};

const powerSpec = {
    getPowerProcessRoomNames: () => [],
};

const stubs = {
    'module.energyGovernor': governor,
    'module.colonyProfile': colonyProfile,
    'termKeep': termKeep,
    'module.breachEvac': breachEvac,
    'powerSpec': powerSpec,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(stubs, request)) return stubs[request];
    return originalLoad.apply(this, arguments);
};

const spawnFlow = require(path.join(__dirname, '..', 'default', 'modules', 'spawning', 'spawnFlow.js'));

let failures = 0;

function check(label, actual, expected) {
    const ok = actual === expected;
    if (!ok) failures++;
    console.log((ok ? 'PASS ' : 'FAIL ') + label + ' (expected ' + expected + ', got ' + actual + ')');
}

function makeRoom(name, rawEnergy) {
    return {name: name, rawEnergy: rawEnergy, storage: {store: {}}, nuker: {store: {}}};
}

function nukerDest(room) {
    return {structureType: STRUCTURE_NUKER, room: room};
}

function storageDest(room) {
    return {structureType: STRUCTURE_STORAGE, room: room};
}

function run() {
    // (1) Room below its keep has no spare.
    Game.time = 1000;
    const poor = makeRoom('W0N0', 50000);
    check('below keep: keep equals raw operating target', spawnFlow.nukerEnergyKeep(poor), RAW_TARGET);
    check('below keep: spare is 0', spawnFlow.nukerEnergySpare(poor), 0);

    // (2) Rich room spare is capped at the per-window rate.
    const rich = makeRoom('W1N1', 250000);
    check('rich room: spare capped at 3000', spawnFlow.nukerEnergySpare(rich), FILL_CAP);

    // (3) Deposits draw down the window.
    spawnFlow.noteNukerEnergyDeposit(nukerDest(rich), RESOURCE_ENERGY, 2000);
    check('after 2000 deposit: spare is 1000', spawnFlow.nukerEnergySpare(rich), 1000);
    spawnFlow.noteNukerEnergyDeposit(nukerDest(rich), RESOURCE_ENERGY, 1000);
    check('after 3000 total deposit: spare is 0', spawnFlow.nukerEnergySpare(rich), 0);

    // (4) The next 100-tick window resets the cap.
    Game.time = 1100;
    check('next window: spare resets to 3000', spawnFlow.nukerEnergySpare(rich), FILL_CAP);
    check('next window: rate remaining is 3000', spawnFlow.nukerFillRateRemaining(rich), FILL_CAP);

    // (5) Non-energy resources and non-nuker targets are ignored.
    spawnFlow.noteNukerEnergyDeposit(nukerDest(rich), RESOURCE_POWER, 2000);
    check('power into nuker ignored: spare unchanged', spawnFlow.nukerEnergySpare(rich), FILL_CAP);
    spawnFlow.noteNukerEnergyDeposit(storageDest(rich), RESOURCE_ENERGY, 2000);
    check('energy into storage ignored: spare unchanged', spawnFlow.nukerEnergySpare(rich), FILL_CAP);
    check('ignored deposits: rate remaining unchanged', spawnFlow.nukerFillRateRemaining(rich), FILL_CAP);
}

try {
    run();
} catch (err) {
    failures++;
    console.log('FAIL harness threw: ' + (err && err.stack ? err.stack : err));
}

if (failures) {
    console.log(failures + ' check(s) failed');
    process.exit(1);
}
console.log('All nuker fill rate checks passed');
process.exit(0);
