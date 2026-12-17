/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Haul sizing helpers: carry throughput, body cost, and hauler count planning.
 * Pure functions. No dependency on remoteMining state.
 */

// Carry throughput margin. 12% sits in the 10-15% band the haul has to beat
// production by. Overhead is the ticks a trip spends that are not walking:
// step onto the pad, withdraw, step onto storage, transfer.
const HAUL_MARGIN = 1.12;
const HAUL_OVERHEAD = 6;
// Keeper rooms size one fleet for the whole room. 15% covers pickup/traffic
// without the old per-source 1.55/1.27 stack that fielded a convoy per pad.
const HAUL_POOL_MARGIN = 1.15;

/**
 * Ticks one step costs the body we actually spawn.
 * Off-road is 1 MOVE per non-MOVE: plain 1, road 1, swamp 5
 * (fatigue 10, one MOVE clears 2).
 * On-road is 1 MOVE per 2 non-MOVE: road 1, plain 2, swamp 10.
 * A road tile is never half a tick. Dividing a road-cost path by 2
 * under-counted every paved step.
 */
function tileMoveTicks(kind, onRoads) {
    if (kind === 'swamp') return onRoads ? 10 : 5;
    if (kind === 'road') return 1;
    return onRoads ? 2 : 1;
}

function haulTicksFromTiles(tiles, onRoads) {
    const t = tiles || {};
    return tileMoveTicks('road', !!onRoads) * (+t.road || 0)
        + tileMoveTicks('plain', !!onRoads) * (+t.plain || 0)
        + tileMoveTicks('swamp', !!onRoads) * (+t.swamp || 0);
}

function haulRoundTrip(oneWay) {
    const one = oneWay > 0 && isFinite(oneWay) ? oneWay : 0;
    return one * 2 + HAUL_OVERHEAD;
}

/** Carry energy so throughput covers `rate` after the round trip and margin. */
function carryEnergyForRate(rate, oneWay, opts) {
    const o = opts || {};
    if (!(rate > 0) || !(oneWay > 0)) return 0;
    let margin = o.margin > 0 ? o.margin : (o.pooled ? HAUL_POOL_MARGIN : HAUL_MARGIN);
    if (o.keeper && !o.pooled) margin += 0.15;
    const overhead = o.overhead != null ? o.overhead : HAUL_OVERHEAD;
    return rate * (oneWay * 2 + overhead) * margin;
}

function haulerBodyCost(carry, onRoads, work) {
    const moves = onRoads ? Math.ceil((carry + work) / 2) : (carry + work);
    return carry * BODYPART_COST[CARRY]
        + work * BODYPART_COST[WORK]
        + moves * BODYPART_COST[MOVE];
}

/**
 * Largest CARRY count this room can spawn and still move. The old RCL<6
 * level*2 cap (10 parts at RCL5) ignored energyCapacityAvailable and fielded
 * three creeps where one 24-CARRY body fits.
 */
function maxHaulerCarryParts(roomLevel, onRoads, energy) {
    const work = roomLevel >= 7 ? 1 : 0;
    const moveRatio = onRoads ? 0.5 : 1;
    const maxNonMove = Math.floor(50 / (1 + moveRatio));
    let carry = Math.max(1, maxNonMove - work);
    if (energy > 0) {
        while (carry > 1 && haulerBodyCost(carry, !!onRoads, work) > energy) carry--;
    }
    return carry;
}

function haulerUpkeepPerTick(carryParts, onRoads, work) {
    return haulerBodyCost(carryParts, onRoads, work) / CREEP_LIFE_TIME;
}

function padHaulerMinCarry(level, onRoads) {
    try {
        return require('bodyHelpers').remoteHaulerMinCarry(level || 0, !!onRoads, true);
    } catch (e) {
        return (level || 0) >= 7 ? (onRoads ? 12 : 8) : Math.max(2, (level || 0) * 2);
    }
}

/**
 * Carry parts the next hauler spawns with.
 * The first body is the full target (round trip, overhead, margin), capped
 * at what this room can spawn. A later body is only the carry still missing
 * from that target. Flooring a small hole up to minCarry made it cost more
 * than it returned, so a top-up stays at the hole (at least 2 CARRY).
 */
