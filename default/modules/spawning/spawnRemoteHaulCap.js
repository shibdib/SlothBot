/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Remote hauler carry cap helpers, split out of spawnRemote.js.
 */

// Conservative ceiling over carryEnergyForRate's own margin (HAUL_MARGIN 1.12,
// keeper rooms use HAUL_POOL_MARGIN 1.15 on the room total). Live plus queued
// carry above this is waste, not coverage.
const HAUL_CAP_RATIO = 1.2;
const HAUL_CAP_LOG_INTERVAL = 1500;
const haulCapLastLog = Object.create(null);

function haulCarryCap(targetCapacity) {
    return Math.ceil((targetCapacity || 0) * HAUL_CAP_RATIO);
}

/**
 * Parts for the next hauler body, or 0 to refuse. With no carry yet this is
 * the caller's size. Otherwise the body must keep have + body under the cap.
 * A short source (have < target) may take a smaller body that fits, min 2 CARRY.
 */
function fitHaulBody(have, targetCapacity, cap, bodyParts) {
    if (!(have > 0)) return bodyParts;
    if (have + bodyParts * CARRY_CAPACITY <= cap) return bodyParts;
    const fit = Math.floor((cap - have) / CARRY_CAPACITY);
    if (have < targetCapacity && fit >= 2) return Math.min(bodyParts, fit);
    return 0;
}

function logHaulCap(remoteName, sourceId, have, targetCapacity, cap, bodyParts) {
    const key = sourceId || remoteName || '';
    const last = haulCapLastLog[key];
    if (last !== undefined && Game.time - last < HAUL_CAP_LOG_INTERVAL) return;
    haulCapLastLog[key] = Game.time;
    const short = String(sourceId || '').slice(-4);
    console.log(`[HAULCAP] ${remoteName} ${short} have ${have} need ${targetCapacity} cap ${cap} body ${bodyParts}`);
}

const haulOverPlanLastLog = Object.create(null);

/** Rate-limited: a source is allowed more haulers than the estimator plan (keeper floor / urgent bump). */
function logHaulOverPlan(dest, sourceId, max, plan, keeperYield) {
    const key = sourceId || dest || '';
    const last = haulOverPlanLastLog[key];
    if (last !== undefined && Game.time - last < HAUL_CAP_LOG_INTERVAL) return;
    haulOverPlanLastLog[key] = Game.time;
    const short = String(sourceId || '').slice(-4);
    console.log(`[HAULPLAN] ${dest} ${short} max ${max} plan ${plan} keeper ${keeperYield ? 1 : 0}`);
}

module.exports = {
    HAUL_CAP_LOG_INTERVAL, haulCarryCap, fitHaulBody, logHaulCap, logHaulOverPlan,
};
