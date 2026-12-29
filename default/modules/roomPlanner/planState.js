/*
 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.
 *
 * Module-level mutable state for the room planner.
 */

const tickTracker = {};
const extensionPositionCache = {}; // module-level -- never hits Memory serialization
const dynamicLayoutCache = {}; // {extensions, corridors} per room

const quadTraps = {};
// Walkway ramparts are derived from the seal contour and must not live in
// ROOM_RAMPART_SPOTS (that set is the leak-seal / isInBunker ring).
const walkwayCache = {};

// No wall-clock gate. A tick cuts at most once, and never on a tick that
// already placed extensions or solved roads. Rampart sites still get placed
// on those ticks from the plan already stored. Skipping on Game.cpu.getUsed
// changed which phase observed which structures.

let plannerMinCuts = 0;
let extensionWork = false;
let heavySolve = false;

let plannerSlice = null;

function beginPlannerCpu() {
    plannerMinCuts = 0;
    extensionWork = false;
    heavySolve = false;
    plannerCpuSpent();
    const sliceBudget = require('module.sliceBudget');
    plannerSlice = sliceBudget.begin('planner', PLANNER_TICK_BUDGET, {
        ignore: constructionLayoutRun(),
    });
}

function plannerSliceRef() {
    return plannerSlice;
}

function enterPlannerUnit(unit) {
    if (plannerSlice) plannerSlice.enter(unit);
}

function endPlannerCpu() {
    if (plannerSlice) plannerSlice.end();
    plannerSlice = null;
}

function noteExtensionWork() {
    extensionWork = true;
}

function noteHeavySolve() {
    heavySolve = true;
}

function plannerShouldStop(phase) {
    // A second cut in the same tick is what made anchors spend ~400 ms.
    if (!phase) return plannerMinCuts >= 1;
    // A road solve or a cut already filled this tick. Don't also run the
    // big extension pass. Ramparts still place queued sites; they just
    // don't start another cut (canAffordMinCut).
    if (heavySolve && (phase === 'extensions'
        || phase === 'global_roads'
        || phase === 'global_perimeter')) return true;
    if (extensionWork && (phase === 'global_roads' || phase === 'global_perimeter')) return true;
    return false;
}

function canAffordMinCut() {
    if (extensionWork || heavySolve) return false;
    return plannerMinCuts < 1;
}

function noteMinCut() {
    plannerMinCuts++;
    heavySolve = true;
    if (typeof global !== 'undefined' && global._plannerStats) {
        global._plannerStats.minCut = (global._plannerStats.minCut || 0) + 1;
    }
}

// Hard per-tick CPU budget. The engine aborts the script at Game.cpu.tickLimit
// (min(500, bucket)), not at Game.cpu.limit, so seal work is gated on what
// remains of tickLimit. The reserve covers one more heavy BFS or min-cut.
const CPU_RESERVE_BFS = 60;
const CPU_RESERVE_MINCUT = 160;
// Flood passes (key-path checks, access floods) are retried from scratch on a
// later tick, so they only need headroom for one BFS chunk.
const CPU_RESERVE_FLOOD = 90;

function cpuTickLimit() {
    if (typeof Game === 'undefined' || !Game.cpu) return 500;
    return Game.cpu.tickLimit || 500;
}

function cpuTickRemaining() {
    if (typeof Game === 'undefined' || !Game.cpu || !Game.cpu.getUsed) return Infinity;
    return cpuTickLimit() - Game.cpu.getUsed();
}

/**
 * Construction-direct sets Memory.constructionCheck. Layout must not branch
 * on Game.cpu.getUsed(): host load sliced hub search and lab/seal work at
 * different Game.time, so the same room produced 59 vs 60 extras and
 * different lab packs across suite runs.
 */
function constructionLayoutRun() {
    return typeof Memory !== 'undefined' && !!Memory.constructionCheck;
}

/**
 * True when fewer than `reserve` CPU remain before the hard tickLimit abort.
 * Construction-direct runs return false here by design (deterministic layout);
 * their expensive paths need resumable budgeting instead of this check.
 */
function cpuBudgetExhausted(reserve) {
    if (constructionLayoutRun()) return false;
    if (plannerTickBudgetExhausted()) return true;
    const r = reserve != null ? reserve : CPU_RESERVE_BFS;
    return cpuTickRemaining() <= r || plannerCeilingExhausted(r);
}

// Fixed planner ceiling: CPU ms the planner may spend in one tick. It does not
// scale with bucket or tickLimit, so a full bucket cannot let one room's planner
// consume the whole tick. The baseline resets whenever Game.time changes.
const PLANNER_CPU_CEILING = 200;
// Live per-tick work cap. Construction-direct ignores this so layouts stay
// deterministic. Resume checkpoints pick up the next phase next visit.
const PLANNER_TICK_BUDGET = 5;
let plannerTickStart = {tick: -1, used: 0};

/** CPU ms the planner has spent so far this tick. */
function plannerCpuSpent() {
    if (typeof Game === 'undefined' || !Game.cpu || !Game.cpu.getUsed) return 0;
    const tick = Game.time;
    const used = Game.cpu.getUsed();
    if (plannerTickStart.tick !== tick) plannerTickStart = {tick, used};
    return used - plannerTickStart.used;
}

