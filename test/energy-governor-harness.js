/*
 * Empire energy governor and ordinary energy-cargo choice.
 * No Screeps VM. Run: node test/energy-governor-harness.js
 */

'use strict';

const gov = require('../default/modules/module.energyGovernor');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(gov.batteryUnpackYield() === 10, 'a battery unpacks to 10 energy, not 0.9×12');
assert(gov.roomFree(180000, 180000, 50, 10) === 500, '50 batteries at target are 500 free, not 540');
assert(gov.roomFree(100000, 180000, 5000, 10) === 0, 'batteries fill a local deficit before they count as free');
assert(gov.roomFree(100000, 180000, 10000, 10) === 20000, 'batteries left after the deficit are free liquid');
assert(gov.roomFree(200000, 180000, 0, 10) === 20000, 'raw energy above the operating target is free');

const rows = [
    {raw: 200000, target: 180000, batteries: 0},
    {raw: 100000, target: 180000, batteries: 10000},
];
const summed = gov.poolFromRooms(rows, 0);
assert(summed.unpack === 100000, 'unpack yield is 10 per battery across the empire');
assert(summed.free === 40000, 'free liquid nets each room before the reserve');
assert(summed.pool === 40000, 'a zero reserve leaves the free sum');
const reserved = gov.poolFromRooms(rows, 50000);
assert(reserved.pool === -10000, 'the empire reserve comes off the free sum');

const scale = 15 * 220000;
const flat = gov.bandsFor(scale, 0);
assert(flat.reserve === 165000, 'reserve is 5% of summed raw targets, got ' + flat.reserve);
assert(flat.offBand === 0, 'a flat tracker keeps the off-band at 0');
assert(flat.onBand === 165000, 'the on-band is one gap above the off-band, got ' + flat.onBand);
assert(flat.onBand - flat.offBand >= 50000, 'the gap is wider than one terminal send');
const falling = gov.bandsFor(scale, -2);
assert(falling.falling === 1, 'a tracker trend under -1 marks the empire as falling');
assert(falling.offBand === 82500, 'a falling empire lifts the off-band, got ' + falling.offBand);
assert(falling.onBand === falling.offBand + falling.gap, 'the on-band stays one gap above the lifted off-band');
assert(gov.bandsFor(scale, 0).offBand === 0, 'a trend of 0 does not lift the off-band');
assert(gov.bandsFor(0, 0).reserve === 50000, 'an empty empire still keeps the 50k reserve floor');

function walk(wasOn, pools, off, on) {
    const states = [];
    let onFlag = wasOn;
    for (let i = 0; i < pools.length; i++) {
        const step = gov.stepGovernor(onFlag, pools[i], off, on);
        onFlag = step.on;
        states.push({on: step.on, allowed: step.allowed});
    }
    return states;
}

const quiet = walk(false, [0, flat.onBand - 1, flat.onBand, 0, -1, flat.onBand - 1, flat.onBand], flat.offBand, flat.onBand);
assert(quiet[0].on === false && quiet[0].allowed === false, 'below the on-band stays off');
assert(quiet[1].on === false, 'one energy under the on-band does not flip on');
assert(quiet[2].on === true && quiet[2].allowed === true, 'crossing the on-band opens drains');
assert(quiet[3].on === true && quiet[3].allowed === true, 'the pool can fall to the off-band without flipping off');
assert(quiet[4].on === false && quiet[4].allowed === false, 'falling under the off-band shuts drains the same step');
assert(quiet[5].on === false && quiet[5].allowed === false, 'the mid-band does not turn the flag back on');
assert(quiet[6].on === true, 'the flag turns on again only at the on-band');

const drop = walk(true, [90000, 80000, 200000, falling.onBand], falling.offBand, falling.onBand);
assert(drop[0].on === true && drop[0].allowed === true, 'a falling empire stays on while the pool is above the lifted off-band');
assert(drop[1].on === false && drop[1].allowed === false, 'crossing the lifted off-band shuts a falling empire');
assert(drop[2].on === false, 'recovering into the gap does not flip back on');
assert(drop[3].on === true && drop[3].allowed === true, 'the on-band still reopens after a falling shutoff');

assert(gov.ENERGY_FEE_CAP === 0.25, 'ordinary energy fee cap is 25%');
assert(gov.BATTERY_PREFER_FEE === 0.17, 'batteries are preferred once the raw fee passes 17%');
assert(gov.feeCapFor('funnel') === 0.25, 'funnel sends use the ordinary cap, not 75%');
assert(gov.feeCapFor('balance') === 0.25, 'balance fills use the ordinary cap');
assert(gov.feeCapFor('rescue') === 0.35, 'rescue is bounded tighter than the old 75% exception');
assert(gov.feeCapFor('pressure') === 0.35, 'critical pressure is bounded tighter than 75%');
assert(gov.feeCapFor('ally-energy') === 0.35, 'ally energy is bounded tighter than 75%');
assert(gov.feeCapFor('battery') === 0.5, 'battery cargo can travel farther than raw energy');
assert(gov.feeCapFor('ally-mineral') === 0.75, 'ally minerals keep the old distance cap');

