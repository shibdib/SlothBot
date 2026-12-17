/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Overmind keeps a colony's DEFCON for defconDecayTime (200 ticks) and then
 * drops it in one step. The step is the flap: defenders, safe mode, towers,
 * and wallers all change their mind on the same tick. This walks that same
 * 200 ticks as a straight line from the last confirmed level down to 0.
 *
 * A live sighting replaces the value on that tick. Nothing decays while
 * hostiles are still in the room. The helpers do not touch Game.
 */

'use strict';

const THREAT_DECAY_TICKS = 200;
// Shorter decay tail for an assist whose destination we cannot see. A stale
// sighting should not hold a defender in the field for the full window.
const ASSIST_UNSEEN_TICKS = 50;

function observeThreat(state, live, now, span) {
    const ticks = span || THREAT_DECAY_TICKS;
    const peak = state && state.peak ? state.peak : 0;
    const since = state && state.since != null ? state.since : now;
    const seen = live > 0 ? live : 0;
    if (seen > 0) return {level: seen, peak: seen, since: now};
    if (peak <= 0) return {level: 0, peak: 0, since: now};
    const elapsed = now - since;
    if (elapsed <= 0) return {level: peak, peak: peak, since: since};
    if (elapsed >= ticks) return {level: 0, peak: 0, since: since};
    return {level: peak * (1 - elapsed / ticks), peak: peak, since: since};
}

/**
 * Live threatLevel wins, so a hostile in the room is the old integer.
 * Once that field is cleared, the level falls from the stored peak.
 */
function readThreat(intel, now, span) {
    if (!intel) return 0;
    const live = intel.threatLevel || 0;
    if (live > 0) return live;
    return observeThreat({peak: intel._tp || 0, since: intel._tt}, 0, now, span).level;
}

/**
 * True while the shown level is still at `floor`, or a higher peak is still
 * on the way down. The tail is what keeps a level-2 contact from falling
 * through `>= 2` on the first tick of the line.
 */
function threatHolds(intel, now, floor, span) {
    if (!intel || !(floor > 0)) return false;
    const shown = readThreat(intel, now, span);
    if (shown >= floor) return true;
    const peak = intel.threatLevel || intel._tp || 0;
    return shown > 0 && peak >= floor;
}

/**
 * Inverse of threatHolds: true once nothing live is left and the decay line
 * has fallen below `floor`, so it is safe to stand down (for example, a
 * rambo en route to a room that has gone quiet).
 */
function threatClear(intel, now, floor, span) {
    return !threatHolds(intel, now, floor, span);
}

/**
 * Record a sighting. live > 0 snaps the anchor to this tick. live 0 leaves
 * the anchor alone until the line reaches 0, then drops the keys. Same-value
 * writes are skipped so a quiet room does not dirty intel.
 */
function writeThreatAnchor(intel, live, now, span) {
    if (!intel) return 0;
    const next = observeThreat({peak: intel._tp || 0, since: intel._tt}, live, now, span);
    if (next.peak > 0) {
        if (intel._tp !== next.peak) intel._tp = next.peak;
        if (intel._tt !== next.since) intel._tt = next.since;
    } else if (intel._tp || intel._tt) {
        delete intel._tp;
        delete intel._tt;
    }
    return next.level;
}

/**
 * Single predicate for "this room still needs a defender". A visible hostile
 * always counts. Otherwise the decay line decides. The planner and the creep
 * both call this so they agree on the same tick.
 */
function roomStillThreatened(room, intel, now, floor, span) {
    if (room && room.hostileCreeps && room.hostileCreeps.length > 0) return true;
    return threatHolds(intel, now, floor, span);
}

// Parts that make a hostile a fight worth an assist. Matches the armed check
// in module.defense.js (attack, ranged, work, claim).
const ARMED_PART_TYPES = ['attack', 'ranged_attack', 'work', 'claim'];

/**
 * True when the creep has at least one live part that can fight or claim.
 * Unarmed scouts and bare haulers return false.
 */
function isArmedHostile(creep) {
    if (!creep || !creep.body) return false;
    for (let i = 0; i < creep.body.length; i++) {
        const part = creep.body[i];
        if (part && part.hits > 0 && ARMED_PART_TYPES.indexOf(part.type) >= 0) return true;
    }
    return false;
}

/**
 * Assist stand-down predicate. A visible room is judged only by its armed
 * hostiles, so a room with no armed hostiles ends the assist on this tick.
 * Unarmed hostiles do not hold the assist. The decay tail only holds a room
 * we cannot see, where the line is the only evidence left.
 * `span` lets callers choose a shorter tail for the unseen case.
 */
function assistStillNeeded(room, intel, now, floor, span) {
    if (room && room.hostileCreeps) {
        for (let i = 0; i < room.hostileCreeps.length; i++) {
            if (isArmedHostile(room.hostileCreeps[i])) return true;
        }
        return false;
    }
    return threatHolds(intel, now, floor, span);
}

module.exports = {
    THREAT_DECAY_TICKS,
    ASSIST_UNSEEN_TICKS,
    observeThreat,
    readThreat,
    threatHolds,
    threatClear,
    roomStillThreatened,
    assistStillNeeded,
    writeThreatAnchor,
};
