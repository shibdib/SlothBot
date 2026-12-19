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
assert(gov.RECOVERY_ENTER_ENERGY === 10000, 'recovery enters at 10k combined energy');
assert(gov.RECOVERY_EXIT_ENERGY === 50000, 'recovery exits at 50k, under an RCL8 raw target');
assert(gov.RECOVERY_HEALTHY_ENERGY === 60000, '60k combined energy is never 0-energy');

function view(over) {
    return Object.assign({
        armed: true,
        hasStorage: true,
        usable: 0,
        storageEnergy: 0,
        terminalEnergy: 0,
        spawnCrisis: false,
        flowSpare: 0,
    }, over);
}

assert(gov.stepRecovery(false, view({liquid: 0, usable: 0})) === true,
    '0 combined energy enters recovery');
assert(gov.stepRecovery(false, view({liquid: 64000, usable: 0})) === false,
    '64k with spend grade 0 does not enter');
assert(gov.stepRecovery(false, view({liquid: 82000, usable: 0})) === false,
    '82k with spend grade 0 does not enter');
assert(gov.stepRecovery(false, view({liquid: 150000, usable: 0})) === false,
    '150k with spend grade 0 does not enter');
assert(gov.stepRecovery(false, view({storageEnergy: 0, terminalEnergy: 80000, usable: 0})) === false,
    'empty storage plus a healthy terminal does not enter');
assert(gov.stepRecovery(false, view({storageEnergy: 10000, terminalEnergy: 70000, usable: 0})) === false,
    'storage under the lab reserve is not recovery when the terminal holds the pile');
assert(gov.stepRecovery(false, view({storageEnergy: 8662, terminalEnergy: 23424, usable: 0})) === true,
    'terminal-masks-storage: 8662 storage with 23424 terminal enters recovery');
assert(gov.stepRecovery(false, view({liquid: 20000, spawnCrisis: false, usable: 1})) === false,
    '20k with a working spawn does not enter');
assert(gov.stepRecovery(false, view({liquid: 20000, spawnCrisis: true})) === true,
    'a spawn under regen with liquid under the lab reserve enters');
assert(gov.stepRecovery(false, view({liquid: 80000, spawnCrisis: true, usable: 0})) === false,
    'a spawn crisis does not latch a room that still holds 80k');
assert(gov.stepRecovery(false, view({liquid: gov.RECOVERY_ENTER_ENERGY, usable: 0})) === true,
    'the 10k line still counts as depleted');
assert(gov.stepRecovery(false, view({armed: false, hasStorage: false, liquid: 0, usable: 0})) === false,
    'a pre-storage room is not armed for named recovery');

assert(gov.stepRecovery(true, view({liquid: 5000, usable: 0, flowSpare: 30})) === true,
    'a 5k rescue fill does not clear recovery');
assert(gov.stepRecovery(true, view({liquid: 49999, usable: 0, flowSpare: 40})) === true,
    'just under 50k stays in recovery');
assert(gov.stepRecovery(true, view({liquid: 50000, usable: 0, flowSpare: 0})) === false,
    '50k exits while the spend grade is still 0 and spare is 0');
assert(gov.stepRecovery(true, view({liquid: 82000, usable: 0, flowSpare: -10})) === false,
    'a latch stuck at 82k clears without waiting for the raw target');
assert(gov.stepRecovery(true, view({liquid: 180000, usable: 2, flowSpare: 0})) === false,
    'exit does not require positive flow spare once the pile is healthy');
assert(gov.stepRecovery(true, view({armed: false})) === false,
    'losing the warehouse clears the latch');

// Live latch. The spend grade is pre-seeded at 0 and must not decide the latch.
global.RESOURCE_ENERGY = 'energy';
global.Memory = {};
global.Game = {time: 1, rooms: {}};

