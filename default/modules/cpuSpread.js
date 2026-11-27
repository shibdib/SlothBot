/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * CPU spread helpers. Heavy periodic work from the planner, observers and
 * factories is assigned to distinct tick slots so the expensive ticks do not
 * coincide. Also provides a fingerprint memo for unchanged heavy results.
 * Pure functions only (no Game/Memory), so the harness can load this directly.
 */

// Every heavy kind owns exactly one slot out of every SPREAD_SLOTS ticks.
const SPREAD_SLOTS = 4;

const SPREAD_KIND = {
    // Planner global roads (ensureOwnedRoadsProgress).
    PLANNER_ROADS: 0,
    // Observer heavy intel processing (runs the tick after an observation is issued).
    OBSERVER_HEAVY: 1,
    // Factory idle recipe decision (decideProduction).
    FACTORY: 2,
};

// Ceiling for the no-spot extension memo. Real changes invalidate it sooner.
const NOSPOT_MAX_TICKS = 50;

/**
 * True when this kind's slot falls on the tick.
 * Kinds outside the slot range are never deferred.
 */
function spreadDue(kind, tick) {
    if (!(kind >= 0 && kind < SPREAD_SLOTS)) return true;
    return tick % SPREAD_SLOTS === kind;
}

/**
 * Observations are issued one tick before the observer heavy slot, so their
 * heavy processing lands on that slot.
 */
function observerIssueDue(tick) {
    return spreadDue((SPREAD_KIND.OBSERVER_HEAVY + SPREAD_SLOTS - 1) % SPREAD_SLOTS, tick);
}

/**
 * Alternating cycle gate for periodic work that already runs on its own cadence.
 * cycleIndex is the count of completed cycles for that owner.
 */
function cycleDue(cycleIndex, slots, offset) {
    if (!(slots > 1)) return true;
    return cycleIndex % slots === offset;
}

/**
 * True when the memo fingerprint matches and is younger than maxAge ticks.
 * A changed fingerprint or an expired memo means the heavy work must run.
 */
function memoFresh(memo, fp, tick, maxAge) {
    if (!memo || memo.fp !== fp) return false;
    return tick - memo.tick < maxAge;
}

module.exports = {
    SPREAD_SLOTS,
    SPREAD_KIND,
    NOSPOT_MAX_TICKS,
    spreadDue,
    observerIssueDue,
    cycleDue,
    memoFresh,
};
