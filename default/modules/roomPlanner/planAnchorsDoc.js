/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Planner anchors: plan-doc helpers split out of planAnchors.js (pure move).
 */

const {
    ensurePlan,
    getPlan,
    isValidHub,
} = require('planDoc');

function isValidXY(p) {
    return isValidHub(p);
}

/**
 * Mirror legacy keys into plan (or plan→legacy when V2). Prefer ensurePlan resync.
 * Safe to call after direct legacy writes.
 */
function syncAnchorsToPlan(room) {
    if (!room || !room.memory) return null;
    return ensurePlan(room, {resync: true});
}

/**
 * Commit hub to plan (C5: no bunkerHub dual-write).
 * Legacy bunkerHub only if plan doc cannot be created (should be rare).
 */
function clearLabHubAnchor(room) {
    const plan = getPlan(room);
    if (plan && plan.anchors) {
        plan.anchors.lab = null;
        plan.anchors.labPartial = false;
        plan.anchors.labCap = null;
        plan.anchors.labRole = null;
    }
    if (room.memory) {
        delete room.memory.labHub;
        delete room.memory.labHubPartial;
        delete room.memory.labCap;
        delete room.memory.labRolePlan;
        delete room.memory.labHubSearchFailed;
        delete room.memory._labHubAnnounce;
    }
}

module.exports = {
    isValidXY,
    syncAnchorsToPlan,
    clearLabHubAnchor,
};
