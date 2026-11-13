/*
 * Empire free-liquid governor, and the ordinary energy-transfer cargo choice.
 *
 * Free liquid is owned-room energy above each room's raw operating target.
 * Batteries count at factory unpack yield (10 energy each), and they fill a
 * local deficit before they count as spare. That is not the 0.9×12 pack-cost
 * haircut used for stored-wealth accounting.
 *
 * An empire reserve comes off the top. Discretionary drains stay off until
 * the pool climbs through the on-band, and they turn off again under the
 * off-band. A falling energy-tracker trend lifts the off-band so the flag
 * does not wait for the reserve to hit zero. Memory._energyGov is 1 while
 * the flag is on.
 *
 * Terminal planners ask chooseEnergyCargo. Ordinary raw sends cap at 25%
 * (calcTransactionCost / amount). Above ~17%, a destination that can unpack
 * batteries gets batteries instead. Rescue and critical pressure stay a bit
 * looser, and still well under the old 75% ally exception.
 */

'use strict';

const BATTERY_UNPACK_YIELD = 10;
const RESERVE_FRAC = 0.05;
const RESERVE_FLOOR = 50000;
const GAP_FRAC = 0.05;
const GAP_FLOOR = 50000;
const TREND_CUT = -1;

const ENERGY_FEE_CAP = 0.25;
const BATTERY_PREFER_FEE = 0.17;
const BATTERY_FEE_CAP = 0.5;
const EMERGENCY_FEE_MAX = 0.35;
const ALLY_MINERAL_FEE_MAX = 0.75;

function batteryUnpackYield() {
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const battery = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
    const table = typeof COMMODITIES !== 'undefined' ? COMMODITIES : null;
    const def = table && table[energy];
    const bats = def && def.components && def.components[battery];
    const amount = def && def.amount;
    if (bats > 0 && amount > 0) return amount / bats;
    return BATTERY_UNPACK_YIELD;
}

/** Energy above the operating target once batteries are unpacked at yield. */
function roomFree(raw, target, batteries, yieldPer) {
    const y = yieldPer > 0 ? yieldPer : BATTERY_UNPACK_YIELD;
    const liquid = (raw || 0) + (batteries || 0) * y;
    const line = target > 0 ? target : 0;
    return liquid > line ? liquid - line : 0;
}

function poolFromRooms(rows, reserve) {
    const y = batteryUnpackYield();
    let free = 0;
    let surplusRaw = 0;
    let unpack = 0;
    let targetSum = 0;
    const list = rows || [];
    for (let i = 0; i < list.length; i++) {
        const row = list[i] || {};
        const raw = row.raw || 0;
        const target = row.target || 0;
        const bats = row.batteries || 0;
        targetSum += target;
        if (raw > target) surplusRaw += raw - target;
        unpack += bats * y;
        free += roomFree(raw, target, bats, y);
    }
    const res = reserve > 0 ? reserve : 0;
    return {
        free: free,
        pool: free - res,
        surplusRaw: surplusRaw,
        unpack: unpack,
        targetSum: targetSum,
        reserve: res,
    };
}

/**
 * Reserve and hysteresis bands scale with the sum of raw targets.
 * A negative tracker trend (energy per tick) lifts the off-band by half
 * the gap so a falling empire stops spending before the cushion is gone.
 */
function bandsFor(targetSum, trend) {
    const scale = targetSum > 0 ? targetSum : 180000;
    const reserve = Math.max(RESERVE_FLOOR, Math.floor(scale * RESERVE_FRAC));
    const gap = Math.max(GAP_FLOOR, Math.floor(scale * GAP_FRAC));
    const falling = typeof trend === 'number' && trend < TREND_CUT;
    const offBand = falling ? Math.floor(gap * 0.5) : 0;
    const onBand = offBand + gap;
    return {reserve: reserve, offBand: offBand, onBand: onBand, gap: gap, falling: falling ? 1 : 0};
}

/** wasOn stays on down to the off-band, and stays off until the on-band. */
function stepGovernor(wasOn, pool, offBand, onBand) {
    const on = wasOn ? pool >= offBand : pool >= onBand;
    return {on: on, allowed: on && pool >= offBand};
}

