/*
 * Road-fill CPU budget and road-scan checkpoint helpers, split out of
 * planGeomExtensions.js (pure move, no behaviour change).
 */

const planStateMod = require('planState');

/**
 * Per-tick CPU budget for the road fill (the #379 mid-abort budget). Thrown from
 * inside the road scan and caught by fillRoadAdjacentExtras, which returns the
 * input untouched and flags room._fillYieldTick so callers defer.
 */
const FILL_YIELD = {fillYield: true};
/** Budget is sampled every N scan iterations so the check itself stays cheap. */
const FILL_YIELD_CHECK_EVERY = 1;

/** Rate-limited debug log for a CPU-budget yield (no-op if planState is stubbed). */
function noteYield(room, tag) {
    if (!room || typeof planStateMod.logPlannerYield !== 'function') return;
    planStateMod.logPlannerYield(tag, room.name);
}

/**
 * Planner-wide CPU gate. A tripped budget marks the room as yielded for this
 * tick (callers already defer on _fillYieldTick) and is counted for grafana.
 */
function planBudgetTripped(room, tag) {
    if (!planStateMod.cpuBudgetExhausted(planStateMod.CPU_RESERVE_BFS)) return false;
    if (room) {
        room._fillYieldTick = Game.time;
        noteYield(room, tag);
    }
    global._plannerYieldTotal = (global._plannerYieldTotal || 0) + 1;
    return true;
}

function fillBudgetTick(o, needProgress) {
    const b = o && o._budget;
    if (!b || typeof b.n !== 'number') return;
    b.n++;
    if (b.tick !== Game.time) b.tick = Game.time;
    // Held while one road's candidates are taken: a yield mid-road would
    // checkpoint a half-processed road (no progress, different layout).
    if (b.hold) return;
    if (b.n % FILL_YIELD_CHECK_EVERY) return;
    // A mid-road yield restarts that road on resume. Without at least one road
    // finished in this call, a small budget would restart the same road every
    // tick and the fill would never advance.
    if (needProgress && !b.done) return;
    if (planStateMod.cpuBudgetExhausted(planStateMod.CPU_RESERVE_BFS)) throw FILL_YIELD;
}

/**
 * Storage-net road list sorted by hub distance. Cached on the room and reused
 * while the road set is unchanged, so resumed scans do not re-sort.
 */
function roadScanList(room, hub, roadSet, skipRoads) {
    let sig = hub.x + ',' + hub.y + '|';
    roadSet.forEach(function (k) { sig += k + ';'; });
    sig += '|';
    skipRoads.forEach(function (k) { sig += k + ';'; });
    const cache = room._roadScanCache;
    if (cache && cache.sig === sig) return cache.list;
    const list = [];
    roadSet.forEach(function (k) {
        if (skipRoads.has(k)) return;
        const comma = k.indexOf(',');
        list.push({x: +k.slice(0, comma), y: +k.slice(comma + 1)});
    });
    list.sort((a, b) => Math.max(Math.abs(a.x - hub.x), Math.abs(a.y - hub.y))
        - Math.max(Math.abs(b.x - hub.x), Math.abs(b.y - hub.y))
        || a.y - b.y || a.x - b.x);
    room._roadScanCache = {sig, list};
    return list;
}

/** Inputs that fully determine the first road scan; equal sig means equal scan state. */
function fillScanSignature(hub, tiles, roadSet, blocked, skipRoads) {
    let sig = hub.x + ',' + hub.y + '|';
    for (let i = 0; i < tiles.length; i++) sig += tiles[i].x + ',' + tiles[i].y + ';';
    sig += '|';
    roadSet.forEach(function (k) { sig += k + ';'; });
    sig += '|';
    blocked.forEach(function (k) { sig += k + ';'; });
    sig += '|';
    skipRoads.forEach(function (k) { sig += k + ';'; });
    return sig;
}

function saveFillScan(room, sig, next, tiles, haveSet, blocked) {
    room._fillResume = {
        sig,
        tick: Game.time,
        next,
        tiles: tiles.slice(),
        haveSet: Array.from(haveSet),
        blocked: Array.from(blocked),
    };
}

module.exports = {
    FILL_YIELD,
    FILL_YIELD_CHECK_EVERY,
    noteYield,
    planBudgetTripped,
    fillBudgetTick,
    roadScanList,
    fillScanSignature,
    saveFillScan,
};
