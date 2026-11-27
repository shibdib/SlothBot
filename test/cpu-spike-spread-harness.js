'use strict';
/*
 * CPU spike spread harness: memo freshness, staggered heavy-tick slots,
 * invalidation on real change, and no military edits.
 */
const cpuSpread = require('../default/modules/cpuSpread.js');
const {
    SPREAD_SLOTS,
    SPREAD_KIND,
    NOSPOT_MAX_TICKS,
    spreadDue,
    observerIssueDue,
    cycleDue,
    memoFresh,
} = cpuSpread;

let failed = 0;

function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

// (a) Unchanged planner state in a short window does not redo the memoized phase.
function testMemo() {
    const memo = {fp: 'L5|2|0', tick: 100};
    assert(memoFresh(memo, 'L5|2|0', 110, NOSPOT_MAX_TICKS), 'unchanged fingerprint inside the window is not replanned');
    assert(!memoFresh(memo, 'L5|3|0', 110, NOSPOT_MAX_TICKS), 'changed fingerprint invalidates the memo');
    assert(!memoFresh(memo, 'L5|2|0', 100 + NOSPOT_MAX_TICKS, NOSPOT_MAX_TICKS), 'memo expires at the ceiling');
    assert(!memoFresh(undefined, 'L5|2|0', 110, NOSPOT_MAX_TICKS), 'a missing memo is never fresh');
}

// (b) Heavy kinds never share a tick, and each is due once per spread cycle.
function testStagger() {
    const kinds = Object.keys(SPREAD_KIND);
    for (let t = 0; t < 12; t++) {
        let heavy = 0;
        kinds.forEach((k) => {
            if (spreadDue(SPREAD_KIND[k], t)) heavy++;
        });
        assert(heavy <= 1, 'at most one heavy kind is due at tick ' + t);
    }
    kinds.forEach((k) => {
        let count = 0;
        for (let t = 0; t < 12; t++) {
            if (spreadDue(SPREAD_KIND[k], t)) count++;
        }
        assert(count === 12 / SPREAD_SLOTS, k + ' is due once per spread cycle');
    });
    for (let t = 0; t < 12; t++) {
        assert(!observerIssueDue(t) || spreadDue(SPREAD_KIND.OBSERVER_HEAVY, t + 1),
            'observer issue lands its heavy processing on the observer slot at tick ' + t);
    }
    assert(cycleDue(0, 2, 0) && !cycleDue(1, 2, 0) && cycleDue(2, 2, 0),
        'terminal housekeeping alternates cycles');
}

// (c) A real change still runs on the next due tick.
function testInvalidation() {
    Object.keys(SPREAD_KIND).forEach((k) => {
        let next = -1;
        for (let t = 1000; t < 1000 + SPREAD_SLOTS; t++) {
            if (spreadDue(SPREAD_KIND[k], t)) {
                next = t;
                break;
            }
        }
        assert(next >= 0 && next - 1000 < SPREAD_SLOTS, k + ' real change runs within one spread cycle');
    });
    const memo = {fp: 'a', tick: 1000};
    assert(!memoFresh(memo, 'b', 1001, NOSPOT_MAX_TICKS), 'a real change is not masked by the memo');
}

// (d) No military, spawn, or pathing kinds were added to the spread map.
function testNoMilitary() {
    const kinds = Object.keys(SPREAD_KIND);
    assert(kinds.length === 3, 'spread map contains exactly the three planned heavy kinds');
    assert(kinds.every((k) => !/SQUAD|MILITARY|SPAWN|PATH|MOVE/.test(k)),
        'no military, spawn, or pathing kind is throttled');
}

testMemo();
testStagger();
testInvalidation();
testNoMilitary();

if (failed) {
    console.error('cpu-spike-spread-harness: ' + failed + ' failure(s)');
    process.exit(1);
}
console.log('cpu-spike-spread-harness: all checks passed');
