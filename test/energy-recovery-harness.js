/*
 * Named 0-energy recovery and staged military floors.
 * No Screeps VM. Run: node test/energy-recovery-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const Module = require('module');
const resolveFilename = Module._resolveFilename;
const screepsModules = {
    spawnFlow: path.join(ROOT, 'default/modules/spawning/spawnFlow.js'),
    'module.energyGovernor': path.join(ROOT, 'default/modules/module.energyGovernor.js'),
};
Module._resolveFilename = function (request, parent, isMain, options) {
    if (screepsModules[request]) return screepsModules[request];
    return resolveFilename.call(this, request, parent, isMain, options);
};

const gov = require(path.join(ROOT, 'default/modules/module.energyGovernor'));
const ready = require(path.join(ROOT, 'default/modules/highCommand/hcReadiness'));
const flow = require(path.join(ROOT, 'default/modules/spawning/spawnFlow'));
const budget = require(path.join(ROOT, 'default/modules/remoteBudget'));

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const RESERVE = gov.STORAGE_ENERGY_RESERVE;
assert(RESERVE === 25000, 'the lab-tech reserve is 25k');

function view(over) {
    return Object.assign({
        armed: true,
        hasStorage: true,
        usable: 2,
        storageEnergy: 200000,
        flowSpare: 12,
    }, over);
}

assert(gov.stepRecovery(false, view({usable: 0, storageEnergy: 40000})) === true,
    'usable energy 0 enters recovery even when storage is above the reserve');
assert(gov.stepRecovery(false, view({usable: 1, storageEnergy: RESERVE - 1})) === true,
    'storage under the lab reserve enters recovery while the grade is still short');
assert(gov.stepRecovery(false, view({usable: 2, storageEnergy: 0, flowSpare: 20})) === false,
    'empty storage at the operating grade is a haul, not recovery');
assert(gov.stepRecovery(false, view({armed: false, hasStorage: false, usable: 0, storageEnergy: 0})) === false,
    'a pre-storage room is not armed for named recovery');

assert(gov.stepRecovery(true, view({usable: 0, storageEnergy: RESERVE, flowSpare: 30})) === true,
    'a 5k fill that only reaches the reserve does not exit');
assert(gov.stepRecovery(true, view({usable: 1, storageEnergy: RESERVE + 5000, flowSpare: 30})) === true,
    'usable energy 1 stays in recovery');
assert(gov.stepRecovery(true, view({usable: 2, storageEnergy: 200000, flowSpare: 0})) === true,
    'usable energy at the operating grade with no spare stays in recovery');
assert(gov.stepRecovery(true, view({usable: 2, storageEnergy: 200000, flowSpare: 1})) === false,
    'exit needs usable energy at the operating grade and positive flow spare');
assert(gov.stepRecovery(true, view({armed: false})) === false,
    'losing the warehouse clears the latch');

// Live latch. usableEnergyState is pre-seeded so the grade is not recomputed.
global.RESOURCE_ENERGY = 'energy';
global.Memory = {};
global.Game = {time: 1, rooms: {}};

function colony(tick, usable, storageEnergy, flowSpare) {
    global.Game.time = tick;
    return {
        name: 'E1S1',
        storage: {store: {energy: storageEnergy}},
        terminal: {store: {energy: 0}},
        energyInfo: {flowSpare: flowSpare, spareIncome: flowSpare},
        _usableEnergyTick: tick,
        _usableEnergyState: usable,
        controller: {my: true, level: 8},
    };
}

let room = colony(1, 0, 20000, -4);
assert(gov.roomInEnergyRecovery(room) === true, 'the latch turns on at usable 0');
assert(global.Memory._energyRecovery && global.Memory._energyRecovery.E1S1 === 1,
    'Memory._energyRecovery records the room');
assert(gov.recoveryCount() === 1, 'one room is in recovery');

room = colony(2, 0, 25000, 20);
assert(gov.roomInEnergyRecovery(room) === true, 'the first 5k rescue fill does not clear recovery');

room = colony(3, 2, 180000, 0);
assert(gov.roomInEnergyRecovery(room) === true, 'operating grade without spare does not clear recovery');

room = colony(4, 2, 180000, 8);
assert(gov.roomInEnergyRecovery(room) === false, 'positive spare at the operating grade clears recovery');
assert(!global.Memory._energyRecovery, 'the map is deleted when the last room leaves');

room = colony(5, 1, 20000, 4);
assert(gov.roomInEnergyRecovery(room) === true, 'short storage re-enters even though usable energy is 1');
const cached = colony(5, 2, 400000, 40);
cached._recoveryTick = 5;
cached._recoveryOn = 1;
assert(gov.roomInEnergyRecovery(cached) === true, 'the same tick keeps the latched answer');

const target = 200000;
const core = {role: 'core', target: target, govOn: true, militarySpend: 0, flowSpare: 20};
assert(ready.militaryEnergyClears('high', Object.assign({raw: target * 0.70}, core)) === true,
    'high-priority offense clears the mid buffer');
assert(ready.militaryEnergyClears('high', Object.assign({raw: target * 0.69}, core)) === false,
    'high-priority offense waits under the mid buffer');
assert(ready.militaryEnergyClears('low', Object.assign({raw: target * 0.99}, core)) === false,
    'harassment waits for the higher buffer');
assert(ready.militaryEnergyClears('low', Object.assign({raw: target}, core)) === true,
    'harassment clears at the raw target');
assert(ready.militaryEnergyClears('renew', Object.assign({raw: target * 0.35}, core)) === true,
    'renewals clear the lower floor');
assert(ready.militaryEnergyClears('renew', Object.assign({raw: target * 0.34}, core)) === false,
    'renewals still wait under their floor');

const launch = Object.assign({}, core, {role: 'launch'});
const launchHigh = ready.militaryFloorRatio('high', 'launch', 1);
assert(Math.abs(launchHigh - ready.FLOOR_HIGH * 0.75) < 1e-9, 'a launch room scales the mid floor down');
assert(ready.militaryEnergyClears('high', Object.assign({raw: target * launchHigh}, launch)) === true,
    'a launch room can take high-priority offense under the core floor');
assert(ready.militaryEnergyClears('high', Object.assign({raw: target * launchHigh}, core)) === false,
    'the same raw energy is not enough for a core');
assert(ready.militaryFloorRatio('low', 'frontier', 1) < ready.militaryFloorRatio('low', 'core', 1),
    'a frontier room is braver than a core on harassment');
assert(ready.militaryFloorRatio('high', 'outpost', 1) > ready.militaryFloorRatio('high', 'core', 1),
    'an outpost floor sits above a core');

assert(ready.combatPressure(0, -5) === 1, 'no combat burn does not raise the floor');
assert(ready.combatPressure(8, 0) === 1.5, 'combat burn with no spare raises the floor');
assert(ready.combatPressure(6, 10) === 1.15, 'combat burn at half the spare raises the floor a step');
const pressed = ready.militaryFloorRatio('high', 'core', ready.combatPressure(8, 0));
assert(ready.militaryEnergyClears('high', Object.assign({}, core, {raw: target, militarySpend: 8, flowSpare: 0})) === false,
    'a core already burning its spare does not open high-priority offense at the target');
assert(pressed > ready.FLOOR_HIGH, 'the pressed core floor is above the quiet mid buffer');

assert(ready.militaryFloorAllows('high', Object.assign({raw: target}, core, {govOn: false})) === false,
    'offense waits while Memory._energyGov is off');
assert(ready.militaryFloorAllows('renew', Object.assign({raw: target * 0.35}, core, {govOn: false})) === true,
    'renewals do not wait for the governor');
assert(ready.militaryFloorAllows('low', Object.assign({raw: target, defense: true, govOn: false}, core)) === true,
    'owned defense is not floored');

global.Game.time = 9;
const held = {
    name: 'E8S8',
    _recoveryTick: 9,
    _recoveryOn: 1,
    energyInfo: {flowSpare: 30, militarySpawnExpense: 0, attritionRing: 0, attritionRate: 0},
    storage: {store: {energy: target}},
    energyDiag: {rawEnergy: target, rawTarget: target, colonyRole: 'launch'},
    _rawEnergyTick: 9,
    _rawEnergy: target,
};
global.Memory._energyGov = 1;
assert(ready.militarySpawnHeld(held, {operation: 'roomDenial'}) === true,
    'named recovery holds high-priority offense even when raw energy looks fine');
assert(ready.militarySpawnHeld(held, {operation: 'harass'}) === true,
    'named recovery holds harassment');
held._recoveryOn = 0;
delete held._milFloorTick;
assert(ready.militarySpawnHeld(held, {operation: 'roomDenial'}) === false,
    'a launch room at its target with the governor on can spawn a siege');
delete held._milFloorTick;
assert(ready.militarySpawnHeld(held, {operation: 'harass'}) === false,
    'the same room can harass once raw energy is at the target');
held._rawEnergy = target * 0.6;
delete held._milFloorTick;
assert(ready.militarySpawnHeld(held, {operation: 'harass'}) === true,
    'harassment is held under the higher floor');
assert(ready.militaryRenewAllowed(held) === true,
    'that same room can still renew');

assert(ready.warHeadroom(10, 40, 2000) === -1950,
    'this tick charges the write-off and puts the window average back');
assert(ready.warHeadroom(-30, 40, 0) === 10,
    'the next tick does not keep the write-off as a total');
assert(ready.warHeadroom(4, 0, 0) === 4, 'a quiet room keeps its flow spare');

const quiet = {trend: 0, pool: 0, onBand: 50000};
const slide = {trend: -10, pool: 0, onBand: 50000};
const richSlide = {trend: -12, pool: 200000, onBand: 50000};
const mild = {trend: -2, pool: 0, onBand: 50000};
assert(ready.empireLiquidFreeFall(slide) === true, 'a -10 trend under the on-band is free-fall');
assert(ready.empireLiquidFreeFall(mild) === false, 'the governor -1 nudge is not free-fall');
assert(ready.empireLiquidFreeFall(richSlide) === false, 'a surplus pool is not free-fall');
assert(ready.empireLiquidFreeFall(quiet) === false, 'a flat trend is not free-fall');

const broke = ready.criticalFlags(3, 4, false);
assert(broke.empireCritical === true && broke.ratioCritical === true,
    '75% of mature rooms at usable 0 is empire critical');
const half = ready.criticalFlags(1, 4, false);
assert(half.empireCritical === false, 'one struggling room is not empire critical');
const falling = ready.criticalFlags(0, 4, true);
assert(falling.empireCritical === true && falling.ratioCritical === false,
    'free-fall trips empire critical while every room is still above usable 0');

assert(flow.rcl8UpgradeWorkFromSignals({
    rcl: 8, govOn: true, funnelActive: false, flowStressed: false, trend: 5,
    atRawTarget: true, spareIncome: 40, currentUpgrade: 0, recovery: true,
}) === 1, 'recovery keeps the RCL8 upgrader at 1 WORK');
const grown = flow.rcl8UpgradeWorkFromSignals({
    rcl: 8, govOn: true, funnelActive: false, flowStressed: false, trend: 5,
    atRawTarget: true, spareIncome: 40, currentUpgrade: 0, recovery: false,
});
assert(grown > 1, 'the same spare grows the upgrader once recovery is off, got ' + grown);

global.Game.time = 20;
global.Game.map = {describeExits: function () { return {}; }};
global.Memory = {};
global.MY_ROOMS = ['E1S1', 'E2S1'];
global.ROOM_REMOTE_TARGETS = {
    E1S1: [{room: 'E1S2'}, {room: 'E1S3'}],
    E2S1: [{room: 'E2S2'}],
};
global.Game.rooms = {
    E1S1: {
        name: 'E1S1', _recoveryTick: 20, _recoveryOn: 1,
        energyInfo: {flowSpare: -5}, storage: {store: {energy: 0}}, terminal: {},
    },
    E2S1: {
        name: 'E2S1', _recoveryTick: 20, _recoveryOn: 0,
        energyInfo: {flowSpare: 20}, storage: {store: {energy: 200000}}, terminal: {},
    },
};
const rows = budget.collectRows({rooms: ['E1S3']});
const names = rows.map(function (row) { return row.room; });
assert(names.indexOf('E1S2') === -1, 'a recovering colony does not add a new remote');
assert(names.indexOf('E1S3') !== -1, 'a remote the recovering colony already holds stays in the set');
assert(names.indexOf('E2S2') !== -1, 'a healthy colony still offers its remote');

const factorySrc = fs.readFileSync(path.join(ROOT, 'default/modules/module.factoryController.js'), 'utf8');
const remoteSrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemote.js'), 'utf8');
const termSrc = fs.readFileSync(path.join(ROOT, 'default/modules/terminal/termTransfers.js'), 'utf8');
const bodySrc = fs.readFileSync(path.join(ROOT, 'default/modules/bodies/bodyEconomic.js'), 'utf8');
const worldSrc = fs.readFileSync(path.join(ROOT, 'default/main.world.js'), 'utf8');
assert(factorySrc.indexOf("require('module.energyGovernor').roomInEnergyRecovery") !== -1,
    'factory unpack reads the named recovery latch');
assert(factorySrc.indexOf('room._packOn = 0') !== -1, 'recovery forbids battery packing');
assert(remoteSrc.indexOf("clearRoomRoleQueue(room.name, 'remoteHarvester')") !== -1,
    'recovery clears remote harvester spawns');
assert(termSrc.indexOf('function planRecoveryRescue') !== -1, 'recovery requests a terminal rescue');
assert(termSrc.indexOf('planRecoveryRescue(transfers, profiles)') !== -1, 'the rescue is planned with the other sends');
assert(bodySrc.indexOf('roomInEnergyRecovery(gen.room)') !== -1, 'the upgrader body reads recovery');
assert(worldSrc.indexOf("rollEnergyExpense('attrition'") !== -1,
    'attrition stays a rolled per-tick bag');
assert(gov.stepUnpack(false, target * 0.9, target, true) === true,
    'recovery still unpacks before the 0.8 line');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('energy recovery harness ok');
