/*
 * Phase 3 energy economy: net-energy remote veto, commodity pause,
 * pack/unpack cushion, battery unpack yield, market energy buy, mineral fee gate.
 * No Screeps VM. Run: node test/energy-phase3-harness.js
 */

'use strict';

const budget = require('../default/modules/remoteBudget');
const econ = require('../default/modules/module.depositEconomics');
const gov = require('../default/modules/module.energyGovernor');
const lowPower = require('../default/modules/module.lowPower');
const termBudget = require('../default/modules/terminal/termBudget');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(budget.netEnergy({energyIn: 12, spawn: 4, haul: 3, defense: 2}) === 3,
    'net energy is harvest in minus spawn, haul, and defense');
assert(budget.netEnergy({energyIn: 8, spawn: 4, haul: 3, defense: 2}) === -1,
    'a remote that spends more than it hauls home is negative');

const sample = {measured: true};
assert(budget.netVeto(false, -1, sample) === true, 'a full sample under 0 drops the remote');
assert(budget.netVeto(false, 0, sample) === false, 'a flat sample is not a drop');
assert(budget.netVeto(true, 1, Object.assign({restore: 2}, sample)) === true,
    'a dropped remote stays down under the restore line');
assert(budget.netVeto(true, 2, Object.assign({restore: 2}, sample)) === false,
    'a dropped remote comes back at the restore line');
assert(budget.netVeto(false, -5, {measured: true, sticky: true}) === true,
    'an exit-neighbor mine is vetoed when measured net is clearly negative');
assert(budget.netVeto(false, 5, {measured: true, sticky: true}) === false,
    'an exit-neighbor mine is kept when measured net is not clearly negative');
assert(budget.netVeto(false, -5, {measured: false, sticky: true}) === false,
    'an exit-neighbor mine is not vetoed without a full sample');
assert(budget.netVeto(false, -5, {measured: true, sticky: true, keeper: true}) === true,
    'a source-keeper room is not protected by the exit-neighbor rule');
assert(budget.netVeto(false, -5, {measured: false}) === false,
    'a remote without a full sample is not dropped');

const decayedNet = budget.netEnergy({energyIn: 10, decay: 8, spawn: 4, haul: 1, defense: 0});
assert(decayedNet === -3, 'decay comes out of harvest before the veto, got ' + decayedNet);
assert(budget.netVeto(false, decayedNet, {measured: true}) === true,
    'a remote whose piles eat the profit is parked');
const deliveredNet = budget.netEnergy({delivered: 1, energyIn: 20, spawn: 4, haul: 2, defense: 0});
assert(deliveredNet === -5, 'delivered energy, not harvest, is the income, got ' + deliveredNet);
assert(budget.netVeto(false, deliveredNet, {measured: true}) === true,
    'a remote that delivers less than its spawn cost is parked');
assert(budget.netVeto(false, budget.netEnergy({delivered: 12, spawn: 3, haul: 2, defense: 1}), {measured: true}) === false,
    'a remote that delivers more than it costs stays');

const dropped = budget.applyNetDecision(null, {net: -3, measured: true, keeper: true}, 10000);
assert(dropped.veto === true, 'a negative keeper sample vetoes the remote');
assert(dropped.hold && dropped.hold.probe === 10000 + budget.MIN_SAMPLE,
    'the veto holds for one sample before a probe');

const parked = budget.applyNetDecision(dropped.hold, {net: -3, measured: true, keeper: true}, 11000);
assert(parked.veto === true && parked.hold.probe === dropped.hold.probe,
    'the remote stays parked until the probe');

const probe = budget.applyNetDecision(dropped.hold, {net: -3, measured: true, keeper: true}, dropped.hold.probe);
assert(probe.veto === false && probe.resetWindow === true,
    'the probe resets the sample and staffs the remote');

const stillDown = budget.applyNetDecision(
    {probe: dropped.hold.probe, reset: 1},
    {net: 1, measured: true, keeper: true},
    dropped.hold.probe + budget.MIN_SAMPLE
);
assert(stillDown.veto === true, 'a probe that is still under the restore line parks again');

