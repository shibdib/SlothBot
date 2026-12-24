/*
 * Siege stage 2 (SB-64): hostile rooms with 0-1 towers, sieged by an
 * UNBOOSTED quad. Off by default: LOWTOWER_ENABLED, or
 * global.SIEGE_LOWTOWER_ENABLED = true from the console.
 *
 * Pure helpers over (op, intel, now, room). Globals are read only behind
 * typeof guards so a harness can stub them.
 */

'use strict';

const LOWTOWER_ENABLED = false;
const LOWTOWER_CAP = 1;
const LOWTOWER_WAVE_LIMIT = 4;
const MAX_TOWERS = 1;
const QUAD = 4;
// Cover verdicts are cached per room (CPU): the planner and spawn loop ask
// for the same room many times a tick. A tower-count change invalidates it.
const COVER_TTL = 100;
const COVER_CACHE = Object.create(null);

function enabled() {
    if (typeof global !== 'undefined' && global.SIEGE_LOWTOWER_ENABLED === true) return true;
    return LOWTOWER_ENABLED;
}

function cap() {
    if (typeof global !== 'undefined' && typeof global.SIEGE_LOWTOWER_CAP === 'number') {
        return global.SIEGE_LOWTOWER_CAP;
    }
    return LOWTOWER_CAP;
}

function listHas(list, value) {
    return !!list && typeof list.includes === 'function' && list.includes(value);
}

function intelFor(name) {
    if (!name || typeof INTEL === 'undefined' || !INTEL) return null;
    return INTEL[name] || null;
}

// An unboosted quad out-heals the room's close-range dump. Pool is four
// bodies of healParts each, at 12 per part, less the 10% tough/shot margin:
// 4 * 20 * 12 * 0.9 = 864. One tower dumps 600; two would be 1200.
function unboostedCovers(intel, dest) {
    if (!intel) return false;
    const towers = intel.towers || 0;
    const name = dest || intel.name;
    const now = (typeof Game !== 'undefined' && Game && Game.time) || 0;
    const hit = name ? COVER_CACHE[name] : null;
    if (hit && hit.towers === towers && now >= hit.at && now - hit.at < COVER_TTL) return hit.ok;
    const ok = coverVerdict(intel, name, towers);
    if (name) COVER_CACHE[name] = {at: now, towers: towers, ok: ok};
    return ok;
}

function _resetCacheForTest() {
    for (const k in COVER_CACHE) delete COVER_CACHE[k];
}

// One stable cover input: the close-range tower dump. It already carries
// towerData/defender habit, but not the siegeTile work-tile falloff that
// let a far tile shrink the count (getSiegeTowerDamage). Fall back to
// getSiegeTowerDamage only when closeTowerDump is unavailable (harness stub).
function towerDump(intel) {
    if (!intel) return null;
    try {
        const boosts = require('bodySiegeBoosts');
        if (boosts && typeof boosts.closeTowerDump === 'function') {
            const damage = boosts.closeTowerDump(intel);
            if (typeof damage === 'number' && isFinite(damage)) return damage;
        }
        if (boosts && typeof boosts.getSiegeTowerDamage === 'function') {
            const damage = boosts.getSiegeTowerDamage(intel);
            if (typeof damage === 'number' && isFinite(damage)) return damage;
        }
    } catch (e) { /* no modeled damage */ }
    return null;
}

function coverVerdict(intel, name, towers) {
    const damage = towerDump(intel);
    const known = typeof damage === 'number' && isFinite(damage) && damage > 0;
    // No modeled damage: a towerless room is covered, a towered one fails closed.
    if (!known) return towers === 0;
    let healParts = 20;
    try {
        const hp = require('bodySiegeBoosts').getMaxSiegeHealParts(0, 5, 1);
        if (typeof hp === 'number' && hp > 0) healParts = hp;
    } catch (e) { /* fallback of 20 stays */
    }
    const healPower = typeof HEAL_POWER !== 'undefined' ? HEAL_POWER : 12;
    const pool = healParts * QUAD * healPower * 9 / 10;
    return damage <= pool;
}

function eligible(intel, dest) {
    if (!enabled()) return false;
    if (!intel || !intel.owner) return false;
    const owner = intel.owner;
    if (typeof MY_USERNAME !== 'undefined' && owner === MY_USERNAME) return false;
    if (typeof FRIENDLIES !== 'undefined' && listHas(FRIENDLIES, owner)) return false;
    if (typeof NO_DIRECT_ATTACKS !== 'undefined' && listHas(NO_DIRECT_ATTACKS, owner)) return false;
    if ((intel.towers || 0) > MAX_TOWERS) return false;
    if (typeof MAX_LEVEL === 'undefined' || !(MAX_LEVEL >= 6)) return false;
    return unboostedCovers(intel, dest || intel.name);
}

