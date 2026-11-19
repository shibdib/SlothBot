/*
 * Better-source hysteresis for OPERATIONS source-room reassignment.
 * Dependency-free: no Game/Memory globals.
 */

const BETTER_SOURCE_HOLD = 1500;
const BETTER_SOURCE_IMPROVE = 0.2;
const BETTER_SOURCE_HOPS = 2;

/**
 * True once an op has kept its assigned room for the hold window.
 * @param {number} assignedAt Game.time when the room was committed
 * @param {number} now Game.time
 * @param {number} [hold] ticks, default BETTER_SOURCE_HOLD
 * @returns {boolean}
 */
function betterSourceHoldReady(assignedAt, now, hold) {
    const span = hold > 0 ? hold : BETTER_SOURCE_HOLD;
    const at = assignedAt || 0;
    return at + span <= now;
}

/**
 * True only for a real upgrade: sticky score at least 20% lower, or at least
 * 2 fewer route rooms. Same key or an unscorable side is never an upgrade.
 * @param {{key: string, stickyScore: number, distance: number}} currentEval
 * @param {{key: string, stickyScore: number, distance: number}} bestEval
 * @returns {boolean}
 */
function isMeaningfullyBetterSource(currentEval, bestEval) {
    if (!currentEval || !bestEval) return false;
    if (bestEval.key === currentEval.key) return false;
    const cur = currentEval.stickyScore;
    const best = bestEval.stickyScore;
    const curDist = currentEval.distance;
    const bestDist = bestEval.distance;
    if (![cur, best, curDist, bestDist].every(Number.isFinite)) return false;
    if (best <= cur - cur * BETTER_SOURCE_IMPROVE) return true;
    return curDist - bestDist >= BETTER_SOURCE_HOPS;
}

module.exports = {
    BETTER_SOURCE_HOLD,
    BETTER_SOURCE_IMPROVE,
    BETTER_SOURCE_HOPS,
    betterSourceHoldReady,
    isMeaningfullyBetterSource,
};