function fee(amount, dist) {
    return Math.ceil(amount * (1 - Math.exp(-dist / 30))) / amount;
}

const base = {
    canUnpack: true,
    energyAmount: 10000,
    minEnergy: 5000,
    batteryAmount: 500,
    minBattery: 50,
};
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 2), batteryFee: fee(500, 2)})) === 'energy',
    'a short hop still sends raw energy');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 7), batteryFee: fee(500, 7)})) === 'battery',
    'above 17% with a factory and batteries sends batteries');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 7), batteryFee: null, batteryAmount: 0})) === 'energy',
    'above 17% without batteries still sends raw energy inside the 25% cap');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 15), batteryFee: fee(500, 15)})) === 'battery',
    'a raw fee over 25% ships batteries instead');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 15), batteryFee: fee(500, 15), canUnpack: false})) === null,
    'without a factory a long raw hop is dropped');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 15), batteryFee: null, batteryAmount: 0})) === null,
    'a long hop with no batteries is dropped');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 25), batteryFee: fee(500, 25)})) === null,
    'battery cargo also stops once its own fee cap is passed');
assert(gov.chooseEnergyCargo(Object.assign({}, base, {energyFee: fee(10000, 2), batteryFee: fee(500, 2), forceBattery: true})) === 'battery',
    'a destination that is already unpacking takes batteries even on a short hop');

function txCost(amount, dist) {
    return Math.ceil(amount * (1 - Math.exp(-dist / 30)));
}
const nearRaw = gov.cargoScore(10000, txCost(10000, 2), 2);
const farBat = gov.cargoScore(5000, txCost(500, 15), 15);
assert(nearRaw > farBat, 'a close raw donor outranks a long battery hop');
const sameRaw = gov.cargoScore(10000, txCost(10000, 7), 7);
const sameBat = gov.cargoScore(5000, txCost(500, 7), 7);
assert(sameBat > sameRaw, 'at the same distance batteries score higher once the fee is steep');

const target = 180000;
assert(gov.BALANCE_BAND_FLOOR === 25000, 'the balance exit floor is wider than the old 15k cut');
assert(gov.balanceBand(target) === 25000, 'a core target uses the 25k floor, got ' + gov.balanceBand(target));
assert(gov.donateEnterGap(target) - gov.balanceExit(target) === gov.SPEND_SWING, 'donate enter sits one send-and-fee above the exit');
assert(gov.wantEnterGap(target) - gov.balanceExit(target) === gov.ENERGY_SEND_MAX, 'a fresh request sits one max delivery below the exit');
assert(gov.spendDeadband(target) >= 15000, 'the grade dead-band is wider than one 10k send');

assert(gov.stepSpendGrade(null, target, target) === 2, 'raw at the target with no history is grade 2');
assert(gov.stepSpendGrade(null, target * 1.5, target) === 2, 'exactly 1.5× is not surplus yet');
assert(gov.stepSpendGrade(null, target * 1.5 + 1, target) === 3, 'just over 1.5× is surplus');
assert(gov.stepSpendGrade(3, target * 1.5 - 10000, target) === 3, 'a 10k drop does not leave grade 3');
assert(gov.stepSpendGrade(3, target * 1.5 - 20000, target) === 2, 'a drop past the dead-band leaves grade 3');
assert(gov.stepSpendGrade(2, target - 10000, target) === 2, 'a 10k drop does not leave grade 2');
assert(gov.stepSpendGrade(2, target - 20000, target) === 1, 'a drop past the dead-band leaves grade 2');
assert(gov.stepSpendGrade(0, target * 0.5 + 1, target) === 1, 'crossing half the target climbs out of critical');
assert(gov.stepSpendGrade(null, 0, 0) === 2, 'a room with no target is not treated as critical');

const donor0 = target + gov.donateEnterGap(target);
const recv0 = target - gov.wantEnterGap(target);
assert(gov.stepDonate(false, donor0 - 1, target) === false, 'one energy under the donate enter does not send');
assert(gov.stepDonate(false, donor0, target) === true, 'the donate enter opens a donor');
assert(gov.stepWant(false, recv0, target) === true, 'on the request line asks once');
assert(gov.stepWant(false, recv0 + 1, target) === false, 'one energy above the request line does not ask');
assert(gov.stepWant(false, target - 10000, target) === false, 'a room 10k under target does not request');

