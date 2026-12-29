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
// Safely inland for transit release: every body at least this many tiles
// off every exit. Depth 2 is still the reform window on the door band.
const TRANSIT_INLAND_DEPTH = 3;
// Bounded transit recovery (mirrors siegeSquad, which is authoritative
// when it loads): a committed quad that makes no progress, stays split
// across rooms, or transits past the max bound is released into normal
// engage/breach handling instead of holding forever.
const TRANSIT_STILL_BOUND = 25;
const TRANSIT_SPLIT_BOUND = 60;
const TRANSIT_MAX_BOUND = 300;
// A blocked step that is not being chipped recovers sooner than a still quad.
const TRANSIT_BLOCKED_BOUND = 15;
// Work (a blocker chipped) this recently counts as progress, not a stall.
const TRANSIT_WORK_WINDOW = 5;
// Cover verdicts are cached per room (CPU): the planner and spawn loop ask
// for the same room many times a tick. A tower-count change invalidates it.
const COVER_TTL = 100;
const COVER_CACHE = Object.create(null);

function flagOn(value) {
    return value === true || value === 1 || value === 'true';
}

function enabled() {
    if (typeof global !== 'undefined' && flagOn(global.SIEGE_LOWTOWER_ENABLED)) return true;
    if (typeof Memory !== 'undefined' && Memory && flagOn(Memory.SIEGE_LOWTOWER_ENABLED)) return true;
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
    // Callers that omit the count (the fresh abort read) still get the
    // towerless verdict from intel instead of failing closed on undefined.
    let towerCount = towers != null ? towers : ((intel && intel.towers) || 0);
    let damage = null;
    try {
        damage = require('bodySiegeBoosts').getSiegeTowerDamage(intel, name);
    } catch (e) {
        damage = null;
    }
    // Live room wins over stale intel: a tower destroyed under the squad
    // still reads intel.towers=1 for a few ticks, and the modeled dump
    // for that dead tower must not strike a healthy quad as 'cover'.
    // Scale the modeled dump down when live towers are fewer than intel.
    let liveTowers = null;
    try {
        const room = (typeof Game !== 'undefined' && Game && Game.rooms && name) ? Game.rooms[name] : null;
        if (room && Array.isArray(room.towers)) {
            liveTowers = 0;
            for (let i = 0; i < room.towers.length; i++) {
                const t = room.towers[i];
                if (!t) continue;
                let owner = null;
                try { owner = t.safeOwnerName ? t.safeOwnerName() : (t.owner && t.owner.username); } catch (e2) { owner = null; }
                if (owner && typeof MY_USERNAME !== 'undefined' && owner === MY_USERNAME) continue;
                if (owner && typeof FRIENDLIES !== 'undefined' && listHas(FRIENDLIES, owner)) continue;
                liveTowers++;
            }
        }
    } catch (e) {
        liveTowers = null;
    }
    if (liveTowers !== null) {
        if (liveTowers === 0) return true;
        if (typeof damage === 'number' && isFinite(damage) && damage > 0
            && towerCount > liveTowers && towerCount > 0) {
            damage = damage * liveTowers / towerCount;
        }
        towerCount = liveTowers;
    }
    // No towers, no dump: covered regardless of a stale modeled damage
    // number left over from before the tower was destroyed. Without this
    // a just-killed tower aborts the committed wave as 'cover' on stale
    // intel while the squad is already advancing on the next structure.
    if (towerCount === 0) return true;
    const known = typeof damage === 'number' && isFinite(damage) && damage > 0;
    // No modeled damage: a towerless room is covered, a towered one fails closed.
    if (!known) return towerCount === 0;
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

// Does this existing roomDenial belong to stage 2? Stamp is sticky while
// the flag is on (sweep abortReason is the drop path). Unstamped seeded
// ops (dojo / HUD) still apply for 0–1 tower rooms even when intel.owner
// or the cover model is briefly missing — otherwise the siege-pause loop
// deletes them (op-vanished) the first military tick. Auto-pick still
// uses eligible().
function applies(op, intel, dest) {
    if (!enabled()) return false;
    if (!op || op.type !== 'roomDenial') return false;
    if (op.lowTower) return true;
    if (eligible(intel, dest)) return true;
    if (typeof MAX_LEVEL !== 'undefined' && !(MAX_LEVEL >= 6)) return false;
    const towers = intel && intel.towers;
    if (towers != null && towers > MAX_TOWERS) return false;
    if (intel && intel.owner) {
        if (typeof MY_USERNAME !== 'undefined' && intel.owner === MY_USERNAME) return false;
        if (typeof FRIENDLIES !== 'undefined' && listHas(FRIENDLIES, intel.owner)) return false;
        if (typeof NO_DIRECT_ATTACKS !== 'undefined' && listHas(NO_DIRECT_ATTACKS, intel.owner)) return false;
    }
    return true;
}

function stamp(op, intel, dest) {
    if (!op) return false;
    if (op.lowTower) return true;
    if (applies(op, intel, dest)) {
        op.lowTower = 1;
        clearTransitReleased(op);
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

function transitMemberPos(m) {
    if (!m) return null;
    if (m.pos && m.pos.roomName) return {room: m.pos.roomName, x: m.pos.x, y: m.pos.y};
    if (m.room != null || m.x != null) return {room: m.room, x: m.x, y: m.y};
    return null;
}

// The one release definition for committed low-tower transit, shared by
// squadEngine and role.longbowSquad: the full quad is in dest, every body
// is safely inland (depth>=TRANSIT_INLAND_DEPTH), and the four tiles form
// a 2x2. A split at the exit, a square on the arrival ring, and an inland
// line are all still transit. Pure over plain {room,x,y} or creep shapes.
function transitReleaseReady(members, dest) {
    if (!dest || !members || members.length !== QUAD) return false;
    let minX = 99;
    let minY = 99;
    let maxX = -1;
    let maxY = -1;
    const seen = Object.create(null);
    for (let i = 0; i < members.length; i++) {
        const p = transitMemberPos(members[i]);
        if (!p || p.room !== dest) return false;
        if (p.x == null || p.y == null) return false;
        if (p.x < TRANSIT_INLAND_DEPTH || p.y < TRANSIT_INLAND_DEPTH
            || p.x > 49 - TRANSIT_INLAND_DEPTH || p.y > 49 - TRANSIT_INLAND_DEPTH) return false;
        const key = p.x + ',' + p.y;
        if (seen[key]) return false;
        seen[key] = 1;
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x > maxX) maxX = p.x;
        if (p.y > maxY) maxY = p.y;
    }
    return (maxX - minX) === 1 && (maxY - minY) === 1;
}

function transitWaveKey(op) {
    if (!op) return '';
    return String(op.waves || 0) + '|' + String(op.launchTick || 0) + '|' + String(op.waveTick || op.committedTick || '');
}

function clearTransitReleased(op) {
    if (!op) return false;
    op.transitReleased = undefined;
    op.transitReleasedWave = undefined;
    op.transitRecovered = undefined;
    op.transitSince = undefined;
    op.transitKey = undefined;
    op.transitStillSince = undefined;
    op.transitSplitSince = undefined;
    op.transitWorkTick = undefined;
    op.transitBlockedSince = undefined;
    op.transitBlockedTick = undefined;
    return true;
}

// A new wave launch owns its own release state. Clearing here (and
// keying the stamp by wave in transitState) stops a prior wave's
// transitReleased from releasing a later wave at the border.
function noteWaveLaunched(op, now) {
    if (!op) return false;
    clearTransitReleased(op);
    op.lowTowerStrike = 0;
    op.lowTowerClean = 0;
    if (now != null && op.launchTick == null) op.launchTick = now;
    op.transitWave = transitWaveKey(op);
    return true;
}

// The single authoritative transit decision for a committed low-tower
// quad, consumed by both role.longbowSquad and squadEngine. Held from
// commit until transitReleaseReady (full quad in dest, safely inland
// depth>=TRANSIT_INLAND_DEPTH, formed square), then released
// monotonically via op.transitReleased for that wave only: once
// released, a later split or ring read never re-holds that wave, so
// role and engine cannot alternate. A new wave (waves/launchTick
// changed) ignores the prior stamp and is held again.
// With members, a remnant (<4 live) is not held: it falls back to normal
// retreat/remnant handling. Without members, the stamp decides.
// Sustained tower/cover failure is confirmed only by abortReason()'s
// two-strike sweep, which stamps release on a confirmed abort.
function transitClock(now) {
    if (typeof now === 'number') return now;
    try {
        if (typeof Game !== 'undefined' && Game && typeof Game.time === 'number') return Game.time;
    } catch (e) { /* no clock */ }
    return null;
}

function transitMemberKeyFallback(members) {
    const parts = [];
    const list = members || [];
    for (let i = 0; i < list.length; i++) {
        const p = transitMemberPos(list[i]);
        if (p) parts.push(p.room + ':' + p.x + ',' + p.y);
    }
    parts.sort();
    return parts.join('|');
}

// The one authoritative movement decision for a committed low-tower quad,
// shared by squadEngine and role.longbowSquad (both via transitState /
// lowTowerMovement). Held transit suppresses transient tower/cover
// rereads. The hold is bounded: no progress while unfatigued, a split
// across rooms, or an over-long transit releases the wave into recovery
// (normal engage/breach/catch-up) instead of issuing holds forever.
// Genuine sustained tower-growth/cover failure still escalates/aborts
// through abortReason()'s two-strike sweep, not through this release.
function movementDecision(op, dest, members, now) {
    if (!op || op.type !== 'roomDenial' || !op.lowTower) {
        return {held: false, released: false, mode: 'normal', reason: 'not-lowtower'};
    }
    if (!isCommitted(op)) return {held: false, released: false, mode: 'normal', reason: 'not-committed'};
    if (op.transitReleased) {
        if (op.transitReleasedWave != null && op.transitReleasedWave !== transitWaveKey(op)) {
            clearTransitReleased(op);
        } else {
            const recovered = op.transitRecovered != null;
            return {
                held: false, released: true,
                mode: recovered ? 'recover' : 'released',
                reason: recovered ? 'still-recovery' : 'released',
            };
        }
    }
    if (!members) return {held: true, released: false, mode: 'transit', reason: 'no-members'};
    if (members.length !== QUAD) return {held: false, released: false, mode: 'normal', reason: 'remnant'};
    if (transitReleaseReady(members, dest)) {
        noteTransitReleased(op);
        return {held: false, released: true, mode: 'released', reason: 'inland-square'};
    }
    const t = transitClock(now);
    if (t == null) return {held: true, released: false, mode: 'transit', reason: 'held'};
    let helpers = null;
    try { helpers = require('siegeSquad'); } catch (e) { helpers = null; }
    const key = helpers && typeof helpers.transitProgressKey === 'function'
        ? helpers.transitProgressKey(members) : transitMemberKeyFallback(members);
    const split = helpers && typeof helpers.transitSplit === 'function'
        ? helpers.transitSplit(members) : false;
    const tired = helpers && typeof helpers.transitAllFatigued === 'function'
        ? helpers.transitAllFatigued(members) : false;
    if (op.transitSince == null) op.transitSince = t;
    // Chipping a blocker is progress: it resets both the still and the
    // blocked clocks so a long rampart breach is never "recovered" away.
    const working = op.transitWorkTick != null && t - op.transitWorkTick <= TRANSIT_WORK_WINDOW;
    if (op.transitKey !== key || tired || working) {
        op.transitKey = key;
        op.transitStillSince = t;
    }
    let blockedTicks = 0;
    if (working) {
        op.transitBlockedSince = undefined;
    } else if (op.transitBlockedTick != null && t - op.transitBlockedTick <= 2
        && op.transitBlockedSince != null) {
        blockedTicks = t - op.transitBlockedSince;
    }
    if (split) {
        if (op.transitSplitSince == null) op.transitSplitSince = t;
    } else {
        op.transitSplitSince = undefined;
    }
    const stillTicks = op.transitStillSince != null ? t - op.transitStillSince : 0;
    const splitTicks = op.transitSplitSince != null ? t - op.transitSplitSince : 0;
    const transitTicks = t - op.transitSince;
    let verdict = null;
    if (helpers && typeof helpers.movementRecovery === 'function') {
        verdict = helpers.movementRecovery({
            held: true, stillTicks: stillTicks, splitTicks: splitTicks,
            transitTicks: transitTicks, allFatigued: tired,
            working: working, blockedTicks: blockedTicks,
        });
    } else if (!tired && (blockedTicks >= TRANSIT_BLOCKED_BOUND || stillTicks >= TRANSIT_STILL_BOUND
        || splitTicks >= TRANSIT_SPLIT_BOUND || transitTicks >= TRANSIT_MAX_BOUND)) {
        verdict = {
            mode: 'recover',
            reason: blockedTicks >= TRANSIT_BLOCKED_BOUND ? 'blocked'
                : stillTicks >= TRANSIT_STILL_BOUND ? 'still'
                    : (splitTicks >= TRANSIT_SPLIT_BOUND ? 'split' : 'max-transit'),
        };
    }
    if (verdict && verdict.mode === 'recover') {
        op.transitRecovered = t;
        noteTransitReleased(op);
        return {
            held: false, released: true, mode: 'recover', reason: verdict.reason,
            stillTicks: stillTicks, splitTicks: splitTicks, transitTicks: transitTicks,
        };
    }
    return {
        held: true, released: false, mode: 'transit', reason: 'held',
        stillTicks: stillTicks, splitTicks: splitTicks, transitTicks: transitTicks,
    };
}

// A body chipped the structure blocking the quad's next step. Progress.
function noteWork(op, now) {
    if (!op || now == null) return false;
    op.transitWorkTick = now;
    return true;
}

// A body's next step is blocked and it cannot chip the blocker. Callers note
// this every tick it holds; a gap over two ticks restarts the clock.
function noteBlocked(op, now) {
    if (!op || now == null) return false;
    if (op.transitBlockedSince == null || op.transitBlockedTick == null
        || now - op.transitBlockedTick > 2) {
        op.transitBlockedSince = now;
    }
    op.transitBlockedTick = now;
    return true;
}

function transitState(op, dest, members, now) {
    const d = movementDecision(op, dest, members, now);
    return {held: !!d.held, released: !!d.released};
}

// Single entry point for role.longbowSquad and squadEngine when looking up
// the op by destination room. Missing/aborted ops return {held: false,
// released: false} so neither caller can keep holding after op removal.
function transitDecision(dest, members) {
    if (!dest || typeof Memory === 'undefined' || !Memory || !Memory.targetRooms) {
        return {held: false, released: false};
    }
    return transitState(Memory.targetRooms[dest], dest, members);
}

function transitHeld(op, dest, members) {
    return transitState(op, dest, members).held;
}

function noteTransitReleased(op) {
    if (!op) return false;
    op.transitReleased = 1;
    op.transitReleasedWave = transitWaveKey(op);
    return true;
}

// Cover snapshot recorded on the op at commit time. Policy (explicit):
// movement/retreat decisions for a committed wave use this snapshot, not
// a live re-read. Both verdicts are frozen for those decisions: a
// transient live spike or recovery must not flip the squad between
// engage and pullback mid-transit or in dest. Recovery from an
// uncovered snapshot is handled by the op-level sweep clearing its
// strikes on clean reads, not by flipping the movement verdict. The
// sweep is the sole live re-read for committed ops: abortReason()
// confirms a sustained failure across two consecutive fresh sweeps and
// escalates through handoff() (abort until stages 3-4 exist). With no
// intel, fall back to the snapshot. The snapshot is taken with a fresh
// verdict, never the cached planner verdict, so a stale cached cover
// cannot commit a wave the live room would refuse.
function latchCover(op, intel, dest) {
    if (!op || !intel || op.lowTowerLatched !== undefined) return;
    if (!isCommitted(op)) return;
    op.lowTowerLatched = coverVerdict(intel, dest) ? 1 : 0;
}

// Stable cover verdict for movement/retreat decisions. Committed: return
// the frozen snapshot without re-reading live intel, so a transient spike
// or recovery cannot reverse a crossing or oscillate engage/pullback in
// dest. Uncommitted: live verdict (pre-commit decisions such as the
// form-up dump hold must see current intel). Sustained live failure is
// confirmed only by abortReason()'s two-strike sweep, never by this
// function alone; the sweep clears its own strikes on clean reads.
function latchedCover(op, dest) {
    const intel = intelFor(dest);
    if (intel) {
        if (op && op.lowTowerLatched !== undefined && isCommitted(op)) {
            return op.lowTowerLatched === 1;
        }
        if (op) latchCover(op, intel, dest);
        if (op && op.lowTowerLatched !== undefined && isCommitted(op)) {
            return op.lowTowerLatched === 1;
        }
        return unboostedCovers(intel, dest);
    }
    if (op && op.lowTowerLatched !== undefined) return op.lowTowerLatched === 1;
    // Missing intel is not evidence of cover failure: a stamped op was
    // eligible when intel existed, and the two-strike sweep (which also
    // ignores missing intel) is the sole abort path for a committed wave.
    // Returning false here held waves at the colony / flipped intent on
    // a transient intel gap.
    return true;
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
    // Stale intel is neither a strike nor a clean read for a committed
    // wave: tower/cover verdicts from an old observation must not abort
    // a wave already out. The next fresh sweep strikes or clears.
    if (committed && intel && intel.lastObservation != null && now != null
        && now - intel.lastObservation > 500) {
        return '';
    }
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
    else if (intel && !coverVerdict(intel, name)) {
        // A zero/null modeled dump is a missing model, not a hot room: a
        // tower destroyed under the squad makes the live model read 0
        // while intel.towers is still stale at 1. Do not strike a
        // committed wave on that read (towerless intel is already covered
        // in coverVerdict); a positive dump over the pool still strikes.
        let modeled = null;
        try {
            modeled = require('bodySiegeBoosts').getSiegeTowerDamage(intel, name);
        } catch (e) {
            modeled = null;
        }
        if (typeof modeled === 'number' && modeled > 0) reason = 'cover';
    }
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
            op.lowTowerStrikeObs = undefined;
        }
        return '';
    }
    if (!committed) return reason;
    op.lowTowerClean = 0;
    // One intel observation counted on consecutive sweeps is not a
    // sustained failure: two strikes must be two independent reads.
    // Without this, a single transient cover spike aborted a healthy
    // committed quad a few ticks after entry (abort:cover at t970).
    const obs = intel && intel.lastObservation != null ? intel.lastObservation : null;
    if (obs != null && op.lowTowerStrike > 0 && op.lowTowerStrikeObs === obs) {
        return '';
    }
    op.lowTowerStrikeObs = obs;
    op.lowTowerStrike = (op.lowTowerStrike || 0) + 1;
    // Log every strike: tower count, modeled damage, live quad size and
    // heal separate a real cover failure (quad bled out, abort correct)
    // from a stale-model failure with four healthy bodies (coverVerdict).
    try {
        let modeled = null;
        try { modeled = require('bodySiegeBoosts').getSiegeTowerDamage(intel, name); } catch (e) { modeled = null; }
        let quadSize = 0;
        let quadHeal = 0;
        if (typeof Game !== 'undefined' && Game && Game.creeps) {
            const healPower = typeof HEAL_POWER !== 'undefined' ? HEAL_POWER : 12;
            for (const cn in Game.creeps) {
                const c = Game.creeps[cn];
                if (!c || !c.memory || c.memory.destination !== name) continue;
                if (c.memory.role !== 'longbowSquad' && c.memory.role !== 'longbow') continue;
                quadSize++;
                const body = c.body || [];
                for (let p = 0; p < body.length; p++) {
                    if (body[p] && body[p].type === 'heal' && (body[p].hits == null || body[p].hits > 0)) quadHeal += healPower;
                }
            }
        }
        if (typeof console !== 'undefined' && console && typeof console.log === 'function') {
            console.log('[siegeLowTower] strike ' + op.lowTowerStrike + ' reason=' + reason
                + ' towers=' + ((intel && intel.towers) || 0)
                + ' modeled=' + modeled
                + ' quad=' + quadSize
                + ' heal=' + quadHeal
                + ' room=' + name);
        }
    } catch (e) { /* logging must not change the verdict */ }
    return op.lowTowerStrike >= 2 ? reason : '';
}