function colony(name, tick, storageEnergy, terminalEnergy, extra) {
    global.Game.time = tick;
    const flowSpare = extra && typeof extra.flowSpare === 'number' ? extra.flowSpare : 0;
    const room = {
        name: name,
        storage: {store: {energy: storageEnergy}},
        terminal: {store: {energy: terminalEnergy}},
        energyInfo: {flowSpare: flowSpare, spareIncome: flowSpare},
        _usableEnergyTick: tick,
        _usableEnergyState: extra && extra.usable != null ? extra.usable : 0,
        controller: {my: true, level: 8},
        energyCapacityAvailable: 12900,
        energyAvailable: 12000,
    };
    if (extra) Object.assign(room, extra);
    return room;
}

const mature = [
    ['E31S16', 64000],
    ['E35S17', 82000],
    ['E36S13', 90000],
    ['E39S16', 120000],
    ['E48S22', 150000],
];
for (let i = 0; i < mature.length; i++) {
    const name = mature[i][0];
    const energy = mature[i][1];
    const matureRoom = colony(name, 1, energy, 0, {usable: 0, flowSpare: -8});
    assert(gov.roomInEnergyRecovery(matureRoom) === false,
        name + ' at ' + energy + ' with spend grade 0 does not enter _energyRecovery');
    assert(!global.Memory._energyRecovery || !global.Memory._energyRecovery[name],
        name + ' is not written into Memory._energyRecovery');
}

const splitPile = colony('E31S16', 2, 0, 80000, {usable: 0});
assert(gov.roomInEnergyRecovery(splitPile) === false,
    'E31S16 with 0 in storage and 80k in the terminal does not enter');

let room = colony('E1S1', 3, 0, 0, {energyAvailable: 100, flowSpare: -20, usable: 0});
assert(gov.roomInEnergyRecovery(room) === true, '0 storage and 0 terminal enters recovery');
assert(global.Memory._energyRecovery && global.Memory._energyRecovery.E1S1 === 1,
    'Memory._energyRecovery records the room');
assert(gov.recoveryCount() === 1, 'one room is in recovery');

room = colony('E1S1', 4, 5000, 0, {energyAvailable: 200, flowSpare: 20, usable: 0});
assert(gov.roomInEnergyRecovery(room) === true, 'the first 5k rescue fill does not clear recovery');

room = colony('E1S1', 5, 40000, 0, {energyAvailable: 12000, flowSpare: 30, usable: 0});
assert(gov.roomInEnergyRecovery(room) === true, '40k is not yet back on its feet');

room = colony('E1S1', 6, 50000, 0, {energyAvailable: 12000, flowSpare: 0, usable: 0});
assert(gov.roomInEnergyRecovery(room) === false,
    '50k clears recovery while the spend grade is still 0 and spare is 0');
assert(!global.Memory._energyRecovery, 'the map is deleted when the last room leaves');

const crisis = colony('E39S16', 7, 20000, 0, {energyAvailable: 100, energyCapacityAvailable: 12900, usable: 0});
assert(gov.roomInEnergyRecovery(crisis) === true,
    'a spawn under regen with 20k combined enters recovery');
const working = colony('E48S22', 8, 20000, 0, {energyAvailable: 8000, usable: 1});
assert(gov.roomInEnergyRecovery(working) === false,
    '20k with a filled spawn bank does not enter');

global.Memory._energyRecovery = {E35S17: 1, E36S13: 1};
const stuck = colony('E35S17', 9, 82000, 0, {usable: 0, flowSpare: -4});
assert(gov.roomInEnergyRecovery(stuck) === false, 'E35S17 already latched at 82k clears');
assert(!global.Memory._energyRecovery.E35S17, 'E35S17 is removed from the map');
const stuckLaunch = colony('E36S13', 10, 64000, 18000, {usable: 0, flowSpare: 0});
assert(gov.roomInEnergyRecovery(stuckLaunch) === false,
    'E36S13 latched at 82k combined clears without reaching a 320k target');
assert(!global.Memory._energyRecovery, 'the map is deleted after the stuck rooms leave');