/** True when the planner has used its fixed per-tick ceiling, less `reserve`. */
function plannerCeilingExhausted(reserve) {
    if (constructionLayoutRun()) return false;
    const r = reserve != null ? reserve : CPU_RESERVE_BFS;
    return plannerCpuSpent() >= PLANNER_CPU_CEILING - r;
}

function plannerTickBudgetExhausted() {
    if (constructionLayoutRun()) return false;
    if (plannerSlice) return plannerSlice.over();
    return plannerCpuSpent() >= PLANNER_TICK_BUDGET;
}

// Per-room resume state. Keyed by room name in module state, never on the room
// object, so a deferred or abandoned planner pass can pick up where it stopped.
const resumeByRoom = {};

function getResume(roomName, tag) {
    const bucket = resumeByRoom[roomName];
    return bucket ? bucket[tag] : undefined;
}

function setResume(roomName, tag, value) {
    if (!resumeByRoom[roomName]) resumeByRoom[roomName] = {};
    resumeByRoom[roomName][tag] = value;
}

function clearResume(roomName, tag) {
    const bucket = resumeByRoom[roomName];
    if (bucket) delete bucket[tag];
}

/**
 * Gate for planner flood passes. Returns true when the pass should yield this
 * tick and be retried later, and logs the yield (rate-limited per tag and room).
 * Inherits cpuBudgetExhausted, so construction-direct runs never yield here and
 * layout stays deterministic. Callers must not cache or persist a yielded pass.
 * @returns {boolean} true when the caller should return its previous result
 */
function floodBudgetExhausted(tag, roomName) {
    if (!cpuBudgetExhausted(CPU_RESERVE_FLOOD)) return false;
    logPlannerYield(tag, roomName);
    return true;
}

/**
 * Alias of floodBudgetExhausted. Callers that gate a flood pass with
 * `floodYield(tag, roomName)` get the same CPU check and rate-limited log.
 * @returns {boolean} true when the caller should yield and retry on a later tick
 */
function floodYield(tag, roomName) {
    return floodBudgetExhausted(tag, roomName);
}

// Rate-limited yield log. Module-level only (lost on global reset, by design).
const YIELD_LOG_INTERVAL = 100;
const yieldLogTick = {};

/**
 * Log once per YIELD_LOG_INTERVAL ticks per (tag, room) when a planner pass
 * gives up on the tick CPU budget, so a silent partial/stale plan is visible.
 * @returns {boolean} true when a line was written
 */
function logPlannerYield(tag, roomName) {
    if (typeof Game === 'undefined') return false;
    const key = tag + ':' + roomName;
    const last = yieldLogTick[key];
    if (last != null && Game.time - last >= 0 && Game.time - last < YIELD_LOG_INTERVAL) return false;
    yieldLogTick[key] = Game.time;
    const used = Game.cpu && Game.cpu.getUsed ? Game.cpu.getUsed().toFixed(1) : '?';
    console.log('planner yield', tag, roomName, 'reason=cpu budget used=' + used
        + ' remaining=' + cpuTickRemaining());
    return true;
}

// After a mid-flood cut, planner walks are deferred for this many ticks. Without
// this, every tick restarts the same discarded flood and spends the budget again.
const FLOOD_BACKOFF_TICKS = 10;
let floodBackoffUntil = -1;

/**
 * Record a flood pass that stopped at a mid-flood CPU checkpoint and start the
 * backoff window. The discarded walk restarts on a later tick, after the window.
 */
function noteFloodCut() {
    if (typeof Game !== 'undefined' && Game.time != null) {
        floodBackoffUntil = Game.time + FLOOD_BACKOFF_TICKS;
    }
    if (typeof global !== 'undefined' && global._plannerStats) {
        global._plannerStats.floodCut = (global._plannerStats.floodCut || 0) + 1;
    }
    logPlannerYield('flood-cut', 'access');
}

/** True during the backoff window after a mid-flood cut. */
function floodBackedOff() {
    if (typeof Game === 'undefined' || Game.time == null) return false;
    return Game.time < floodBackoffUntil;
}

module.exports = {
    tickTracker,
    extensionPositionCache,
    dynamicLayoutCache,
    quadTraps,
    walkwayCache,
    beginPlannerCpu,
    endPlannerCpu,
    plannerSliceRef,
    enterPlannerUnit,
    plannerShouldStop,
    canAffordMinCut,
    noteMinCut,
    noteExtensionWork,
    noteHeavySolve,
    cpuTickLimit,
    cpuTickRemaining,
    cpuBudgetExhausted,
    logPlannerYield,
    constructionLayoutRun,
    floodBudgetExhausted,
    floodYield,
    noteFloodCut,
    floodBackedOff,
    plannerCpuSpent,
    plannerCeilingExhausted,
    PLANNER_CPU_CEILING,
    PLANNER_TICK_BUDGET,
    plannerTickBudgetExhausted,
    getResume,
    setResume,
    clearResume,
    CPU_RESERVE_BFS,
    CPU_RESERVE_MINCUT,
    CPU_RESERVE_FLOOD,
};
