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

let plannerStartCpu = 0;
let plannerMinCuts = 0;
let plannerCpuTick = -1;
let extensionWork = false;
let heavySolve = false;

function beginPlannerCpu() {
    plannerMinCuts = 0;
    extensionWork = false;
    heavySolve = false;
    plannerCpuTick = (typeof Game !== 'undefined') ? Game.time : -1;
    if (typeof Game === 'undefined' || !Game.cpu || !Game.cpu.getUsed) {
        plannerStartCpu = 0;
        return;
    }
    plannerStartCpu = Game.cpu.getUsed();
}

function plannerCpuSpent() {
    if (typeof Game === 'undefined' || !Game.cpu || !Game.cpu.getUsed) return 0;
    if (plannerCpuTick !== Game.time) return 0;
    return Game.cpu.getUsed() - plannerStartCpu;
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
    if (heavySolve && phase === 'extensions') return true;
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

function cpuTickLimit() {
    if (typeof Game === 'undefined' || !Game.cpu) return 500;
    return Game.cpu.tickLimit || 500;
}

function cpuTickRemaining() {
    if (typeof Game === 'undefined' || !Game.cpu || !Game.cpu.getUsed) return Infinity;
    return cpuTickLimit() - Game.cpu.getUsed();
}

/** True when fewer than `reserve` CPU remain before the hard tickLimit abort. */
function cpuBudgetExhausted(reserve) {
    return cpuTickRemaining() <= (reserve != null ? reserve : CPU_RESERVE_BFS);
}

module.exports = {
    tickTracker,
    extensionPositionCache,
    dynamicLayoutCache,
    quadTraps,
    walkwayCache,
    beginPlannerCpu,
    plannerCpuSpent,
    plannerShouldStop,
    canAffordMinCut,
    noteMinCut,
    noteExtensionWork,
    noteHeavySolve,
    cpuTickLimit,
    cpuTickRemaining,
    cpuBudgetExhausted,
    CPU_RESERVE_BFS,
    CPU_RESERVE_MINCUT,
};
