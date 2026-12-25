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
// A committed op ignores a one-read tower spike. The same elevated count
// must be observed on a second intel read before it can abort the op.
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
        damage = require('bodySiegeBoosts').getSiegeTowerDamage(intel, name);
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
        op.lowTowerLatched = undefined;
        op.lowTowerTowerCount = undefined;
        op.lowTowerTowerSince = undefined;
        op.lowTowerTowerSeen = undefined;
        op.lowTowerStrike = 0;
        op.lowTowerClean = 0;
        op.lowTowerStrikeSince = undefined;
        op.lowTowerCleanSince = undefined;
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

function isCommitted(op) {
    return !!(op.initialFormUp || op.committed || (op.waves || 0) > 0 || op.launchTick);
}

// True when the cover verdict is based on a modeled damage number (or a
// towerless room). A false verdict taken while damage is unknown is
// fail-closed and transient; latching it would poison the op for good.
function damageKnown(intel, name) {
    if (!intel) return false;
    if ((intel.towers || 0) === 0) return true;
    try {
        const damage = require('bodySiegeBoosts').getSiegeTowerDamage(intel, name);
        return typeof damage === 'number' && isFinite(damage) && damage > 0;
    } catch (e) {
        return false;
    }
}

// Cover verdict latched on the op at commit time. Per-tick re-reads of intel
// do not move a committed wave between phases. Do not latch a false verdict
// from an unknown damage model: return it live for this read, but let a
// later known read latch instead of poisoning the op with a transient false.
function latchCover(op, intel, dest) {
    if (!op || !intel || !isCommitted(op)) return;
    // Preserve the commit-time baseline even when the role wrote the cover
    // latch first. Only growth beyond this baseline is a new tower threat.
    if (op.lowTowerTowerCount === undefined) {
        op.lowTowerTowerCount = Math.min(intel.towers || 0, MAX_TOWERS);
    }
    if (op.lowTowerLatched !== undefined) return;
    const ok = unboostedCovers(intel, dest);
    if (!ok && !damageKnown(intel, dest)) return;
    op.lowTowerLatched = ok ? 1 : 0;
}

// Latched verdict for a committed op, otherwise the live verdict.
// A committed op latches on first read so a per-tick intel re-read (or a
// sweep() that runs after the role) cannot flip the phase before the latch
// is written.
function latchedCover(op, dest, intel) {
    // abortReason supplies its fresh read directly; role callers may omit it.
    const read = intel || intelFor(dest);
    if (op && read && isCommitted(op)) latchCover(op, read, dest);
    if (op && op.lowTowerLatched !== undefined) return op.lowTowerLatched === 1;
    return unboostedCovers(read, dest);
}

// '' while the op may continue. Uncommitted: tower growth or cover fail
// aborts immediately. Committed (wave out): the condition must hold across
// two consecutive sweeps (lowTowerStrike), and a clean read must persist
// across two sweeps before the strike clears. 'waves' = wave limit spent.
function abortReason(op, intel, now) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    if ((op.waves || 0) >= LOWTOWER_WAVE_LIMIT) return 'waves';
    // A squad with a wave out is committed, whatever flag the dojo set late.
    // A wave in transit (launchTick set by the role) is committed too.
    const committed = isCommitted(op);
    const name = op.name || (intel && intel.name);
    const t = typeof now === 'number' ? now : ((typeof Game !== 'undefined' && Game.time) || 0);
    if (committed) latchCover(op, intel, name);
    let reason = '';
    let towerGrowth = false;
    const towers = intel ? (intel.towers || 0) : 0;
    if (intel && towers > MAX_TOWERS) {
        const baseline = op.lowTowerTowerCount === undefined ? MAX_TOWERS : op.lowTowerTowerCount;
        if (!committed || towers > baseline) {
            reason = 'towers';
            towerGrowth = committed;
        }
    }
    // Cover is judged on the live verdict. A committed op needs two
    // consecutive failing sweeps (strike) to abort, so a per-tick re-read
    // cannot flip the phase, and a verdict taken while the damage model is
    // unknown is never counted against it. The commit-time latch stays
    // authoritative for the role's commit and survival decisions.
    if (!reason && intel) {
        const covered = unboostedCovers(intel, name)
            || (committed && !damageKnown(intel, name));
        if (!covered) reason = 'cover';
    }
    // A different or clean read re-arms tower confirmation. The strike
    // itself is cleared only by the persistent-clean logic below.
    if (committed && !towerGrowth) {
        op.lowTowerTowerSince = undefined;
        op.lowTowerTowerSeen = undefined;
    }
    if (!reason) {
        if (!committed || !(op.lowTowerStrike > 0)) {
            op.lowTowerStrike = 0;
            op.lowTowerClean = 0;
            op.lowTowerStrikeSince = undefined;
            op.lowTowerCleanSince = undefined;
            return '';
        }
        // A single clean read does not clear a strike: the clean state
        // must persist across consecutive sweeps before clearing.
        if (op.lowTowerCleanSince == null) op.lowTowerCleanSince = t;
        op.lowTowerClean = (op.lowTowerClean || 0) + 1;
        if (op.lowTowerClean >= 2) {
            op.lowTowerStrike = 0;
            op.lowTowerClean = 0;
            op.lowTowerStrikeSince = undefined;
            op.lowTowerCleanSince = undefined;
        }
        return '';
    }
    if (!committed) return reason;
    if (towerGrowth) {
        // The first elevated read only arms confirmation. A second read must
        // see the same count; a different count re-arms it.
        if (op.lowTowerTowerSeen !== towers || op.lowTowerTowerSince == null) {
            op.lowTowerTowerSeen = towers;
            op.lowTowerTowerSince = t;
            op.lowTowerStrike = 1;
            op.lowTowerStrikeSince = t;
            op.lowTowerClean = 0;
            op.lowTowerCleanSince = undefined;
            return '';
        }
        op.lowTowerStrike = (op.lowTowerStrike || 0) + 1;
        op.lowTowerClean = 0;
        op.lowTowerCleanSince = undefined;
        return op.lowTowerStrike >= 2 ? reason : '';
    }
    if (op.lowTowerStrikeSince == null) op.lowTowerStrikeSince = t;
    op.lowTowerClean = 0;
    op.lowTowerCleanSince = undefined;
    op.lowTowerStrike = (op.lowTowerStrike || 0) + 1;
    return op.lowTowerStrike >= 2 ? reason : '';
}

// Escalation point. Returns the next tier for a stamped op whose abort
// reason is set; stage 3 plugs in here before falling back to abort.
// Stages 3 and 4 are not built, so this currently always falls back to abort.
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
            const why = abortReason(op, intel, t);
            if (why) out.push({key: key, why: why});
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
    latchedCover: latchedCover,
    handoff: handoff,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
};