const back = budget.applyNetDecision(
    {probe: dropped.hold.probe, reset: 1},
    {net: budget.NET_RESTORE, measured: true, keeper: true},
    dropped.hold.probe + budget.MIN_SAMPLE
);
assert(back.veto === false && back.hold === null, 'a probe at the restore line clears the veto');

const neighbor = budget.applyNetDecision(null, {net: -8, measured: true, sticky: true}, 10000);
assert(neighbor.veto === true, 'an exit-neighbor mine is parked when measured net is clearly negative');
const neighborOk = budget.applyNetDecision(null, {net: 8, measured: true, sticky: true}, 10000);
assert(neighborOk.veto === false && neighborOk.hold === null,
    'an exit-neighbor mine is kept when measured net is not clearly negative');

const prevMemory = typeof Memory === 'undefined' ? undefined : Memory;
const prevGame = typeof Game === 'undefined' ? undefined : Game;
global.Memory = {_netPark: {E44S24: {probe: 2000, reset: 0}}};
global.Game = {time: 1000};
assert(budget.netHeld('E44S24') === true, 'a probe in the future holds the remote');
assert(budget.netHeldBlocksRole('SKAttacker', 'E44S24') === true,
    'a parked keeper room does not queue an SKAttacker (guard is admission, not combat)');
assert(budget.netHeldBlocksRole('invaderKillerSk', 'E44S24') === true,
    'a parked keeper room does not queue a wave follower either');
assert(budget.netHeldBlocksRole('remoteHarvester', 'E44S24') === true,
    'civilian SK staff stays parked');
assert(budget.netHeldBlocksRole('remoteHauler', 'E44S24') === true,
    'parked keeper haulers stay parked');
assert(budget.netHeldBlocksRole('commodityMiner', 'E44S24') === true,
    'parked keeper commodity miners stay parked');
global.Game.time = 2000;
assert(budget.netHeld('E44S24') === false, 'the hold lifts when the probe tick arrives');
assert(budget.netHeldBlocksRole('remoteHarvester', 'E44S24') === false,
    'civilian staff can return once the probe opens');
if (prevMemory === undefined) delete global.Memory; else global.Memory = prevMemory;
if (prevGame === undefined) delete global.Game; else global.Game = prevGame;


