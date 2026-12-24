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
function unboostedCovers(intel, dest, fresh) {
    if (!intel) return false;
    const towers = intel.towers || 0;
    const name = dest || intel.name;
    const now = (typeof Game !== 'undefined' && Game && Game.time) || 0;
    const hit = name ? COVER_CACHE[name] : null;
    // A fresh read bypasses the cache so a stale verdict cannot confirm a failure.
    if (!fresh && hit && hit.towers === towers && now >= hit.at && now - hit.at < COVER_TTL) return hit.ok;
    const detail = coverDetail(intel, towers);
    // Unknown damage is inconclusive, not a confirmed verdict. Do not cache
    // it: a transient intel gap must not poison eligibility for a full TTL
    // and then flip the verdict at expiry (phase-flip / oscillate).
    if (name && detail.known) COVER_CACHE[name] = {at: now, towers: towers, ok: detail.ok};
    return detail.ok;
}

function _resetCacheForTest() {
    for (const k in COVER_CACHE) delete COVER_CACHE[k];
}

function coverDetail(intel, towers) {
    let damage = null;
    try {
        const model = require('bodySiegeBoosts');
        if (model && typeof model.closeTowerDump === 'function') {
            damage = model.closeTowerDump(intel);
        } else {
            damage = model.getSiegeTowerDamage(intel);
        }
    } catch (e) {
        damage = null;
    }
    const known = typeof damage === 'number' && isFinite(damage) && damage > 0;
    // No modeled damage: a towerless room is covered, a towered one fails
    // closed for eligibility. Callers that abort a committed squad must
    // treat known=false as inconclusive, not as a confirmed cover failure.
    if (!known) return {known: false, damage: null, ok: towers === 0};
    let healParts = 20;
    try {
        const hp = require('bodySiegeBoosts').getMaxSiegeHealParts(0, 5, 1);
        if (typeof hp === 'number' && hp > 0) healParts = hp;
    } catch (e) { /* fallback of 20 stays */
    }
    const healPower = typeof HEAL_POWER !== 'undefined' ? HEAL_POWER : 12;
    const pool = healParts * QUAD * healPower * 9 / 10;
    return {known: true, damage: damage, ok: damage <= pool};
}

