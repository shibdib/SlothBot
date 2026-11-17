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

// No wall-clock gate. Every phase the orchestrator reaches does run, and a
// tick may cut at most twice. Skipping on Game.cpu.getUsed changed which
// phase observed which structures.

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
    if (heavySolve && (phase === 'extensions' || phase === 'ramparts')) return true;
    if (phase === 'ramparts' && extensionWork) return true;
    return false;
}

function canAffordMinCut() {
    return plannerMinCuts < 1;
}

function noteMinCut() {
    plannerMinCuts++;
    heavySolve = true;
    if (typeof global !== 'undefined' && global._plannerStats) {
        global._plannerStats.minCut = (global._plannerStats.minCut || 0) + 1;
    }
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
};