// Evaluated fresh every time. The op.lowTower stamp is an output only.
function applies(op, intel, dest) {
    if (!op || op.type !== 'roomDenial') return false;
    return eligible(intel, dest);
}

function stamp(op, intel, dest) {
    if (!op) return false;
    if (op.lowTower) return true;
    if (applies(op, intel, dest)) {
        op.lowTower = 1;
        op.boostTier = 'none';
        op.boosts = undefined;
        op.optionalBoosts = undefined;
        if (!op.manual) op.waveLimit = LOWTOWER_WAVE_LIMIT;
        return true;
    }
    if (op.lowTower) op.lowTower = undefined;
    return false;
}

function count(exceptKey) {
    if (typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) return 0;
    let n = 0;
    for (const key in Memory.targetRooms) {
        if (key === exceptKey) continue;
        const op = Memory.targetRooms[key];
        if (op && op.type === 'roomDenial' && op.lowTower) n++;
    }
    return n;
}

function capOk(exceptKey) {
    return count(exceptKey) < cap();
}

// '' while the op may continue. Uncommitted: tower growth or cover fail
// aborts immediately. Committed (wave out): the condition must hold across
// two consecutive sweeps (lowTowerStrike). 'waves' = wave limit spent.
// True when any roomDenial creep is still bound to this destination, whether
// walking, spawning, or sitting in the room. Only read on a bad sample.
function waveLive(name) {
    if (!name || typeof Game === 'undefined' || !Game || !Game.creeps) return false;
    for (const n in Game.creeps) {
        const mem = Game.creeps[n] && Game.creeps[n].memory;
        if (!mem || mem.operation !== 'roomDenial') continue;
        if (mem.destination === name) return true;
        // In transit to the staging room for this dest, still bound to it.
        if (mem.misc && mem.misc.stagingRoom === name
            && (mem.lowTowerMuster || mem.lowTowerReleased || mem.lowTower)) return true;
    }
    return false;
}

// Dojo trace for a bad read or an abort. Never affects the verdict.
function traceLowTower(op, name, intel, reason, committed, now, damage) {
    if (typeof Memory === 'undefined' || !Memory || Memory.dojoDebug !== true) return;
    try {
        require('dojoDebug').dbg('lowtower', {
            dest: name,
            reason: reason,
            towers: intel ? (intel.towers || 0) : null,
            damage: damage == null ? null : damage,
            committed: committed,
            badSince: op.lowTowerBadSince == null ? null : op.lowTowerBadSince,
            now: now,
        });
    } catch (e) { /* trace must not change the verdict */
    }
}

// '' while the op may continue. A bad read always resets when it clears.
// Uncommitted: tower growth or cover fail aborts at once. Committed (a wave
// out, a squad flag, or a live body): the failure must last longer than
// COVER_TTL, so at least one fresh read has confirmed it.
function abortReason(op, intel, now, dest) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    const t = typeof now === 'number' ? now : ((typeof Game !== 'undefined' && Game && Game.time) || 0);
    const name = dest || op.name || (intel && intel.name);
    let reason = '';
    // A pending strike must be confirmed by a fresh read, not a cached verdict.
    if ((op.lowTowerStrike || 0) > 0 && name) delete COVER_CACHE[name];
    if (intel && (intel.towers || 0) > MAX_TOWERS) reason = 'towers';
    else if (intel && !unboostedCovers(intel, name)) reason = 'cover';
    if (!reason) {
        op.lowTowerBadSince = undefined;
        op.lowTowerStrike = undefined;
        if ((op.waves || 0) >= LOWTOWER_WAVE_LIMIT) {
            const committed = !!(op.initialFormUp || op.committed || op.launchTick || (op.waves || 0) > 0 || waveLive(name));
            traceLowTower(op, name, intel, 'waves', committed, t, towerDump(intel));
            return 'waves';
        }
        return '';
    }
    // Checked only on a bad read, so the wave lookup stays off the good path.
    // Live or in-transit bodies count as committed, not only op flags: a
    // mustering wave whose op flags were never set must still get a fresh
    // confirming read before it aborts.
    const committed = !!(op.initialFormUp || op.committed || op.launchTick || (op.waves || 0) > 0 || waveLive(name));
    if (op.lowTowerBadSince == null) op.lowTowerBadSince = t;
    traceLowTower(op, name, intel, reason, committed, t, towerDump(intel));
    if (!committed) return reason;
    // Committed: two consecutive bad sweeps (the second on a fresh read), or a
    // failure that has lasted longer than the cover cache window.
    op.lowTowerStrike = (op.lowTowerStrike || 0) + 1;
    if (op.lowTowerStrike >= 2 || t - op.lowTowerBadSince > COVER_TTL) return reason;
    return '';
}

