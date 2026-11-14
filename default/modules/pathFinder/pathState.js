/*

 * Copyright for Bob "Shibdib" Sardinia - See license file for more information,(c) 2023.

 *

 * Constants and module-level caches for pathfinding.

 */


const DEFAULT_MAXOPS = 1500;

// Hostile / obstacle rooms often have a winding terrain tunnel. 1500 ops
// returns incomplete and the creep walks into the nearest wall instead.
const MAZE_MAXOPS = 12000;

const STATE_STUCK = 1;

// PathFinder around creeps only after local bump/swap/step-around has failed.
const STATE_REPATH = 5;

const FLEE_RANGE = 4;


const MATRIX_CACHE = {};


const ROOM_BASE_MATRIX_CACHE = {};


const NO_RAMPART_CODE = [];


let routeSafetyCache = {};

// Integer counters only. PathFinder CPU is already timed by the cpuWatch
// wrap; this bag does not call getUsed. Reset on the first note each tick.
const PATH_TICKS = {
    tick: -1,
    cacheHits: 0,
    cacheMisses: 0,
    routeHits: 0,
    routeFinds: 0,
    stuckRepaths: 0,
    matrixClones: 0,
    arrived: 0,
    hauledPathHits: 0,
    hauledPathInvalidations: 0,
    towerMatrix: 0,
    breachMatrix: 0,
};
if (typeof global !== 'undefined') global._pathTicks = PATH_TICKS;

// PathFinder.search on the host is non-configurable, so the budget lives here
// and searchPath applies it. A skip is not an incomplete path: shibPath must
// not add it to badPathing, or a hot streak clears the hauler's destination.
const PF_RESERVE = 40;
const PF_CPU_CAP = 50;
const PF_INCOMPLETE_CAP = 35;
const PF_INCOMPLETE_CLAMP = 20;

function pathSearchBudget(cpu, stats) {
    const used = cpu && cpu.used || 0;
    const tickLimit = (cpu && cpu.tickLimit) || 500;
    const limit = (cpu && cpu.limit) || 20;
    const remain = tickLimit - used;
    const wantOps = (cpu && cpu.wantOps) || 2000;
    const pfCpu = stats && stats.cpu || 0;
    const pfIncomplete = stats && stats.incomplete || 0;
    if (remain < PF_RESERVE || used > limit || pfCpu >= PF_CPU_CAP || pfIncomplete >= PF_INCOMPLETE_CAP) {
        return {skip: true, maxOps: 0};
    }
    let maxOps = wantOps;
    if (remain < 80 && maxOps > 2000) maxOps = 2000;
    if (remain < 50 && maxOps > 800) maxOps = 800;
    if (used > limit * 0.85 && maxOps > 2000) maxOps = 2000;
    if (used > limit - PF_RESERVE && maxOps > 800) maxOps = 800;
    if (pfIncomplete >= PF_INCOMPLETE_CLAMP && maxOps > 1000) maxOps = 1000;
    const opsCap = Math.max(400, Math.floor(remain * 400));
    if (maxOps > opsCap) maxOps = opsCap;
    return {skip: false, maxOps: maxOps};
}

function budgetSkipResult() {
    return {path: [], ops: 0, cost: 0, incomplete: false, budgetSkip: true};
}

function notePath(field) {
    if (PATH_TICKS.tick !== Game.time) {
        PATH_TICKS.tick = Game.time;
        PATH_TICKS.cacheHits = 0;
        PATH_TICKS.cacheMisses = 0;
        PATH_TICKS.routeHits = 0;
        PATH_TICKS.routeFinds = 0;
        PATH_TICKS.stuckRepaths = 0;
        PATH_TICKS.matrixClones = 0;
        PATH_TICKS.arrived = 0;
        PATH_TICKS.hauledPathHits = 0;
        PATH_TICKS.hauledPathInvalidations = 0;
        PATH_TICKS.towerMatrix = 0;
        PATH_TICKS.breachMatrix = 0;
    }
    PATH_TICKS[field]++;
}

module.exports = {

    DEFAULT_MAXOPS,

    MAZE_MAXOPS,

    STATE_STUCK,

    STATE_REPATH,

    FLEE_RANGE,

    MATRIX_CACHE,


    ROOM_BASE_MATRIX_CACHE,

    NO_RAMPART_CODE,

    routeSafetyCache,

    notePath,

    pathSearchBudget,

    budgetSkipResult,

    PATH_TICKS,

};