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

// Cover snapshot recorded on the op at commit time. Policy (explicit):
// movement/retreat decisions for a committed wave use this snapshot, not
// a live re-read. A covered snapshot (1) is frozen for those decisions:
// a transient live spike must not flip the squad mid-transit or in dest.
// An uncovered snapshot (0) is NOT frozen against recovery: a live
// covered re-read re-latches it to 1, so a transient spike at commit
// cannot condemn the wave. The op-level sweep is the sole live re-read
// for committed ops: abortReason() confirms a sustained failure across
// two consecutive fresh sweeps and escalates through handoff() (abort
// until stages 3-4 exist). With no intel, fall back to the snapshot.
function latchCover(op, intel, dest) {
    if (!op || !intel || op.lowTowerLatched !== undefined) return;
    if (!isCommitted(op)) return;
    op.lowTowerLatched = unboostedCovers(intel, dest) ? 1 : 0;
}

// Stable cover verdict for movement/retreat decisions. Committed and
// covered at commit: return the frozen snapshot without re-reading live
// intel, so a transient spike cannot reverse a crossing or oscillate
// engage/pullback in dest. Committed and uncovered at commit: re-read
// live and re-latch on recovery (see latchCover). Uncommitted: live
// verdict (pre-commit decisions such as the form-up dump hold must see
// current intel). Sustained live failure is confirmed only by
// abortReason()'s two-strike sweep, never by this function alone.
function latchedCover(op, dest) {
    const intel = intelFor(dest);
    if (intel) {
        if (op && op.lowTowerLatched === 1 && isCommitted(op)) return true;
        if (op) latchCover(op, intel, dest);
        const live = unboostedCovers(intel, dest);
        if (op && live && op.lowTowerLatched === 0 && isCommitted(op)) op.lowTowerLatched = 1;
        return live;
    }
    if (op && op.lowTowerLatched !== undefined) return op.lowTowerLatched === 1;
    return false;
}

// '' while the op may continue. Uncommitted: tower growth or cover fail
// aborts immediately. Committed (wave out): the condition must hold across
// two consecutive sweeps (lowTowerStrike), and a clean read must persist
// across two sweeps before the strike clears. This sweep is the sole live
// re-read for committed ops (movement decisions use the frozen covered
// snapshot in latchedCover), and its cover reads are fresh (see below),
// so two strikes are two independent reads, not one cached spike counted
// twice. A confirmed failure reaches handoff(), which aborts until
// stages 3-4 exist. 'waves' = wave limit spent.
function abortReason(op, intel, now) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    if ((op.waves || 0) >= LOWTOWER_WAVE_LIMIT) return 'waves';
    // A squad with a wave out is committed, whatever flag the dojo set late.
    // A wave in transit (launchTick set by the role) is committed too.
    const committed = isCommitted(op);
    const name = op.name || (intel && intel.name);
    if (committed) latchCover(op, intel, name);
    let reason = '';
    if (intel && (intel.towers || 0) > MAX_TOWERS) reason = 'towers';
    // Fresh live cover for committed ops too: the commit snapshot must not
    // hide a sustained failure, nor condemn a wave for a transient spike.
    // Bypass the per-room cover cache here: a cached verdict would count
    // one spike as two consecutive strikes (and hide a sustained failure
    // behind a cached covered verdict for the rest of the TTL). The
    // two-strike confirmation below is what separates transient from
    // sustained, and it only works on independent reads.
    else if (intel && !coverVerdict(intel, name)) reason = 'cover';
    if (!reason) {
        if (!committed || !(op.lowTowerStrike > 0)) {
            op.lowTowerStrike = 0;
            op.lowTowerClean = 0;
            return '';
        }
        op.lowTowerClean = (op.lowTowerClean || 0) + 1;
        if (op.lowTowerClean >= 2) {
            op.lowTowerStrike = 0;
            op.lowTowerClean = 0;
        }
        return '';
    }
    if (!committed) return reason;
    op.lowTowerClean = 0;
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
            if (why) {
                const verdict = handoff(op, intel, why);
                if (verdict === 'abort:' + why) out.push({key: key, why: why, verdict: verdict});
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
    latchCover: latchCover,
    latchedCover: latchedCover,
    handoff: handoff,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
};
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

