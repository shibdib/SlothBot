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

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('energy governor harness ok');