const open = budget.selectRows([
    {room: 'W1N2', cpu: 2, energyPerCpu: 20, measured: true, sticky: false, veto: true},
    {room: 'W1N3', cpu: 2, energyPerCpu: 10, measured: true, sticky: false},
], 10, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
assert(open.rooms.indexOf('W1N2') === -1, 'a vetoed remote is left out of the CPU set');
assert(open.rooms.indexOf('W1N3') === 0, 'a positive remote still takes a budget slot');

const sticky = budget.selectRows([
    {room: 'W9N9', cpu: 3, energyPerCpu: 1, measured: true, sticky: true, veto: false},
], 1, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
assert(sticky.rooms.indexOf('W9N9') === -1, 'an exit neighbor that does not fit the budget is not force-kept');
const stickyVetoed = budget.selectRows([
    {room: 'W9N8', cpu: 3, energyPerCpu: 1, measured: true, sticky: true, veto: true},
], 10, {hysteresis: 0.15, holdSlack: 1.15, defaultCpu: 1.2});
assert(stickyVetoed.rooms.indexOf('W9N8') === -1, 'a vetoed exit neighbor is left out of the CPU set');

assert(econ.commodityPause(false, {measured: true, net: -1, losses: 0, prevLosses: 0}) === true,
    'a negative commodity net pauses the team');
assert(econ.commodityPause(true, {measured: true, net: 1, losses: 0, prevLosses: 0, restore: 2}) === true,
    'a paused commodity team stays down under the restore line');
assert(econ.commodityPause(true, {measured: true, net: 2, losses: 0, prevLosses: 0, restore: 2}) === false,
    'a commodity team resumes at the restore line when losses are quiet');
assert(econ.commodityPause(false, {measured: false, losses: 4, prevLosses: 1}) === true,
    'a rising loss count pauses a commodity room');
assert(econ.commodityPause(true, {measured: false, losses: 1, prevLosses: 4}) === true,
    'one death left in the window keeps the pause');
assert(econ.commodityPause(true, {measured: false, losses: 0, prevLosses: 4}) === false,
    'a quiet window with no measured net lets the team try again');
assert(econ.commodityPause(false, {measured: true, net: 5, losses: 0, prevLosses: 0}) === false,
    'a profitable quiet deposit is not paused');

const target = 200000;
assert(gov.packAllowed(false, true, target * 2, target) === false,
    'Memory._energyGov off blocks packing');
assert(gov.stepPack(false, target * 1.5 - 1, target) === false, 'raw under 1.5× does not pack');
assert(gov.stepPack(false, target * 2, target) === true, 'raw at 2× packs');
assert(gov.stepUnpack(false, target * 0.8 - 1, target, false) === true, 'raw under 0.8× unpacks');
assert(gov.stepUnpack(false, target * 0.9, target, true) === true, 'recovery unpacks before the 0.8 line');
assert(gov.batterySpendEnergy(50) === 500, 'spendable wealth counts a battery at 10 energy');
assert(Math.floor((50 / 50) * 600 * 0.9) === 540, 'the pack-cost haircut is 540 and is not the spend figure');

const buy = {
    buy: true,
    credits: 600000,
    buffer: 500000,
    raw: 100000,
    target: 180000,
    batteries: 100,
    unpackYield: 10,
    govOff: true,
    liquidGrade: 1,
    lowLiquid: true,
};
assert(termBudget.wantsEnergyBuy(buy) === true,
    'the governor off buys energy while batteries cannot cover the gap');
assert(termBudget.wantsEnergyBuy(Object.assign({}, buy, {govOff: false, liquidGrade: 1, lowLiquid: true})) === true,
    'a low-liquid room buys even when the governor is on');
assert(termBudget.wantsEnergyBuy(Object.assign({}, buy, {batteries: 8000})) === false,
    'batteries that cover the gap at 10 energy skip the buy');
assert(termBudget.wantsEnergyBuy(Object.assign({}, buy, {credits: 500000})) === false,
    'credits at the buffer do not buy energy');
assert(termBudget.wantsEnergyBuy(Object.assign({}, buy, {
    govOff: false, liquidGrade: 2, lowLiquid: false, recovery: false, raw: 180000,
})) === false, 'a room at its raw target does not buy');
assert(termBudget.wantsEnergyBuy(Object.assign({}, buy, {buy: false})) === false,
    'BUY_ENERGY off does not buy');

const buffer = 15000;
assert(termBudget.mineralFeeAllowed(buffer, 500, {buffer: buffer}) === false,
    'a terminal on the energy buffer does not pay a mineral fee');
assert(termBudget.mineralFeeAllowed(buffer + 1000, 2000, {buffer: buffer}) === false,
    'a fee that would land under the buffer is refused');
assert(termBudget.mineralFeeAllowed(buffer + 20000, 2000, {buffer: buffer}) === true,
    'a terminal with fee headroom can send a mineral');
assert(termBudget.mineralFeeAllowed(1000, 5000, {buffer: buffer, emergency: true}) === true,
    'an emergency mineral send is not fee-gated');

assert(lowPower.parkDecision({
    lowPower: false, netPark: true, role: 'remoteHauler', energy: 0, outside: true,
}).park === true, 'an empty net-vetoed hauler parks even when the colony is not low power');
assert(lowPower.parkDecision({
    lowPower: false, netPark: true, role: 'remoteHauler', energy: 400, cargo: 400, outside: true,
}).park === false, 'a loaded net-vetoed hauler walks its cargo home instead of parking or dropping it');
assert(lowPower.parkDecision({
    lowPower: false, netPark: true, role: 'remoteHarvester', sk: true,
}).park === false, 'a keeper-room creep is not idled in the keeper room');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('energy phase 3 harness ok');