function nextHaulerCarryParts(have, targetCarry, carryParts, onRoads, level, rate, walk) {
    const trip = walk > 0 ? walk * 2 : 0;
    const inFlight = (rate > 0 && trip) ? rate * trip : 0;
    // Later bodies used to size off unbuffered regen. That dropped the margin
    // and, once one max body cleared the short hop clock, refused the rest.
    const need = targetCarry > 0 ? targetCarry : inFlight;
    const gap = need - (have > 0 ? have : 0);
    if (!(gap > 0)) return 0;
    let parts = Math.ceil(gap / CARRY_CAPACITY);
    const minCarry = padHaulerMinCarry(level, onRoads);
    // The first body stays at least pad-sized. A later body is the uncovered
    // regen only: flooring it to 12 CARRY made a 100-energy hole cost more
    // than it returned, so the hole never got a creep.
    if (!(have > 0)) {
        if (parts < minCarry) parts = minCarry;
    } else if (parts < 2) {
        parts = 2;
    }
    if (carryParts > 0 && parts > carryParts) parts = carryParts;
    return Math.max(1, parts);
}

/**
 * Another hauler is owed while carry on the road is still under the target
 * (round trip plus overhead and margin). Decay of the uncovered energy costs
 * more than the body. The part cap and the room's hauler ceiling stop a convoy.
 */
function nextHaulerPays(have, rate, walk, targetCarry, carryParts, onRoads, level) {
    if (!(carryParts > 0) || !(rate > 0) || !(walk > 0)) return false;
    const need = targetCarry > 0 ? targetCarry : rate * haulRoundTrip(walk);
    if (!(need > have)) return false;
    // Body cost used to reject the top-up. The uncovered energy decays, so
    // any body that still fits under the target is worth spawning.
    return nextHaulerCarryParts(have, need, carryParts, onRoads, level, rate, walk) > 0;
}

/** How many haulers it takes to hold the target. Stops once that carry exists. */
function planHaulerCount(rate, walk, targetCarry, carryParts, onRoads, level) {
    let n = 0;
    let have = 0;
    while (n < 6) {
        if (n > 0 && !nextHaulerPays(have, rate, walk, targetCarry, carryParts, onRoads, level)) break;
        const parts = nextHaulerCarryParts(have, targetCarry, carryParts, onRoads, level, rate, walk);
        if (!(parts > 0)) break;
        have += parts * CARRY_CAPACITY;
        n++;
        if (targetCarry > 0 && have >= targetCarry) break;
    }
    return Math.max(1, n);
}

/**
 * Single source of truth for keeper-source sizing and haul rate.
 * sourceEnergy: source capacity. avoidTicks: regen window lost to keeper avoidance
 * (capped at 25% of regen). power: harvest power of the WORK fielded (omit for
 * capacity-only). tombShare: tombstone energy per tick.
 * Returns {saturationWork, maxRate, actualRate}.
 */
function keeperSourceRate(opts) {
    const o = opts || {};
    const sourceEnergy = o.sourceEnergy > 0 ? o.sourceEnergy : 0;
    const regen = ENERGY_REGEN_TIME;
    const avoid = Math.min(Math.max(0, o.avoidTicks || 0), regen * 0.25);
    const effectiveRegen = regen - avoid;
    // Game constant is 2 energy/tick per WORK. Guarded so the offline harness,
    // which does not define HARVEST_POWER, can still load and size sources.
    const perWork = typeof HARVEST_POWER === 'number' ? HARVEST_POWER : 2;
    const minSaturation = Math.ceil(sourceEnergy / (perWork * regen));
    const saturationWork = Math.max(minSaturation,
        Math.ceil(sourceEnergy / (perWork * effectiveRegen)));
    const maxRate = sourceEnergy / regen;
    const capped = o.power == null ? maxRate : Math.min(o.power, maxRate);
    const actualRate = capped + (o.tombShare || 0);
    return {saturationWork: saturationWork, maxRate: maxRate, actualRate: actualRate};
}

module.exports = {
    keeperSourceRate,
    HAUL_MARGIN,
    HAUL_OVERHEAD,
    HAUL_POOL_MARGIN,
    tileMoveTicks,
    haulTicksFromTiles,
    haulRoundTrip,
    carryEnergyForRate,
    haulerBodyCost,
    maxHaulerCarryParts,
    haulerUpkeepPerTick,
    padHaulerMinCarry,
    nextHaulerCarryParts,
    nextHaulerPays,
    planHaulerCount,
};