// Cover snapshot recorded on the op at commit time. Policy (explicit):
// movement/retreat decisions for a committed wave use this snapshot, not
// a live re-read. A covered snapshot (1) is frozen for those decisions:
// a transient live spike must not flip the squad mid-transit or in dest.
// An uncovered snapshot (0) is NOT frozen against recovery: a live
// covered re-read re-latches it to 1, so a transient spike at commit
// cannot condemn the wave. The op-level sweep is the sole live re-read
// for committed ops: abortReason() confirms a sustained failure across
// two consecutive fresh sweeps and escalates through handoff() (abort
// until stages 3-4 exist). With no intel, fall back to the snapshot.
function latchCover(op, intel, dest) {
    if (!op || !intel || op.lowTowerLatched !== undefined) return;
    if (!isCommitted(op)) return;
    op.lowTowerLatched = unboostedCovers(intel, dest) ? 1 : 0;
}

// Stable cover verdict for movement/retreat decisions. Committed and
// covered at commit: return the frozen snapshot without re-reading live
// intel, so a transient spike cannot reverse a crossing or oscillate
// engage/pullback in dest. Committed and uncovered at commit: re-read
// live and re-latch on recovery (see latchCover). Uncommitted: live
// verdict (pre-commit decisions such as the form-up dump hold must see
// current intel). Sustained live failure is confirmed only by
// abortReason()'s two-strike sweep, never by this function alone.
function latchedCover(op, dest) {
    const intel = intelFor(dest);
    if (intel) {
        if (op && op.lowTowerLatched === 1 && isCommitted(op)) return true;
        if (op) latchCover(op, intel, dest);
        const live = unboostedCovers(intel, dest);
        if (op && live && op.lowTowerLatched === 0 && isCommitted(op)) op.lowTowerLatched = 1;
        return live;
    }
    if (op && op.lowTowerLatched !== undefined) return op.lowTowerLatched === 1;
    return false;
}

// '' while the op may continue. Uncommitted: tower growth or cover fail
// aborts immediately. Committed (wave out): the condition must hold across
// two consecutive sweeps (lowTowerStrike), and a clean read must persist
// across two sweeps before the strike clears. This sweep is the sole live
// re-read for committed ops (movement decisions use the frozen covered
// snapshot in latchedCover), and its cover reads are fresh (see below),
// so two strikes are two independent reads, not one cached spike counted
// twice. A confirmed failure reaches handoff(), which aborts until
// stages 3-4 exist. 'waves' = wave limit spent.
function abortReason(op, intel, now) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    if ((op.waves || 0) >= LOWTOWER_WAVE_LIMIT) return 'waves';
    // A squad with a wave out is committed, whatever flag the dojo set late.
    // A wave in transit (launchTick set by the role) is committed too.
    const committed = isCommitted(op);
    const name = op.name || (intel && intel.name);
    if (committed) latchCover(op, intel, name);
    let reason = '';
    if (intel && (intel.towers || 0) > MAX_TOWERS) reason = 'towers';
    // Fresh live cover for committed ops too: the commit snapshot must not
    // hide a sustained failure, nor condemn a wave for a transient spike.
    // Bypass the per-room cover cache here: a cached verdict would count
    // one spike as two consecutive strikes (and hide a sustained failure
    // behind a cached covered verdict for the rest of the TTL). The
    // two-strike confirmation below is what separates transient from
    // sustained, and it only works on independent reads.
    else if (intel && !coverVerdict(intel, name)) reason = 'cover';
    if (!reason) {
        if (!committed || !(op.lowTowerStrike > 0)) {
            op.lowTowerStrike = 0;
            op.lowTowerClean = 0;
            return '';
        }
        op.lowTowerClean = (op.lowTowerClean || 0) + 1;
        if (op.lowTowerClean >= 2) {
            op.lowTowerStrike = 0;
            op.lowTowerClean = 0;
        }
        return '';
    }
    if (!committed) return reason;
    op.lowTowerClean = 0;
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
            if (why) {
                const verdict = handoff(op, intel, why);
                if (verdict === 'abort:' + why) out.push({key: key, why: why, verdict: verdict});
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
    latchCover: latchCover,
    latchedCover: latchedCover,
    handoff: handoff,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
};
