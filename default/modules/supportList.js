/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Shared guard for INTEL_INDEX support lists (bug-20261202-133813364).
 * INTEL_INDEX.requestingSupport is a Set in production, but tests and older
 * fixtures may still pass an Array, and a bad value (true, undefined, null)
 * must never throw inside the colony module path.
 */

// Only real objects (Set, Array, other iterables) carry members. Anything else
// (boolean, number, string, undefined, null) is treated as an empty support list.
let lastBadSupportLogTick = -Infinity;

/** Rate-limited (once per 100 ticks) debug line for a support value of the wrong shape. */
function logBadSupportShape(support) {
    const now = typeof Game !== 'undefined' && Game.time != null ? Game.time : 0;
    if (now - lastBadSupportLogTick < 100) return;
    lastBadSupportLogTick = now;
    console.log('supportList', 'badShape=' + typeof support, 'value=' + String(support));
}

function isSupportObject(support) {
    if (support != null && typeof support !== 'object') logBadSupportShape(support);
    return !!support && typeof support === 'object';
}

function isIterableSupport(support) {
    return isSupportObject(support) && typeof support[Symbol.iterator] === 'function';
}

// Membership test. Prefers .has (Set), then .indexOf (Array), then iteration.
function supportHas(support, target) {
    if (!target || !isSupportObject(support)) return false;
    if (typeof support.has === 'function') return !!support.has(target);
    if (typeof support.indexOf === 'function') return support.indexOf(target) !== -1;
    if (isIterableSupport(support)) {
        for (const v of support) {
            if (v === target) return true;
        }
    }
    return false;
}

// Returns true when any member satisfies the predicate. Never throws on bad shapes.
function supportSome(support, predicate) {
    if (!isIterableSupport(support)) return false;
    for (const v of support) {
        if (predicate(v)) return true;
    }
    return false;
}

// Number of members in a support list. Returns 0 for any bad shape.
function supportCount(support) {
    if (!isSupportObject(support)) return 0;
    if (Number.isFinite(support.size) && support.size >= 0) return support.size | 0;
    if (Number.isFinite(support.length) && support.length >= 0) return support.length | 0;
    let n = 0;
    if (isIterableSupport(support)) {
        for (const v of support) {
            if (v !== undefined) n++;
        }
    }
    return n;
}

// Visits each member. Returning exactly true from the callback stops the walk early.
// Never throws on bad shapes.
function supportEach(support, fn) {
    if (!isIterableSupport(support) || typeof fn !== 'function') return;
    for (const v of support) {
        if (fn(v) === true) return;
    }
}

module.exports = {
    isSupportIterable: isIterableSupport,
    supportHas,
    supportSome,
    supportEach,
    supportCount,
};