// Escalation point. Returns the next tier for a stamped op whose abort
// reason is set; stage 3 plugs in here before falling back to abort.
// A tier is available when a registered handler claims the op. Stages 3
// and 4 are not built, so with no handler this falls back to abort.
function nextTier(op, intel, reason) {
    if (typeof global !== 'undefined' && typeof global.SIEGE_ESCALATE === 'function') {
        try {
            const tier = global.SIEGE_ESCALATE(op, intel, reason);
            if (tier) return String(tier);
        } catch (e) { /* fall through to abort */ }
    }
    return '';
}

function handoff(op, intel, reason) {
    if (!op || !reason) return '';
    // Only a sustained (committed) tower-growth or cover failure escalates.
    // An uncommitted op aborts immediately; the wave limit always aborts.
    if (isCommitted(op) && (reason === 'towers' || reason === 'cover')) {
        const tier = nextTier(op, intel, reason);
        if (tier) return 'escalate:' + tier;
    }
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
                if (verdict === 'abort:' + why || verdict.indexOf('escalate:') === 0) {
                    const held = transitHeld(op, key, null);
                    out.push({key: key, why: why, verdict: verdict, held: held});
                    // Confirmed sustained failure ends transit protection;
                    // a transient read never reaches here (two-strike sweep).
                    noteTransitReleased(op);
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
    latchCover: latchCover,
    latchedCover: latchedCover,
    handoff: handoff,
    nextTier: nextTier,
    holdsAsDenial: holdsAsDenial,
    sweep: sweep,
    isLowTowerWave: isLowTowerWave,
    isLowTowerDest: isLowTowerDest,
    isLowTowerCreep: isLowTowerCreep,
    TRANSIT_INLAND_DEPTH: TRANSIT_INLAND_DEPTH,
    transitReleaseReady: transitReleaseReady,
    transitState: transitState,
    movementDecision: movementDecision,
    noteWork: noteWork,
    noteBlocked: noteBlocked,
    TRANSIT_BLOCKED_BOUND: TRANSIT_BLOCKED_BOUND,
    TRANSIT_STILL_BOUND: TRANSIT_STILL_BOUND,
    TRANSIT_SPLIT_BOUND: TRANSIT_SPLIT_BOUND,
    TRANSIT_MAX_BOUND: TRANSIT_MAX_BOUND,
    transitDecision: transitDecision,
    transitHeld: transitHeld,
    noteTransitReleased: noteTransitReleased,
    transitWaveKey: transitWaveKey,
    clearTransitReleased: clearTransitReleased,
    noteWaveLaunched: noteWaveLaunched,
};
