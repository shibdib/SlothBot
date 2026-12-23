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
    if (op.lowTower) {
        if (applies(op, intel, dest)) {
            // Legacy stamped ops (persisted Memory) may lack the stamp-time
            // fields. Backfill them from the current verdict.
            if (op.lowTowerCover === undefined) op.lowTowerCover = true;
            if (op.lowTowerTowers === undefined) op.lowTowerTowers = (intel && intel.towers) || 0;
            return true;
        }
        // No longer applies. A squad that is committed or already in the room
        // keeps the stamp so the op cannot flip phase under it; the sweep
        // reports the abort and the caller defers it until the squad is gone.
        if (squadOut(dest)) return true;
        op.lowTower = undefined;
        op.lowTowerCover = undefined;
        op.lowTowerTowers = undefined;
        return false;
    }
    if (applies(op, intel, dest)) {
        // Freeze the verdict before publishing the stamp. Once lowTower is
        // set, later intel reads must never replace these values.
        const cover = unboostedCovers(intel, dest || (intel && intel.name));
        const towers = (intel && intel.towers) || 0;
        op.lowTowerCover = cover;
        op.lowTowerTowers = towers;
        op.lowTower = 1;
        op.boostTier = 'none';
        op.boosts = undefined;
        op.optionalBoosts = undefined;
        if (!op.manual) op.waveLimit = LOWTOWER_WAVE_LIMIT;
        return true;
    }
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

// '' while the op may continue. Sticky once stamped: cover and tower count
// were decided at stamp time (see stamp()), so a later intel re-read cannot
// drop a wave that is already forming or out. Only the wave limit ends a
// stamped op; intel and now are accepted for callers but never re-evaluated.
// 'waves' = wave limit spent.
function abortReason(op, intel, now) {
    if (!enabled() || !op || op.type !== 'roomDenial') return '';
    if (!op.lowTower) return '';
    // The verdict is re-read from intel so the abort is reported. The caller
    // (hcManageMilitary.sweepLowTower) defers acting on it while a squad is
    // committed or in the room, so a re-read never drops a live wave.
    if (intel) {
        if ((intel.towers || 0) > MAX_TOWERS) return 'towers';
        if (!unboostedCovers(intel, intel.name)) return 'cover';
    }
    const waves = op.waves || 0;
    if (waves >= LOWTOWER_WAVE_LIMIT) return 'waves';
    return '';
}

// A towerless room stays a roomDenial while it still has spawns or armed
// defenders. Otherwise it is a plain guard job.
function holdsAsDenial(op, room) {
    if (!op || !room) return false;
    // Stamped ops keep their stamp-time cover/tower verdict (see stamp()):
    // re-reading intel here flipped towerless ops between roomDenial and
    // guard mid-wave (phase-flip/oscillate). Unstamped ops are evaluated
    // fresh, as before.
    if (!op.lowTower && !applies(op, intelFor(room.name), room.name)) return false;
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

// True when any committed squad creep for dest has reached the target room.
// A squad still in transit has never reached it, so a re-read must not drop
// the op out from under it.
function squadReached(dest) {
    if (!dest || typeof Game === 'undefined' || !Game.creeps) return false;
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    const check = (c) => {
        if (!c || !c.my || !c.memory || c.memory.destination !== dest) return false;
        const op = c.memory.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return false;
        if (c.room && c.room.name === dest) return true;
        if (c.memory.reachedRoom || c.memory.arrived) return true;
        if (c.memory.misc && c.memory.misc.reached) return true;
        return false;
    };
    if (list) {
        for (let i = 0; i < list.length; i++) if (check(list[i])) return true;
        return false;
    }
    for (const name in Game.creeps) if (check(Game.creeps[name])) return true;
    return false;
}

// True when a squad for dest is committed (sealed or in its initial form-up)
// or has already reached the target room.
function squadOut(dest) {
    if (!dest || typeof Game === 'undefined' || !Game.creeps) return false;
    if (squadReached(dest)) return true;
    const list = typeof global !== 'undefined' && global.world && global.world.allCreeps;
    const check = (c) => {
        if (!c || !c.my || !c.memory || c.memory.destination !== dest) return false;
        const op = c.memory.operation;
        if (op !== 'roomDenial' && op !== 'stronghold') return false;
        return !!(c.memory.initialFormUp || (c.memory.misc && c.memory.misc.sealed));
    };
    if (list) {
        for (let i = 0; i < list.length; i++) if (check(list[i])) return true;
        return false;
    }
    for (const name in Game.creeps) if (check(Game.creeps[name])) return true;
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
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
    squadReached: squadReached,
    squadOut: squadOut,
};
