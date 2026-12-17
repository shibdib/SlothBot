/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Lab search ops budget. Extracted from planAnchors so the lab search can be
 * split out later without changing behavior.
 *
 * LAB_SEARCH_OPS is fixed on purpose: a millisecond cap sliced the scan at a
 * different (x,y) when the host was loaded, which made results non-deterministic.
 * Keep the per-tick op count as the only limit.
 */

// Ops per search tick. A millisecond cap slices the scan at a different pair
// when the host is loaded, and E12S5 then keeps 59 extensions instead of 60.
const LAB_SEARCH_OPS = 64;
let labOpsLeft = 0;

function labSearchBegin() {
    labOpsLeft = LAB_SEARCH_OPS;
}

function labSearchOver() {
    if (labOpsLeft <= 0) return true;
    labOpsLeft--;
    return false;
}

module.exports = {
    LAB_SEARCH_OPS,
    labSearchBegin,
    labSearchOver,
};
