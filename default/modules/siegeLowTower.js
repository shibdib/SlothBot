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
// Sustained-failure threshold for a committed wave: at least this many
// consecutive bad sweeps, spanning at least this many ticks.
// A wave with live evidence of crossing (launchTick set, a creep still
// outside dest) is held to the strict window below. Any other committed
// op confirms after LOWTOWER_CONFIRM_SWEEPS consecutive bad sweeps.
const LOWTOWER_STRIKE_SWEEPS = 5;
const LOWTOWER_STRIKE_TICKS = 20;
const LOWTOWER_CONFIRM_SWEEPS = 2;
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

// Cover verdict recorded on the op at commit time, for diagnostics only.
// Abort decisions use the live verdict with the sustained two-sweep
// strike in abortReason: a stale/transient read at commit must not
// permanently doom (or permanently shield) a committed wave in transit.
function latchCover(op, intel, dest) {
    if (!op || !intel || op.lowTowerLatched !== undefined) return;
    if (!isCommitted(op)) return;
    op.lowTowerLatched = unboostedCovers(intel, dest) ? 1 : 0;
}

// Live verdict when intel is present (recording the commit-time latch
// on first committed read); the latched value only when intel is
// missing, so a missing read neither flips nor aborts the wave.
function latchedCover(op, dest) {
    const intel = intelFor(dest);
    if (intel) {
        if (op) latchCover(op, intel, dest);
        return unboostedCovers(intel, dest);
    }
    if (op && op.lowTowerLatched !== undefined) return op.lowTowerLatched === 1;
    return unboostedCovers(intel, dest);
}

function opDest(op, intel) {
    if (!op) return (intel && intel.name) || '';
    return op.name || op.dest || op.targetRoom || (intel && intel.name) || '';
}

// Positive-evidence transit: a wave was launched (launchTick set by the
// role) and a live creep bound for dest is still outside dest. Memory
// alone has no position, so this reads Game.creeps by name only (never
// scans it) and falls back to false without live evidence, preserving
// the generic committed path in harnesses with no creep stubs.
function isInTransit(op, intel) {
    if (!op || op.launchTick == null) return false;
    const dest = opDest(op, intel);
    if (!dest) return false;
    if (typeof Memory === 'undefined' || !Memory || !Memory.creeps) return false;
    if (typeof Game === 'undefined' || !Game || !Game.creeps) return false;
    for (const name in Memory.creeps) {
        const mem = Memory.creeps[name];
        if (!mem || mem.destination !== dest) continue;
        const creep = Game.creeps[name];
        if (creep && creep.pos && creep.pos.roomName && creep.pos.roomName !== dest) return true;
    }
    return false;
}

function resetLowTowerStrike(op) {
    op.lowTowerStrike = 0;
    op.lowTowerClean = 0;
    op.lowTowerFirst = undefined;
    op.lowTowerStrikeTick = undefined;
}

function sustainedLowTowerFailure(op, reason, t, inTransit) {
    op.lowTowerClean = 0;
    if (inTransit) {
        // A crossing squad: one strike per tick, and the failure must
        // span LOWTOWER_STRIKE_TICKS before it counts.
        if (op.lowTowerStrikeTick !== t) {
            op.lowTowerStrike = (op.lowTowerStrike || 0) + 1;
            op.lowTowerStrikeTick = t;
        }
        if (op.lowTowerFirst == null) op.lowTowerFirst = t;
        const spanned = t - op.lowTowerFirst >= LOWTOWER_STRIKE_TICKS;
        return ((op.lowTowerStrike || 0) >= LOWTOWER_STRIKE_SWEEPS && spanned) ? reason : '';
    }
    // Committed, not crossing: the first bad read waits one sweep, the
    // next consecutive bad read confirms.
    op.lowTowerStrike = (op.lowTowerStrike || 0) + 1;
    op.lowTowerStrikeTick = t;
    if (op.lowTowerFirst == null) op.lowTowerFirst = t;
    return (op.lowTowerStrike >= LOWTOWER_CONFIRM_SWEEPS) ? reason : '';
}

