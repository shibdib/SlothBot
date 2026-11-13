/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Per-carry loot rank. Market history wins when a row is already cached.
 * This module never calls getHistory. Missing prices use a fixed tier so a
 * carry of T3, ops, power, a rare commodity, or a bar beats a carry of a
 * base mineral or raw energy. Scores cache for a short TTL.
 *
 * Drops decay by ceil(amount / 1000) each tick. Tombstones and ruins use
 * ticksToDecay. A pile that will vanish soon is worth more, but not enough
 * to jump a tier. A pile that decays before the walk is discounted.
 */

'use strict';

const {listedSellPrice} = require('module.reactionPlan');

const PRICE_TTL = 50;
const LOOT_DISPATCH_RANGE = 5;
const HIGH_MULTIPLE = 45;
const ASSIGNED_RANGE = 3;

const FALLBACK_MULT = {
    energy: 1,
    H: 3,
    O: 3,
    U: 8,
    K: 8,
    Z: 8,
    L: 16,
    X: 22,
    G: 18,
    OH: 14,
    ZK: 14,
    UL: 14,
    power: 60,
    ops: 120,
    battery: 10,
    silicon: 30,
    metal: 30,
    biomass: 30,
    mist: 30,
    wire: 25,
    cell: 25,
    alloy: 25,
    condensate: 25,
    switch: 50,
    phlegm: 50,
    tube: 50,
    concentrate: 50,
    transistor: 150,
    tissue: 150,
    fixtures: 150,
    extract: 150,
    microchip: 300,
    muscle: 300,
    frame: 300,
    spirit: 300,
    circuit: 600,
    organoid: 600,
    hydraulics: 600,
    emanation: 600,
    device: 1200,
    organism: 1200,
    machine: 1200,
    essence: 1200,
    composite: 2000,
    crystal: 2000,
    liquid: 2000,
    utrium_bar: 80,
    lemergium_bar: 80,
    zynthium_bar: 80,
    keanium_bar: 80,
    ghodium_melt: 80,
    oxidant: 80,
    reductant: 80,
    purifier: 80,
    GH: 35, GO: 35, ZH: 35, ZO: 35, LO: 35, LH: 35, KO: 35, KH: 35, UH: 35, UO: 35,
    GHO2: 45, GH2O: 45, ZH2O: 45, ZHO2: 45, LHO2: 45, LH2O: 45, KH2O: 45, KHO2: 45, UH2O: 45, UHO2: 45,
    XGHO2: 250, XGH2O: 250, XZH2O: 250, XUH2O: 250, XLHO2: 250, XKHO2: 250,
    XKH2O: 250, XLH2O: 250, XUHO2: 250, XZHO2: 250,
};

let priceCache = Object.create(null);

function energyName() {
    return typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
}

function isEnergy(resource) {
    return !!resource && (resource === energyName() || resource === 'energy');
}

function nowTick() {
    return (typeof Game !== 'undefined' && Game && Game.time) || 0;
}

function clearPriceCache() {
    priceCache = Object.create(null);
}

function listHas(name, resource) {
    const list = typeof global !== 'undefined' ? global[name] : null;
    if (!list || !list.length) return false;
    for (let i = 0; i < list.length; i++) {
        if (list[i] === resource) return true;
    }
    return false;
}

function fallbackMultiplier(resource) {
    if (!resource) return 0;
    if (isEnergy(resource)) return 1;
    const built = FALLBACK_MULT[resource];
    if (built) return built;
    if (listHas('TIER_3_BOOSTS', resource)) return 250;
    if (listHas('TIER_2_BOOSTS', resource)) return 45;
    if (listHas('TIER_1_BOOSTS', resource)) return 35;
    if (listHas('BASE_COMPOUNDS', resource)) return 14;
    if (resource === (typeof RESOURCE_POWER !== 'undefined' ? RESOURCE_POWER : 'power')) return 60;
    if (resource === (typeof RESOURCE_OPS !== 'undefined' ? RESOURCE_OPS : 'ops')) return 120;
    if (listHas('HIGHER_COMMODITIES', resource)) return 2000;
    if (listHas('REGIONAL_5_COMMODITIES', resource)) return 1200;
    if (listHas('REGIONAL_4_COMMODITIES', resource)) return 600;
    if (listHas('REGIONAL_3_COMMODITIES', resource)) return 300;
    if (listHas('REGIONAL_2_COMMODITIES', resource)) return 150;
    if (listHas('REGIONAL_1_COMMODITIES', resource)) return 50;
    if (listHas('REGIONAL_0_COMMODITIES', resource)) return 25;
    if (listHas('BASE_COMMODITIES', resource)) return 30;
    if (listHas('COMPRESSED_COMMODITIES', resource)) {
        const battery = typeof RESOURCE_BATTERY !== 'undefined' ? RESOURCE_BATTERY : 'battery';
        return resource === battery ? 10 : 80;
    }
    if (listHas('BASE_MINERALS', resource)) return 8;
    return 6;
}

