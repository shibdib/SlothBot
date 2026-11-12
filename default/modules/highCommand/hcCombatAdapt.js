/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Pure combat decisions: wave escalation, siege-economy score, nuke-repair
 * learning, and whether an existing military body can fill a spawn.
 * No Game/Memory reads. Callers pass the tick and the tables.
 */

'use strict';

const DECAY_TICKS = 1500;
const BUMP_COOLDOWN = 1000;
const LEVEL_CAP = 8;
const POOL_CAP = 8;
const IDLE_TTL_MIN = 200;
const IDLE_HOLD = 600;
const TTL_PER_ROOM = 50;
const TTL_ARRIVE = 150;
const MAX_REUSE_ROOMS = 6;
const NUKE_RANGE_DAMAGE = 5000000;
const NUKE_REPAIR_PENALTY = 800;

const COMBAT_PART = {attack: 1, ranged_attack: 1, heal: 1};
const COMBAT_BOOST = {
    UH: 2, UH2O: 3, XUH2O: 4,
    KO: 2, KHO2: 3, XKHO2: 4,
    LO: 2, LHO2: 3, XLHO2: 4,
};

function decayLevel(level, at, now) {
    const n = level || 0;
    if (n <= 0) return {level: 0, at: now};
    const start = at == null ? now : at;
    const steps = Math.floor((now - start) / DECAY_TICKS);
    if (steps <= 0) return {level: n, at: start};
    return {level: Math.max(0, n - steps), at: start + steps * DECAY_TICKS};
}

// One combat-part sum. 1.1x / 1.5x / 2x raise the next wave and pull it forward.
// No friendlies in the room: only a real body (4+ parts) counts, as a 2x gap.
function gapBump(enemy, ours) {
    if (!(enemy > 0)) return null;
    if (!(ours > 0)) {
        if (enemy < 4) return null;
        return {bump: 4, sooner: 400};
    }
    const ratio = enemy / ours;
    if (ratio >= 2) return {bump: 4, sooner: 400};
    if (ratio >= 1.5) return {bump: 2, sooner: 200};
    if (ratio >= 1.1) return {bump: 1, sooner: 100};
    return null;
}

function launchPull(level) {
    if (!level || level < 1) return 0;
    if (level >= 4) return 400;
    if (level >= 2) return 200;
    return 100;
}

function applyGap(state, enemy, ours, now) {
    const src = state || {};
    const d = decayLevel(src.level || 0, src.at == null ? now : src.at, now);
    let level = d.level;
    let at = d.at;
    let seen = src.seen || 0;
    const gap = gapBump(enemy, ours);
    if (gap && (!seen || now - seen >= BUMP_COOLDOWN)) {
        level = Math.min(LEVEL_CAP, level + gap.bump);
        at = now;
        seen = now;
    }
    return {level: level, at: at, seen: seen, sooner: launchPull(level)};
}

// Tower baseline is 2 or 4. Level 2+ (a 1.5x gap, or two 1.1x gaps) promotes a duo.
function escalatedWaitFor(baseline, level) {
    const base = baseline >= 4 ? 4 : 2;
    if ((level || 0) >= 2 && base === 2) return 4;
    return base;
}

function combatParts(body) {
    if (!body || !body.length) return 0;
    let n = 0;
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        if (!p) continue;
        const type = p.type || p;
        if (!COMBAT_PART[type]) continue;
        if (p.hits === 0) continue;
        n += (p.boost && COMBAT_BOOST[p.boost]) || 1;
    }
    return n;
}

function siegeEconomyAdjust(intel, type, now) {
    if (!intel) return 0;
    if (intel.cached && (now || 0) - intel.cached > 5000) return 0;
    let adj = 0;
    const knowStor = intel.storageEnergy != null;
    const knowTerm = intel.terminalEnergy != null;
    if (knowStor || knowTerm) {
        const energy = (knowStor ? intel.storageEnergy : 0) + (knowTerm ? intel.terminalEnergy : 0);
        if (energy <= 0) adj -= 400;
        else if (energy < 10000) adj -= 250;
        else if (energy < 50000) adj -= Math.round((1 - energy / 50000) * 150);
    }
    const med = intel.rampartMedHP || 0;
    const max = intel.rampartMaxHP || 0;
    if (max > 100000 && med > 0) {
        if (med < max * 0.5) adj -= 150;
        else if (med < max * 0.8) adj -= 60;
    }
    const t = now || 0;
    if (intel.safeModeCooldown && intel.safeModeCooldown - t > 10000) adj -= 200;
    if (type && type !== 'roomDenial' && type !== 'stronghold') adj = Math.round(adj / 2);
    return adj;
}