const donor1 = donor0 - 10000 - 2500;
const recv1 = recv0 + 10000;
assert(gov.stepDonate(true, donor1, target) === true, 'a donor stays eligible after one max send and its fee');
assert(gov.stepWant(false, donor1, target) === false, 'that donor does not become a receiver');
assert(gov.stepDonate(false, recv1, target) === false, 'that receiver does not become a donor');
assert(gov.stepWant(true, recv1, target) === false, 'one max delivery fills a fresh request');
assert(gov.stepWant(true, recv0 + 5000, target) === true, 'a 5k delivery stays latched until the exit');
assert(gov.stepDonate(true, target + gov.balanceExit(target) - 1, target) === false, 'falling through the exit drops the donor');

const packTarget = 200000;
assert(gov.PACK_ENTER_MULT === 1.5, 'packing waits for 1.5× raw');
assert(gov.PACK_ALWAYS_MULT === 2, '2× raw always packs');
assert(gov.UNPACK_MULT === 0.8, 'unpacking starts near 0.8× raw');
assert(gov.stepPack(false, packTarget * 1.5 - 1, packTarget) === false, 'packing waits for 1.5× raw');
assert(gov.stepPack(false, packTarget * 1.5, packTarget) === true, '1.5× raw starts packing');
assert(gov.stepPack(false, packTarget * 1.2, packTarget) === false, '1.2× raw is still inside the cushion');
assert(gov.stepPack(true, packTarget * 1.4, packTarget) === true, 'a pack already running holds through 1.4×');
assert(gov.stepPack(true, packTarget * 1.35 - 1, packTarget) === false, 'packing stops once raw falls under 1.35×');
assert(gov.stepPack(false, packTarget * 2, packTarget) === true, '2× raw always packs');
assert(gov.packAllowed(false, false, packTarget * 2, packTarget) === false, 'the governor off blocks a pack even at 2×');
assert(gov.packAllowed(true, false, packTarget * 1.5, packTarget) === true, 'the governor on allows a pack at 1.5×');
assert(gov.stepUnpack(false, packTarget * 0.8, packTarget, false) === false, 'exactly 0.8× does not start an unpack');
assert(gov.stepUnpack(false, packTarget * 0.8 - 1, packTarget, false) === true, 'under 0.8× starts an unpack');
assert(gov.stepUnpack(true, packTarget * 0.9, packTarget, false) === true, 'an unpack already running continues until the target');
assert(gov.stepUnpack(true, packTarget, packTarget, false) === false, 'unpacking stops once raw is back at the target');
assert(gov.stepUnpack(false, packTarget * 0.9, packTarget, true) === true, 'recovery unpacks above the 0.8 line');
assert(gov.batterySpendEnergy(50) === 500, '50 batteries are 500 spendable energy, not 540');

// Shared low-liquid gate for non-emergency fee-paying sends and deals.
assert(gov.LOW_LIQUID_TERMINAL_FLOOR === 15000, 'terminal fee floor is 15k');
assert(gov.LOW_LIQUID_STORAGE_FLOOR === 25000, 'storage fee floor is 25k');
assert(gov.LOW_LIQUID_COMBINED_FLOOR === 50000, 'combined fee floor is 50k');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 30000, storageEnergy: 100000, liquid: 130000}) === true,
    'a healthy room can pay a mineral fee');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 23424, storageEnergy: 8662, liquid: 32086}) === false,
    'a terminal that masks a drained storage cannot pay a fee');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 16000, storageEnergy: 100000, liquid: 116000}) === false,
    'a fee that lands under the terminal floor is refused');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 30000, storageEnergy: 24000, liquid: 54000}) === false,
    'storage under its floor refuses the fee');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 21000, storageEnergy: 30000, liquid: 51000}) === false,
    'combined liquid under its floor after the fee refuses it');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 21000, storageEnergy: 40000, liquid: 61000}) === true,
    'combined liquid above its floor after the fee allows it');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 30000}) === true,
    'a room with no storage numbers is gated on the terminal only');
assert(gov.lowLiquidAllows({fee: 1800, terminalEnergy: 30000, storageEnergy: 100000, liquid: 130000, recovery: true}) === false,
    'a room in named recovery pays no discretionary fee');

const feeView = gov.roomLiquidView({
    name: 'E1S1',
    storage: {store: {energy: 8662}},
    terminal: {store: {energy: 23424}},
});
assert(feeView.storageEnergy === 8662 && feeView.terminalEnergy === 23424 && feeView.liquid === 32086,
    'roomLiquidView reports storage, terminal, and combined liquid');
assert(feeView.recovery === false, 'roomLiquidView reads no latch when none is set');
const bareView = gov.roomLiquidView({name: 'E1S2', terminal: {store: {energy: 20000}}});
assert(bareView.storageEnergy === undefined && bareView.liquid === undefined && bareView.terminalEnergy === 20000,
    'a room with no storage reports terminal energy only');

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('energy governor harness ok');