function marketPrice(resource) {
    if (!resource || typeof MARKET_HISTORY === 'undefined' || !MARKET_HISTORY) return 0;
    const row = MARKET_HISTORY[resource];
    if (!row) return 0;
    const data = row.data && typeof row.data === 'object' ? row.data : row;
    if (!data || typeof data !== 'object') return 0;
    return listedSellPrice(data) || 0;
}

function unitValue(resource) {
    if (!resource) return 0;
    const now = nowTick();
    const hit = priceCache[resource];
    if (hit && now - hit.t < PRICE_TTL) return hit.v;
    const market = marketPrice(resource);
    let value;
    if (market > 0) value = market;
    else {
        const base = isEnergy(resource) ? 1 : (marketPrice(energyName()) || 1);
        value = base * fallbackMultiplier(resource);
    }
    priceCache[resource] = {v: value, t: now};
    return value;
}

function valueMultiple(resource) {
    const energy = unitValue(energyName()) || 1;
    return unitValue(resource) / energy;
}

/**
 * Ticks until a dropped pile hits 0. Loss per tick is ceil(amount / 1000).
 */
function dropDecayTicks(amount) {
    if (!(amount > 0)) return 0;
    const loss = Math.ceil(amount / 1000);
    return Math.ceil(amount / loss);
}

/**
 * Credits for what one creep can pick up. range is chebyshev tiles.
 * ticksLeft null means a stable store. 0 means the pile is already gone.
 */
function lootScore(input) {
    if (!input || !input.resource || !(input.amount > 0)) return 0;
    const amount = input.amount;
    const carry = input.carry > 0 ? input.carry : amount;
    const take = Math.min(amount, carry);
    if (!(take > 0)) return 0;
    let score = unitValue(input.resource) * take;
    const ticksLeft = input.ticksLeft;
    const range = input.range || 0;
    if (ticksLeft != null) {
        if (!(ticksLeft > 0)) return 0;
        const walk = range > 0 ? range * 2 : 0;
        if (walk && ticksLeft < walk) score *= 0.15;
        else if (ticksLeft < 400) score *= 1 + 0.4 * (1 - ticksLeft / 400);
    }
    if (range > 1) score -= range * (unitValue(energyName()) || 1) * 0.25;
    return score;
}

function bestResource(store, carry) {
    if (!store) return null;
    let best = null;
    let bestScore = 0;
    for (const resource in store) {
        const amount = store[resource];
        if (typeof amount !== 'number' || !(amount > 0)) continue;
        const score = lootScore({resource, amount, carry, range: 0});
        if (score > bestScore) {
            bestScore = score;
            best = resource;
        }
    }
    return best;
}

function storeLootScore(store, carry) {
    const resource = bestResource(store, carry || 50);
    if (!resource) return 0;
    return lootScore({resource, amount: store[resource], carry: carry || 50, range: 0});
}

function highValueStore(store) {
    if (!store) return false;
    for (const resource in store) {
        const amount = store[resource];
        if (typeof amount !== 'number' || !(amount > 0)) continue;
        if (isEnergy(resource)) continue;
        const mult = fallbackMultiplier(resource);
        if (mult >= HIGH_MULTIPLE) return true;
        if (mult >= 16 && amount >= 100) return true;
    }
    return false;
}

function storeUsed(store) {
    if (!store) return 0;
    if (typeof store.getUsedCapacity === 'function') return store.getUsedCapacity() || 0;
    let used = 0;
    for (const resource in store) {
        const amount = store[resource];
        if (typeof amount === 'number' && amount > 0) used += amount;
    }
    return used;
}

/** Unramparted storage/terminal, or a loose pile a hauler should cross for. */
function storeWorthMarking(store) {
    if (!store) return false;
    if (highValueStore(store)) return true;
    return storeUsed(store) >= 200;
}

function roomHasHighValueLoose(ruins, tombstones) {
    const lists = [ruins, tombstones];
    for (let i = 0; i < lists.length; i++) {
        const list = lists[i];
        if (!list || !list.length) continue;
        for (let j = 0; j < list.length; j++) {
            const row = list[j];
            if (row && highValueStore(row.store)) return true;
        }
    }
    return false;
}

/**
 * Stronghold / robbery pile. High tier at any amount, or one 200-carry
 * of a cheaper resource (a full energy scoop, not a crumb).
 */