function nukeRangeDamage() {
    const d = typeof NUKE_DAMAGE !== 'undefined' ? NUKE_DAMAGE : null;
    if (Array.isArray(d) && d.length) return d.length > 1 ? d[1] : d[0];
    if (d && typeof d === 'object') {
        if (d[2]) return d[2];
        if (d[1]) return d[1];
    }
    if (typeof d === 'number' && d > 0) return Math.floor(d / 2);
    return NUKE_RANGE_DAMAGE;
}

// Before/after rampart hits under one nuke. Growth past half the range-2
// splash, or a new rampart in the blast, means this player reinforces.
function classifyNukeRepair(watch) {
    if (!watch || watch.hits0 == null || watch.hits == null) return false;
    if ((watch.n || 0) > (watch.n0 || 0)) return true;
    return (watch.hits - watch.hits0) > nukeRangeDamage() / 2;
}

function repairsNukes(owner, table) {
    if (!owner) return false;
    const t = table || (typeof Memory !== 'undefined' ? Memory._nukeFix : null);
    return !!(t && t[owner]);
}

function bodyCounts(body) {
    const counts = {};
    if (!body) return counts;
    for (let i = 0; i < body.length; i++) {
        const p = body[i];
        const type = p && p.type ? p.type : p;
        if (!type) continue;
        counts[type] = (counts[type] || 0) + 1;
    }
    return counts;
}

function bodyCovers(haveBody, needBody) {
    const have = bodyCounts(haveBody);
    const need = bodyCounts(needBody);
    for (const type in need) {
        if ((have[type] || 0) < need[type]) return false;
    }
    return true;
}

function withinReuseRange(hops) {
    return (hops || 0) <= MAX_REUSE_ROOMS;
}

function ttlFits(ttl, hops) {
    if (!(ttl > 0)) return false;
    return (hops || 0) * TTL_PER_ROOM + TTL_ARRIVE <= ttl;
}

function hasAnyBoost(body) {
    if (!body) return false;
    for (let i = 0; i < body.length; i++) {
        if (body[i] && body[i].boost) return true;
    }
    return false;
}

// Prefer a boosted body, then the one closest to the colony, then TTL.
function pickClaim(candidates, needBody) {
    let best = null;
    let bestBoost = -1;
    let bestHops = Infinity;
    let bestTtl = -1;
    if (!candidates) return null;
    for (let i = 0; i < candidates.length; i++) {
        const c = candidates[i];
        if (!c || !bodyCovers(c.body, needBody)) continue;
        const hops = c.hops || 0;
        const spawnHops = c.spawnHops != null ? c.spawnHops : hops;
        if (!withinReuseRange(spawnHops) || !ttlFits(c.ttl, hops)) continue;
        const boosted = hasAnyBoost(c.body) ? 1 : 0;
        const better = boosted > bestBoost
            || (boosted === bestBoost && (spawnHops < bestHops || (spawnHops === bestHops && c.ttl > bestTtl)));
        if (!better) continue;
        best = c;
        bestBoost = boosted;
        bestHops = spawnHops;
        bestTtl = c.ttl;
    }
    return best;
}

function canPark(view, poolSize) {
    if (!view || view.spawning) return false;
    if (!(view.ttl >= IDLE_TTL_MIN)) return false;
    const role = view.role;
    if (role !== 'longbow' && role !== 'longbowSquad' && role !== 'siegeDuo'
        && role !== 'attacker' && role !== 'cleaner') return false;
    if (combatParts(view.body) < 1) return false;
    if (view.already) return true;
    return (poolSize || 0) < POOL_CAP;
}

module.exports = {
    DECAY_TICKS,
    BUMP_COOLDOWN,
    LEVEL_CAP,
    POOL_CAP,
    IDLE_TTL_MIN,
    IDLE_HOLD,
    NUKE_REPAIR_PENALTY,
    decayLevel,
    gapBump,
    launchPull,
    applyGap,
    escalatedWaitFor,
    combatParts,
    siegeEconomyAdjust,
    nukeRangeDamage,
    classifyNukeRepair,
    repairsNukes,
    bodyCovers,
    withinReuseRange,
    ttlFits,
    pickClaim,
    canPark,
};