// Escalation point. Returns the next tier for a stamped op whose abort
// reason is set; stage 3 plugs in here before falling back to abort. A
// stage-3 handler may return {tier, why} to replace the caller-facing reason.
// 'none' means no escalation tier is available yet, so the caller aborts.
function handoff(op, intel, reason) {
    if (!op || !reason) return '';
    return 'none';
}

// A towerless room stays a roomDenial while it still has spawns or armed
// defenders. Otherwise it is a plain guard job.
function holdsAsDenial(op, room) {
    if (!op || !room) return false;
    if (!applies(op, intelFor(room.name), room.name)) return false;
    let spawns = 0;
    try {
        if (typeof FIND_HOSTILE_SPAWNS !== 'undefined' && typeof room.find === 'function') {
            spawns = (room.find(FIND_HOSTILE_SPAWNS) || []).length;
        } else if (room.hostileStructures) {
            spawns = room.hostileStructures.filter((s) => s && s.structureType === 'spawn').length;
        }
    } catch (e) {
        spawns = 0;
    }
    if (spawns > 0) return true;
    const attack = typeof ATTACK !== 'undefined' ? ATTACK : 'attack';
    const ranged = typeof RANGED_ATTACK !== 'undefined' ? RANGED_ATTACK : 'ranged_attack';
    const hostiles = room.hostileCreeps || [];
    for (let i = 0; i < hostiles.length; i++) {
        const c = hostiles[i];
        if (c && typeof c.hasActiveBodyparts === 'function'
            && (c.hasActiveBodyparts(attack) || c.hasActiveBodyparts(ranged))) {
            return true;
        }
    }
    return false;
}

// Stamps seeded ops that apply. Returns [{key, why}] for stamped ops that must
// abort; the caller owns the abort actions (queue drop, backoff, delete).
function sweep(now) {
    const out = [];
    if (!enabled() || typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) return out;
    const t = typeof now === 'number' ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op || op.type !== 'roomDenial') continue;
        const intel = intelFor(key);
        if (op.lowTower) {
            const why = abortReason(op, intel, t, key);
            if (why) {
                const handed = handoff(op, intel, why);
                const isObj = !!handed && typeof handed === 'object';
                const tier = isObj ? (handed.tier || 'none') : (handed || 'none');
                const reason = isObj && handed.why ? handed.why : why;
                out.push({key: key, why: reason, tier: tier});
            }
            continue;
        }
        if (intel && applies(op, intel, key)) stamp(op, intel, key);
    }
    return out;
}

// True when the roomDenial op for dest is stamped as a low-tower wave.
// Those waves go unboosted: no lab walk, no boost reserve.
function isLowTowerDest(dest) {
    if (!dest || typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) return false;
    const op = Memory.targetRooms[dest];
    // The stamp is only ever written on roomDenial ops (see stamp()).
    return !!(op && op.type === 'roomDenial' && op.lowTower);
}

function isLowTowerWave(dest) {
    return isLowTowerDest(dest);
}

function isLowTowerCreep(creep) {
    if (!creep || !creep.memory) return false;
    const mem = creep.memory;
    if (mem.lowTowerMuster || mem.lowTowerReleased || mem.lowTower) return true;
    if (isLowTowerDest(mem.destination)) return true;
    // A follower whose destination has not synced to the leader's yet is
    // still part of the low-tower wave.
    try {
        const leaderId = mem.groupLeader;
        if (leaderId && typeof Game !== 'undefined' && Game && Game.getObjectById) {
            const leader = Game.getObjectById(leaderId);
            if (leader && leader.memory && isLowTowerDest(leader.memory.destination)) return true;
        }
    } catch (e) { /* leader lookup must not change the verdict */ }
    return false;
}

module.exports = {
    LOWTOWER_ENABLED: LOWTOWER_ENABLED,
    LOWTOWER_CAP: LOWTOWER_CAP,
    LOWTOWER_WAVE_LIMIT: LOWTOWER_WAVE_LIMIT,
    MAX_TOWERS: MAX_TOWERS,
    QUAD: QUAD,
    enabled: enabled,
    cap: cap,
    unboostedCovers: unboostedCovers,
    _resetCacheForTest: _resetCacheForTest,
    eligible: eligible,
    applies: applies,
    stamp: stamp,
    count: count,
    capOk: capOk,
    abortReason: abortReason,
    handoff: handoff,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
};