function coverVerdict(intel, name, towers) {
    return coverDetail(intel, towers).ok;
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

// True when any creep is still bound to this destination, whether walking,
// spawning, or sitting in the room. Only read on a bad sample.
// A body with this destination is part of the effort even when its memory
// does not carry the operation tag (older spawns, squad-tagged bodies), so
// the op must not be torn down underneath it.
function waveLive(name) {
    if (!name || typeof Game === 'undefined' || !Game || !Game.creeps) return false;
    for (const n in Game.creeps) {
        const mem = Game.creeps[n] && Game.creeps[n].memory;
        if (!mem || mem.destination !== name) continue;
        if (mem.operation === 'roomDenial' || mem.lowTower || mem.squad) return true;
        if (mem.operation == null) return true;
    }
    return false;
}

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

// reason is the fail-closed verdict used for uncommitted ops. confirmed is
// the same failure only when it is actually observed: towers over the cap,
// or known modeled damage over the unboosted heal pool. Unknown damage on
// a towered room is reason='cover' but confirmed='' (inconclusive), so a
// transient or stale reread cannot confirm an abort for a committed squad.
function badDetail(intel, name) {
    if (!intel) return {reason: '', confirmed: ''};
    const towers = intel.towers || 0;
    if (towers > MAX_TOWERS) return {reason: 'towers', confirmed: 'towers'};
    const detail = coverDetail(intel, towers);
    if (name && detail.known) {
        const now = (typeof Game !== 'undefined' && Game && Game.time) || 0;
        COVER_CACHE[name] = {at: now, towers: towers, ok: detail.ok};
    }
    if (detail.ok) return {reason: '', confirmed: ''};
    return {reason: 'cover', confirmed: detail.known ? 'cover' : ''};
}

// '' while the op may continue. A known-good read always resets the latch.
// Uncommitted: tower growth or cover fail aborts at once. Committed (a wave
// out, a squad flag, or a live body): repeated confirmed bad samples must
// span at least TRANSIT_WINDOW before the op aborts (see decide()).
function badReason(intel, name) {
    return badDetail(intel, name).reason;
}

function isCommitted(op, name) {
    return !!(op.initialFormUp || op.committed || (op.waves || 0) > 0 || waveLive(name));
}

// Single escalation/abort policy for stamped low-tower ops. A transient
// bad read (tower growth or cover fail) preserves a committed squad or
// outstanding wave; the same condition sustained for TRANSIT_WINDOW
// ticks aborts. Uncommitted ops and the wave limit abort at once. With
// stages 3/4 absent, handoff() is the abort tier: callers must stop
// launching the unboosted attack and clear the op. Idempotent within a
// tick, so sweep() and the pause loop can both ask it.
function decide(op, intel, now) {
    const t = typeof now === 'number' ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    if (!enabled() || !op || op.type !== 'roomDenial' || !op.lowTower) {
        return {action: 'keep', why: '', tier: '', sustained: false, committed: false};
    }
    const name = op.name || (intel && intel.name);
    const committed = isCommitted(op, name);
    const wavesFull = (op.waves || 0) >= LOWTOWER_WAVE_LIMIT;
    // The wave limit only ends an op that has nothing in flight. A wave that
    // is already out is allowed to resolve; aborting it here strands the
    // squad mid-transit (oscillate / transit-stall). The wave counter itself
    // is not "in flight": it only records launches already finished.
    const inFlight = !!(op.initialFormUp || op.committed || waveLive(name));
    if (wavesFull && !inFlight) {
        return {action: 'abort', why: 'waves', tier: 'abort:waves', sustained: true, committed: false};
    }
    // No intel is no observation: it cannot confirm a failure, and for a
    // committed squad it must not reset the latch either. A later known-bad
    // sample can still confirm the earlier known-bad samples.
    if (!intel) {
        if (!committed) {
            op.lowTowerBadSince = undefined;
            op.lowTowerBadAt = undefined;
            op.lowTowerBadSamples = undefined;
        }
        return {action: 'keep', why: '', tier: '', sustained: false, committed: committed};
    }
    const detail = badDetail(intel, name);
    const reason = detail.reason;
    if (!reason) {
        // A known-good read clears the latch.
        op.lowTowerBadSince = undefined;
        op.lowTowerBadAt = undefined;
        op.lowTowerBadSamples = undefined;
        return {action: 'keep', why: '', tier: '', sustained: false, committed: committed};
    }
    if (!detail.confirmed) {
        // Fail-closed cover (unknown modeled damage on a towered room) is
        // not a confirmed bad observation. Uncommitted ops still fail
        // closed; a committed squad/wave is not torn down mid-transit by
        // a transient or stale reread, and the latch is preserved.
        if (!committed) {
            const why = wavesFull ? 'waves' : reason;
            return {action: 'abort', why: why, tier: handoff(op, intel, why), sustained: true, committed: committed};
        }
        traceLowTower(op, name, intel, reason, committed, t);
        return {action: 'keep', why: reason, tier: '', sustained: false, committed: committed};
    }
    // Confirmed bad sample (towers over cap, or known damage over pool).
    // Count distinct-tick samples so repeated calls within one tick are
    // idempotent and a single reread cannot confirm itself.
    if (op.lowTowerBadSince == null) {
        op.lowTowerBadSince = t;
        op.lowTowerBadSamples = 0;
    }
    if (op.lowTowerBadSamples == null) {
        // Latch preset before sample counting existed: the preset first
        // bad sample counts as one observation.
        op.lowTowerBadSamples = 1;
        if (op.lowTowerBadAt == null) op.lowTowerBadAt = op.lowTowerBadSince;
    }
    if (op.lowTowerBadAt !== t) {
        op.lowTowerBadSamples++;
        op.lowTowerBadAt = t;
    }
    traceLowTower(op, name, intel, detail.confirmed, committed, t);
    // Committed ops abort only on repeated known-bad samples spanning at
    // least one transit window: a fresh sample at least TRANSIT_WINDOW
    // after the first, distinct from that first sample. Uncommitted ops
    // abort on the first confirmed bad sample. This is not sticky: a
    // sustained confirmed failure still aborts via handoff().
    const sustained = op.lowTowerBadSamples >= 2 && t - op.lowTowerBadSince >= TRANSIT_WINDOW;
    if (!committed || sustained) {
        const why = wavesFull ? 'waves' : detail.confirmed;
        return {action: 'abort', why: why, tier: handoff(op, intel, why), sustained: true, committed: committed};
    }
    return {action: 'keep', why: detail.confirmed, tier: '', sustained: false, committed: committed};
}

function abortReason(op, intel, now) {
    const d = decide(op, intel, now);
    return d.action === 'abort' ? d.why : '';
}

 // Escalation point for the single policy. Returns the next tier for a
// stamped op whose abort reason is set. Stages 3/4 are absent, so a
// sustained abort hands off to 'abort:' + reason and the caller clears
// the op instead of launching more unboosted waves.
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
            const d = decide(op, intel, t);
            if (d.action === 'abort') {
                out.push({key: key, why: d.why, tier: d.tier, sustained: d.sustained, committed: d.committed});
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
    decide: decide,
    policy: decide,
    handoff: handoff,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
};