// '' while the op may continue. Uncommitted: tower growth or cover fail
// aborts immediately. Committed: the failure must persist across
// LOWTOWER_CONFIRM_SWEEPS consecutive sweeps. In transit
// (LOWTOWER_STRIKE_SWEEPS sweeps spanning LOWTOWER_STRIKE_TICKS ticks;
// launchTick set, creep not
// yet in dest) a single clean sweep breaks the chain and repeated
// sweeps in one tick count once, so transient/intermittent re-reads
// cannot tear down a crossing; a genuine sustained failure still
// aborts/escalates via sweep()/handoff(). 'waves' = wave limit spent.
function abortReason(op, intel, now) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    if ((op.waves || 0) >= LOWTOWER_WAVE_LIMIT) return 'waves';
    const t = typeof now === 'number' ? now
        : (typeof Game !== 'undefined' && Game && typeof Game.time === 'number' ? Game.time : 0);
    // A squad with a wave out is committed, whatever flag the dojo set late.
    // A wave in transit (launchTick set by the role) is committed too.
    const committed = isCommitted(op);
    const inTransit = committed && isInTransit(op, intel);
    const name = opDest(op, intel);
    if (committed) latchCover(op, intel, name);
    let reason = '';
    if (intel && (intel.towers || 0) > MAX_TOWERS) reason = 'towers';
    // Live verdict for committed and uncommitted alike. The strike
    // counter below is the transient guard; there is no permanent latch.
    else if (intel && !unboostedCovers(intel, name)) reason = 'cover';
    // A crossing gets no teardown from one bad read. Missing intel is not
    // evidence either way; a clean live read breaks the consecutive chain.
    if (committed && inTransit) {
        if (!intel) {
            op.lowTowerClean = 0;
            return '';
        }
        if (!reason) {
            resetLowTowerStrike(op);
            return '';
        }
        return sustainedLowTowerFailure(op, reason, t, true);
    }
    if (!reason) {
        if (!committed) {
            resetLowTowerStrike(op);
            return '';
        }
        // Missing intel neither increments nor clears the strike.
        const liveClean = !!(intel && (intel.towers || 0) <= MAX_TOWERS && unboostedCovers(intel, name));
        if (!liveClean) {
            op.lowTowerClean = 0;
            return '';
        }
        if (!(op.lowTowerStrike > 0)) {
            resetLowTowerStrike(op);
            return '';
        }
        // Non-transit committed strike resets only after two clean
        // re-reads; the sustained strike remains the only teardown.
        op.lowTowerClean = (op.lowTowerClean || 0) + 1;
        if (op.lowTowerClean >= 2) {
            resetLowTowerStrike(op);
        }
        return '';
    }
    if (!committed) return reason;
    // Committed, not crossing: two consecutive bad sweeps confirm. A
    // single transient read waits one sweep and never tears the op down.
    return sustainedLowTowerFailure(op, reason, t, false);
}

// Escalation point. Returns the next tier for a stamped op whose abort
// reason is set; stage 3 plugs in here before falling back to abort.
// handoff is only called with a sustained reason: abortReason's
// two-sweep strike has already filtered transient/stale re-reads, so a
// committed squad in transit is protected from a single bad read but
// not from a sustained tower/cover failure. When a higher-tier
// (boosted) operation already exists for this dest
// (op.higherTier / op.escalateTo), hand off to it instead of aborting
// the low-tower op; sweep() clears the unboosted stamp so no further
// unboosted waves launch. With no higher tier, fall through to abort.
// Callers must only abort when this returns 'abort:<reason>'.
function handoff(op, intel, reason) {
    if (!op || !reason) return '';
    const higher = op.higherTier || op.escalateTo || '';
    if (higher) return 'escalate:' + higher;
    return 'abort:' + reason;
}

function clearLowTowerStamp(op) {
    if (!op) return;
    op.lowTower = undefined;
    op.boostTier = undefined;
    op.lowTowerLatched = undefined;
    op.lowTowerStrike = 0;
    op.lowTowerClean = 0;
    op.lowTowerFirst = undefined;
    op.lowTowerStrikeTick = undefined;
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
                if (verdict === 'abort:' + why) {
                    out.push({key: key, why: why, verdict: verdict});
                } else if (verdict.indexOf('escalate:') === 0) {
                    // Sustained failure (abortReason's two-sweep strike
                    // already filtered transient re-reads): stop further
                    // unboosted attacks by clearing the stamp, and hand
                    // the dest to the higher tier instead of aborting.
                    // applies() stays false while towers/cover fail, so
                    // the stamp is not re-applied on the next sweep.
                    clearLowTowerStamp(op);
                    out.push({key: key, why: why, verdict: verdict});
                }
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
    isInTransit: isInTransit,
    latchCover: latchCover,
    latchedCover: latchedCover,
    handoff: handoff,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
};