function feeCapFor(kind) {
    if (kind === 'battery') return BATTERY_FEE_CAP;
    if (kind === 'rescue' || kind === 'pressure' || kind === 'ally-energy') return EMERGENCY_FEE_MAX;
    if (kind === 'ally-mineral') return ALLY_MINERAL_FEE_MAX;
    return ENERGY_FEE_CAP;
}

/**
 * One donor, one cargo. Batteries when the dest can unpack and the raw fee
 * is above the prefer line (or the caller is already unpacking). Raw energy
 * otherwise, inside the ordinary cap. Null when both fail the cap.
 */
function chooseEnergyCargo(opt) {
    const o = opt || {};
    const minEnergy = o.minEnergy > 0 ? o.minEnergy : 1;
    const minBattery = o.minBattery > 0 ? o.minBattery : 50;
    const rawOk = o.energyAmount >= minEnergy
        && o.energyFee != null && o.energyFee <= ENERGY_FEE_CAP;
    const batOk = !!o.canUnpack
        && o.batteryAmount >= minBattery
        && o.batteryFee != null && o.batteryFee <= BATTERY_FEE_CAP;
    const wantBattery = !!o.forceBattery || o.energyFee == null || o.energyFee > BATTERY_PREFER_FEE;
    if (batOk && wantBattery) return 'battery';
    if (rawOk) return 'energy';
    if (batOk) return 'battery';
    return null;
}

/** Higher is better. Distance is in the denominator so a short hop wins. */
function cargoScore(delivered, cost, distance) {
    const have = delivered > 0 ? delivered : 0;
    const fee = cost > 0 ? cost : 0;
    const dist = distance > 0 ? distance : 0;
    return have / ((1 + fee) * (1 + dist));
}

function emptyView(allowed) {
    return {
        on: 0,
        allowed: !!allowed,
        pool: 0,
        free: 0,
        surplusRaw: 0,
        unpack: 0,
        reserve: 0,
        offBand: 0,
        onBand: 0,
        targetSum: 0,
        trend: 0,
        falling: 0,
    };
}

function formatEnergy(n) {
    const v = Math.round(n || 0);
    const sign = v < 0 ? '-' : '';
    const a = Math.abs(v);
    if (a >= 1000000) {
        const text = (a / 1000000).toFixed(1);
        return sign + (text.endsWith('.0') ? text.slice(0, -2) : text) + 'M';
    }
    if (a >= 1000) return sign + Math.round(a / 1000) + 'k';
    return sign + String(a);
}

function logFlip(on, pool, band) {
    if (typeof log === 'undefined' || !log || !log.a) return;
    const side = on ? 'on' : 'off';
    log.a(
        'Energy governor ' + side + ' — free liquid ' + formatEnergy(pool)
        + ' (' + side + '-band ' + formatEnergy(band) + ')',
        'EMPIRE:'
    );
}

function readAmounts(room, warehouseAmount) {
    const energy = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const battery = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
    if (warehouseAmount) {
        return {
            raw: warehouseAmount(room, energy) || 0,
            batteries: warehouseAmount(room, battery) || 0,
        };
    }
    let raw = 0;
    let batteries = 0;
    const stores = [room.storage, room.terminal, room.factory];
    for (let i = 0; i < stores.length; i++) {
        const store = stores[i] && stores[i].store;
        if (!store) continue;
        raw += store[energy] || 0;
        batteries += store[battery] || 0;
    }
    return {raw: raw, batteries: batteries};
}

function collectRows() {
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let warehouseAmount = null;
    let rawTarget = null;
    try {
        warehouseAmount = require('termKeep').warehouseAmount;
    } catch (e) { /* storage + terminal fallback */
    }
    try {
        rawTarget = require('module.colonyProfile').rawEnergyTarget;
    } catch (e) { /* targets stay 0 */
    }
    const rows = [];
    for (let i = 0; i < names.length; i++) {
        const room = Game.rooms && Game.rooms[names[i]];
        if (!room || !room.controller || !room.controller.my) continue;
        const amounts = readAmounts(room, warehouseAmount);
        let target = 0;
        if (rawTarget) {
            try {
                target = rawTarget(room) || 0;
            } catch (e) {
                target = 0;
            }
        }
        rows.push({raw: amounts.raw, batteries: amounts.batteries, target: target});
    }
    return rows;
}

