/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pure power-bank and operator-ops decisions. No Game access, so node tests
 * can load this file and the tick path stays a few arithmetic checks.
 */

// Observer highway sweep is 8 rooms. Farther banks are staler and the walk
// eats most of a creep life, so only a fat bank is worth that trip.
const POWER_FRESH_RANGE = 8;
const POWER_FAR_MIN_AMOUNT = 2000;

// Deposit near full (Overmind keeps the creep on station until ~90%).
// Half a carry is the working stock for OPERATE_SPAWN / OPERATE_POWER.
const OPS_DEPOSIT_RATIO = 0.9;
const OPS_KEEP_RATIO = 0.5;
// One room's spawn + power + lab refreshes for thousands of ticks.
const OPS_ROOM_RESERVE = 2000;

function planPowerAttackers(opts) {
    const hits = opts.hits != null ? opts.hits : opts.maxHits;
    const ticksLeft = opts.ticksLeft;
    const dpsEach = opts.dpsEach;
    const space = Math.max(1, opts.space || 1);
    const cap = Math.min(space, opts.maxAttackers);
    const travel = (opts.linear + opts.exitHop) * opts.travelPerRoom;
    const onSite = opts.creepLife - opts.spawnTicks - travel;
    if (!(hits > 0) || !(ticksLeft > 0) || !(dpsEach > 0) || !(cap >= 1)) return null;
    // A body that arrives with almost no life left cannot hold the seat.
    if (onSite < opts.minOnSite) return null;
    for (let n = 1; n <= cap; n++) {
        // Replacements overlap, so calendar melee is hits / (n * dps),
        // not one life of damage.
        const mineTicks = Math.ceil(hits / (n * dpsEach));
        if (opts.spawnTicks + travel + mineTicks <= ticksLeft) return n;
    }
    return null;
}

function farBankTooSmall(amount, linear, freshRange, farMin) {
    if (amount == null || !(amount > 0)) return false;
    const range = freshRange != null ? freshRange : POWER_FRESH_RANGE;
    const minFar = farMin != null ? farMin : POWER_FAR_MIN_AMOUNT;
    return linear > range && amount < minFar;
}

function haulersDue(hits, dps, eta) {
    if (!hits) return true;
    if (!(dps > 0) || !(eta >= 0)) return false;
    return hits / dps <= eta;
}

function shouldDepositOps(carried, capacity, powerCount) {
    if (!(carried > 0) || !(capacity > 0)) return false;
    // A creep that only knows GENERATE_OPS has nothing to spend them on.
    if ((powerCount || 0) <= 1) return true;
    return carried >= capacity * OPS_DEPOSIT_RATIO;
}

function opsDepositAmount(carried, capacity, powerCount) {
    if (!(carried > 0)) return 0;
    if ((powerCount || 0) <= 1) return carried;
    const amount = Math.floor(carried - capacity * OPS_KEEP_RATIO);
    return amount > 0 ? amount : 0;
}

function shouldGenerateOps(carried, capacity, roomOps, powerCount) {
    if (!(capacity > 0)) return false;
    if (carried >= capacity) return false;
    if ((powerCount || 0) <= 1) return true;
    if ((roomOps || 0) >= OPS_ROOM_RESERVE && carried >= capacity * OPS_KEEP_RATIO) return false;
    return true;
}

module.exports = {
    POWER_FRESH_RANGE,
    POWER_FAR_MIN_AMOUNT,
    OPS_DEPOSIT_RATIO,
    OPS_KEEP_RATIO,
    OPS_ROOM_RESERVE,
    planPowerAttackers,
    farBankTooSmall,
    haulersDue,
    shouldDepositOps,
    opsDepositAmount,
    shouldGenerateOps,
};