function pileWorth(store) {
    const resource = bestResource(store, 200);
    if (!resource) return null;
    const amount = store[resource];
    if (!(amount > 0)) return null;
    const score = unitValue(resource) * Math.min(amount, 200);
    if (!(score > 0)) return null;
    if (valueMultiple(resource) >= HIGH_MULTIPLE) return {resource, amount, score};
    const energy = unitValue(energyName()) || 1;
    if (score >= energy * 200) return {resource, amount, score};
    return null;
}

function passesGate(row, opts) {
    const amount = row.amount;
    const resource = row.resource;
    const range = row.range || 0;
    const carry = opts.carry > 0 ? opts.carry : amount;
    const take = Math.min(amount, carry);
    const high = valueMultiple(resource) >= HIGH_MULTIPLE;
    if (opts.mode === 'assigned') {
        if (range > ASSIGNED_RANGE) return false;
        if (opts.energyWaiting) return high && amount >= 1;
        if (isEnergy(resource)) return amount >= 100;
        if (high) return amount >= 1;
        // 100 energy of value. A speck of hydrogen is not a detour.
        return valueMultiple(resource) * take >= 100;
    }
    const maxRange = opts.maxRange > 0 ? opts.maxRange : 49;
    if (range > maxRange) return false;
    if (isEnergy(resource)) return amount >= 200 && range <= 5;
    if (high) return amount >= 1;
    if (valueMultiple(resource) * take < 100) return false;
    return range <= 12;
}

function betterLoot(best, row, opts) {
    if (!row || !row.resource || !(row.amount > 0)) return best || null;
    const options = opts || {};
    if (!passesGate(row, options)) return best || null;
    const score = lootScore({
        resource: row.resource,
        amount: row.amount,
        carry: options.carry,
        ticksLeft: row.ticksLeft,
        range: row.range || 0,
    });
    if (!(score > 0)) return best || null;
    if (!best || score > best.score) {
        return {
            id: row.id,
            resource: row.resource,
            amount: row.amount,
            range: row.range || 0,
            score,
        };
    }
    return best;
}

function pickBest(rows, opts) {
    let best = null;
    if (!rows || !rows.length) return null;
    for (let i = 0; i < rows.length; i++) best = betterLoot(best, rows[i], opts);
    return best;
}

function allowExitLink(store) {
    if (!store) return false;
    let used = 0;
    let energy = 0;
    if (typeof store.getUsedCapacity === 'function') {
        used = store.getUsedCapacity() || 0;
        energy = store[energyName()] || 0;
    } else {
        for (const resource in store) {
            const amount = store[resource];
            if (typeof amount !== 'number' || !(amount > 0)) continue;
            used += amount;
            if (isEnergy(resource)) energy += amount;
        }
    }
    return energy > 0 && used <= energy;
}

/**
 * Opportunistic field loot stays out of SK and sector-center rooms.
 * An explicit operation (stronghold, robbery) is allowed in.
 */
function skipOpportunistic(roomName, operation, intelSk) {
    if (operation) return false;
    if (intelSk) return true;
    if (!roomName) return true;
    if (typeof isSourceKeeperRoomName === 'function' && isSourceKeeperRoomName(roomName)) return true;
    if (typeof isSectorCenterRoomName === 'function' && isSectorCenterRoomName(roomName)) return true;
    return false;
}

/**
 * Robbery flag, or a nearby unowned intel.loot room.
 * opts: {manual, mine, sk, towers, armed, friendly, myReservation, linear}
 */
function shouldDispatchLoot(intel, opts) {
    const o = opts || {};
    if (o.mine) return false;
    if (o.sk || (intel && intel.sk)) return false;
    if (o.towers || (intel && intel.towers)) return false;
    if (o.armed) return false;
    if (o.friendly) return false;
    if (o.manual) return true;
    if (!intel || !intel.loot) return false;
    if (intel.owner) return false;
    if (o.myReservation) return false;
    if ((intel.threatLevel || 0) > 0) return false;
    return o.linear <= LOOT_DISPATCH_RANGE;
}

module.exports = {
    PRICE_TTL,
    LOOT_DISPATCH_RANGE,
    HIGH_MULTIPLE,
    ASSIGNED_RANGE,
    clearPriceCache,
    fallbackMultiplier,
    unitValue,
    valueMultiple,
    dropDecayTicks,
    lootScore,
    bestResource,
    storeLootScore,
    highValueStore,
    storeWorthMarking,
    roomHasHighValueLoose,
    pileWorth,
    betterLoot,
    pickBest,
    allowExitLink,
    skipOpportunistic,
    shouldDispatchLoot,
};