function empireTrend() {
    let colonyTrend = null;
    try {
        colonyTrend = require('module.energyTracker').colonyTrend;
    } catch (e) {
        return 0;
    }
    if (!colonyTrend) return 0;
    const names = (typeof MY_ROOMS !== 'undefined' && MY_ROOMS) || [];
    let sum = 0;
    let n = 0;
    for (let i = 0; i < names.length; i++) {
        let t = 0;
        try {
            t = colonyTrend(names[i]) || 0;
        } catch (e) {
            t = 0;
        }
        if (t) {
            sum += t;
            n++;
        }
    }
    return n ? sum / n : 0;
}

let cache = {tick: -1, view: null};
let refreshing = false;

function refresh() {
    if (typeof Game === 'undefined' || !Game || !Game.time) return emptyView(false);
    if (cache.tick === Game.time && cache.view) return cache.view;
    // pickFunnelRoom notes the sink, which asks this. A re-entry must not
    // walk rooms again or clear the sink with a half-built answer.
    if (refreshing) return cache.view || emptyView(false);
    refreshing = true;
    try {
        const memory = typeof Memory !== 'undefined' ? Memory : null;
        const wasOn = !!(memory && memory._energyGov === 1);
        const rows = collectRows();
        const trend = empireTrend();
        let targetSum = 0;
        for (let i = 0; i < rows.length; i++) targetSum += rows[i].target || 0;
        const band = bandsFor(targetSum, trend);
        const summed = poolFromRooms(rows, band.reserve);
        const step = stepGovernor(wasOn, summed.pool, band.offBand, band.onBand);
        if (memory && step.on !== wasOn) {
            if (step.on) memory._energyGov = 1;
            else delete memory._energyGov;
            logFlip(step.on, summed.pool, step.on ? band.onBand : band.offBand);
        }
        const view = {
            on: step.on ? 1 : 0,
            allowed: !!step.allowed,
            pool: summed.pool,
            free: summed.free,
            surplusRaw: summed.surplusRaw,
            unpack: summed.unpack,
            reserve: band.reserve,
            offBand: band.offBand,
            onBand: band.onBand,
            targetSum: targetSum,
            trend: trend,
            falling: band.falling,
        };
        cache = {tick: Game.time, view: view};
        return view;
    } finally {
        refreshing = false;
    }
}

function discretionarySpendAllowed() {
    try {
        return !!refresh().allowed;
    } catch (e) {
        return false;
    }
}

function view() {
    try {
        return refresh();
    } catch (e) {
        return emptyView(false);
    }
}

module.exports = {
    BATTERY_UNPACK_YIELD: BATTERY_UNPACK_YIELD,
    RESERVE_FRAC: RESERVE_FRAC,
    RESERVE_FLOOR: RESERVE_FLOOR,
    GAP_FRAC: GAP_FRAC,
    GAP_FLOOR: GAP_FLOOR,
    TREND_CUT: TREND_CUT,
    ENERGY_FEE_CAP: ENERGY_FEE_CAP,
    BATTERY_PREFER_FEE: BATTERY_PREFER_FEE,
    BATTERY_FEE_CAP: BATTERY_FEE_CAP,
    EMERGENCY_FEE_MAX: EMERGENCY_FEE_MAX,
    ALLY_MINERAL_FEE_MAX: ALLY_MINERAL_FEE_MAX,
    batteryUnpackYield: batteryUnpackYield,
    roomFree: roomFree,
    poolFromRooms: poolFromRooms,
    bandsFor: bandsFor,
    stepGovernor: stepGovernor,
    feeCapFor: feeCapFor,
    chooseEnergyCargo: chooseEnergyCargo,
    cargoScore: cargoScore,
    discretionarySpendAllowed: discretionarySpendAllowed,
    view: view,
};