const cached = colony('E1S1', 11, 400000, 0, {flowSpare: 40, usable: 2});
cached._recoveryTick = 11;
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
const queueStart = remoteSrc.indexOf('function remoteCreepQueue');
const queueSrc = remoteSrc.slice(queueStart, remoteSrc.indexOf('module.exports'));
const haulSrc = queueSrc.slice(queueSrc.indexOf("=== 'haul'"), queueSrc.indexOf('purgeRemoteIntelScouts'));
assert(queueSrc.indexOf('remoteRecoveryPlan(') !== -1, 'the remote queue asks the recovery plan');
assert(haulSrc.indexOf('handleRemoteHaulers(room)') !== -1,
    'a spawn collapse still hauls live miners');
assert(haulSrc.indexOf("clearRoomRoleQueue(room.name, 'remoteHarvester')") === -1,
    'energy recovery does not wipe remote harvesters');
assert(haulSrc.indexOf("clearRoomRoleQueue(room.name, 'reserver')") === -1,
    'energy recovery does not wipe reservers');
assert(haulSrc.indexOf("clearRoomRoleQueue(room.name, 'remoteBuilder')") === -1,
    'energy recovery does not wipe remote builders');
assert(queueSrc.indexOf("clearRoomRoleQueue(room.name, 'remoteHarvester')") !== -1,
    'a full room still drops remote harvester replacements');

const recoverySrc = fs.readFileSync(path.join(ROOT, 'default/modules/spawning/spawnRemoteRecovery.js'), 'utf8');
const planStart = recoverySrc.indexOf('const REMOTE_PROFIT_ENERGY');
const planEnd = recoverySrc.indexOf('function roomRemoteRecoveryView');
const planFns = new Function(
    recoverySrc.slice(planStart, planEnd)
    + '\nreturn {remoteCanProfit: remoteCanProfit, remoteRecoveryPlan: remoteRecoveryPlan};'
)();
const matureRemote = {
    energyRecovery: false,
    spawnRecovery: false,
    energyCapacityAvailable: 12900,
    energyAvailable: 8000,
    storageEnergy: 82000,
    terminalEnergy: 0,
};
assert(planFns.remoteCanProfit(matureRemote) === true, '82k with a spawn bank can still profit from remotes');
assert(planFns.remoteRecoveryPlan(matureRemote) === 'staff',
    'E35S17 at 82k keeps remote harvesters and haulers');
assert(planFns.remoteRecoveryPlan({
    energyRecovery: true,
    storageEnergy: 0,
    terminalEnergy: 80000,
    energyCapacityAvailable: 12900,
    energyAvailable: 5000,
}) === 'staff', 'a healthy terminal keeps the remote fleet even if the latch were on');
assert(planFns.remoteRecoveryPlan({
    energyRecovery: true,
    storageEnergy: 64000,
    terminalEnergy: 0,
    energyCapacityAvailable: 12900,
    energyAvailable: 200,
}) === 'staff', 'E31S16 at 64k does not lose haulers when the spawn bank is briefly low');
assert(planFns.remoteRecoveryPlan({
    spawnRecovery: true,
    energyRecovery: true,
    storageEnergy: 0,
    terminalEnergy: 0,
    energyCapacityAvailable: 12900,
    energyAvailable: 200,
}) === 'haul', 'a real spawn collapse hauls live miners instead of wiping income');
assert(planFns.remoteRecoveryPlan({
    energyRecovery: true,
    storageEnergy: 0,
    terminalEnergy: 0,
    energyCapacityAvailable: 12900,
    energyAvailable: 200,
}) === 'haul', 'true 0-energy with an empty spawn hauls live miners and does not staff a new fleet');
assert(planFns.remoteRecoveryPlan({
    energyRecovery: true,
    storageEnergy: 0,
    terminalEnergy: 0,
    energyCapacityAvailable: 12900,
    energyAvailable: 5000,
}) === 'staff', '0 stored energy with a full spawn bank still staffs remotes');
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
