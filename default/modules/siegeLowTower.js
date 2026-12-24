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
// A committed squad must see a bad condition on two samples at least this far
// apart (one full transit window) before the op is torn down.
const TRANSIT_WINDOW = 100;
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

function coverVerdict(intel, name, towers) {
    let damage = null;
    try {
        damage = require('bodySiegeBoosts').closeTowerDump(intel);
    } catch (e) {
        damage = null;
    }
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

 // Committed is an explicit op flag (see abortReason), not the presence of
// a live creep: a body bound to the destination does not by itself delay
// an abort for genuine tower growth or cover failure.

// Dojo trace for a bad read or an abort. Never affects the verdict.
function traceLowTower(op, name, intel, reason, committed, now) {
    if (typeof Memory === 'undefined' || !Memory || Memory.dojoDebug !== true) return;
    try {
        require('dojoDebug').dbg('lowtower', {
            dest: name,
            reason: reason,
            towers: intel ? (intel.towers || 0) : null,
            committed: committed,
            badSince: op.lowTowerBadSince == null ? null : op.lowTowerBadSince,
            now: now,
        });
    } catch (e) { /* trace must not change the verdict */
    }
}

 // '' while the op may continue. A bad read always resets when it clears.
// Uncommitted (no op.committed, no op.initialFormUp, and no waves out):
// tower growth or cover fail aborts at once with the real reason.
// Committed: only a transient-read guard applies. The same reason must be
// seen on two consecutive samples at least TRANSIT_WINDOW apart (not two
// consecutive ticks) before it aborts, so a stale re-read cannot tear down
// a squad mid-transit. A healthy read, or a change of reason, resets it.
// Only an explicitly committed squad gets the transient-read guard. A live
// creep bound to the destination does not by itself make the op committed.
function squadCommitted(op) {
    return !!(op && (op.committed || op.initialFormUp || (op.waves || 0) > 0));
}

function abortReason(op, intel, now) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    if ((op.waves || 0) >= LOWTOWER_WAVE_LIMIT) return 'waves';
    const name = op.name || (intel && intel.name);
    let reason = '';
    if (intel && (intel.towers || 0) > MAX_TOWERS) reason = 'towers';
    else if (intel && !unboostedCovers(intel, name)) reason = 'cover';
    if (!reason) {
        op.lowTowerBadSince = undefined;
        op.lowTowerBadReason = undefined;
        return '';
    }
    const committed = squadCommitted(op);
    if (!committed) {
        traceLowTower(op, name, intel, reason, committed, now);
        // Do not record the sample: an uncommitted abort must not poison
        // the guard if the op later commits.
        op.lowTowerBadSince = undefined;
        op.lowTowerBadReason = undefined;
        return reason;
    }
    if (op.lowTowerBadReason !== reason || op.lowTowerBadSince == null) {
        op.lowTowerBadReason = reason;
        op.lowTowerBadSince = now;
        traceLowTower(op, name, intel, reason, committed, now);
        return '';
    }
    traceLowTower(op, name, intel, reason, committed, now);
    if (now - op.lowTowerBadSince >= TRANSIT_WINDOW) return reason;
    return '';
}

 // Single escalation point for a confirmed abort. abortReason returns the
// raw reason ('towers' / 'cover' / 'waves'); sweep routes that reason
// through here to get the tier. Stage 3 plugs in here; until then the
// result is 'abort:' + reason.
function handoff(op, intel, reason) {
    if (!op || !reason) return '';
    return 'abort:' + reason;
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

 // Stamps seeded ops that apply. Returns [{key, why, tier}] for stamped ops
// that must abort, with tier routed through handoff(); the caller owns the
// abort actions (queue drop, backoff, delete).
function sweep(now) {
    const out = [];
    if (!enabled() || typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) return out;
    const t = typeof now === 'number' ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    for (const key in Memory.targetRooms) {
        const op = Memory.targetRooms[key];
        if (!op || op.type !== 'roomDenial') continue;
        const intel = intelFor(key);
        if (op.lowTower) {
            const why = abortReason(op, intel, t);
            if (why) {
                const tier = handoff(op, intel, why);
                out.push({key: key, why: why, tier: tier});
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
    const dest = creep && creep.memory && creep.memory.destination;
    return isLowTowerDest(dest);
}

module.exports = {
    LOWTOWER_ENABLED: LOWTOWER_ENABLED,
    LOWTOWER_CAP: LOWTOWER_CAP,
    LOWTOWER_WAVE_LIMIT: LOWTOWER_WAVE_LIMIT,
    TRANSIT_WINDOW: TRANSIT_WINDOW,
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
