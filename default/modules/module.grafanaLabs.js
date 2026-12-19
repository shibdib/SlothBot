/*
 * Lab, factory, nuker, power spawn, and boost collectors for module.grafana.
 * Pure move out of module.grafana (no behavior change).
 */

const {CRITICAL_T3, BOOST_SHORT} = require('module.grafanaConstants');
const {num, keyName, countKeys} = require('module.grafanaUtil');

function roomStock(room, resource) {
    if (!room || !resource) return 0;
    const storage = room.storage && room.storage.store;
    const terminal = room.terminal && room.terminal.store;
    return num(storage && storage[resource]) + num(terminal && terminal[resource]);
}

function boostTarget(room, boost) {
    if (!boost || typeof BOOST_AMOUNT !== 'function') return 0;
    const level = room && (room.level || (room.controller && room.controller.level)) || 0;
    try {
        return num(BOOST_AMOUNT(room && room.level ? room : {level: level}, boost));
    } catch (e) {
        return 0;
    }
}

function collectLabs(room) {
    const labs = room && room.labs;
    if (!labs || !labs.length) return null;
    let active = 0;
    const boosts = Object.create(null);
    for (let i = 0; i < labs.length; i++) {
        const lab = labs[i];
        if (!lab) continue;
        if ((lab.cooldown || 0) > 0) active++;
        const boost = lab.memory && lab.memory.neededBoost;
        if (!boost) continue;
        const k = keyName(boost);
        boosts[k] = (boosts[k] || 0) + 1;
    }
    const out = {active: active, idle: Math.max(0, labs.length - active)};
    const reaction = room.memory && room.memory.producingBoost;
    if (reaction) {
        out.reaction = String(reaction);
        const target = boostTarget(room, reaction);
        const deficit = target - roomStock(room, reaction);
        if (deficit > 0) out.deficit = Math.round(deficit);
    }
    if (countKeys(boosts)) out.boosts = boosts;
    return out;
}

function collectFactory(room) {
    const fac = room && room.factory;
    if (!fac) return null;
    const product = fac.memory && fac.memory.producing;
    const cooldown = num(fac.cooldown);
    return {
        level: num(fac.level),
        producing: product ? 1 : 0,
        cooldown: cooldown,
        state: !product ? 0 : (cooldown > 0 ? 1 : 2),
        product: product ? String(product) : '',
    };
}

function collectNuker(room) {
    const nuker = room && room.nuker;
    if (!nuker || !nuker.store) return null;
    const gKey = typeof RESOURCE_GHODIUM !== 'undefined' ? RESOURCE_GHODIUM : 'G';
    const eKey = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const ghodium = num(nuker.store[gKey]);
    const energy = num(nuker.store[eKey]);
    const cooldown = num(nuker.cooldown);
    const gCap = typeof NUKER_GHODIUM_CAPACITY === 'number' ? NUKER_GHODIUM_CAPACITY : 5000;
    const eCap = typeof NUKER_ENERGY_CAPACITY === 'number' ? NUKER_ENERGY_CAPACITY : 300000;
    let ready = 0;
    if (cooldown <= 0) {
        if (typeof nuker.store.getFreeCapacity === 'function') {
            ready = (!nuker.store.getFreeCapacity(gKey) && !nuker.store.getFreeCapacity(eKey)) ? 1 : 0;
        } else {
            ready = (ghodium >= gCap && energy >= eCap) ? 1 : 0;
        }
    }
    return {ready: ready, ghodium: ghodium, energy: energy, cooldown: cooldown};
}

function collectPowerSpawn(room) {
    const ps = room && room.powerSpawn;
    if (!ps || !ps.store) return null;
    const pKey = typeof RESOURCE_POWER !== 'undefined' ? RESOURCE_POWER : 'power';
    const eKey = typeof RESOURCE_ENERGY !== 'undefined' ? RESOURCE_ENERGY : 'energy';
    const power = num(ps.store[pKey]);
    const energy = num(ps.store[eKey]);
    const need = typeof POWER_SPAWN_ENERGY_RATIO === 'number' ? POWER_SPAWN_ENERGY_RATIO : 50;
    return {
        power: power,
        energy: energy,
        processing: (power > 0 && energy >= need) ? 1 : 0,
    };
}

function collectBoostGaps() {
    let missing = 0;
    let short = 0;
    for (let i = 0; i < CRITICAL_T3.length; i++) {
        let amt = 0;
        if (typeof getResourceTotal === 'function') amt = num(getResourceTotal(CRITICAL_T3[i]));
        if (amt <= 0) missing++;
        if (amt < BOOST_SHORT) short++;
    }
    return {missing: missing, short: short};
}

function topCounts(bag, cap) {
    const rows = [];
    if (bag) {
        for (const k in bag) {
            const n = bag[k] || 0;
            if (n > 0) rows.push([keyName(k), n]);
        }
    }
    rows.sort(function (a, b) {
        return b[1] - a[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    });
    const out = Object.create(null);
    const limit = cap > 0 ? cap : rows.length;
    for (let i = 0; i < rows.length && i < limit; i++) out[rows[i][0]] = rows[i][1];
    return out;
}

function collectBoostsReady() {
    const out = Object.create(null);
    const list = typeof TIER_3_BOOSTS !== 'undefined' ? TIER_3_BOOSTS : [];
    if (typeof getResourceTotal !== 'function') return out;
    for (let i = 0; i < list.length; i++) {
        const k = list[i];
        const amt = getResourceTotal(k);
        if (amt > 0) out[keyName(k)] = amt;
    }
    return out;
}

module.exports = {
    collectLabs,
    collectFactory,
    collectNuker,
    collectPowerSpawn,
    collectBoostGaps,
    collectBoostsReady,
    topCounts,
};
