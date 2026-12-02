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
    matrixBuilds: 0,
    matrixReuses: 0,
    forcedRepaths: 0,
    repathBackoffSkips: 0,
    arrived: 0,
    hauledPathHits: 0,
    hauledPathInvalidations: 0,
    suffixHits: 0,
    towerMatrix: 0,
    breachMatrix: 0,
    cacheLookupSkipped: 0,
};
if (typeof global !== 'undefined') global._pathTicks = PATH_TICKS;

function notePath(field, n) {
    if (PATH_TICKS.tick !== Game.time) {
        PATH_TICKS.tick = Game.time;
        for (const k in PATH_TICKS) {
            if (k !== 'tick') PATH_TICKS[k] = 0;
        }
    }
    PATH_TICKS[field] = (PATH_TICKS[field] || 0) + (typeof n === 'number' ? n : 1);
}

// PATH_FIELDS_RH and later stages. True only for an explicit boolean true.
// Memoized so a tick of remote haulers does not re-read Memory.pathFlags.
let flagMemoTick = -1;
let flagMemo = Object.create(null);

function pathFlagOn(name) {
    if (flagMemoTick !== Game.time) {
        flagMemoTick = Game.time;
        flagMemo = Object.create(null);
    }
    const cached = flagMemo[name];
    if (cached !== undefined) return cached;
    let on = false;
    if (typeof Memory !== 'undefined' && Memory.pathFlags && Memory.pathFlags[name] === true) on = true;
    else if (typeof global !== 'undefined' && global.PATH_FLAGS && global.PATH_FLAGS[name] === true) on = true;
    flagMemo[name] = on;
    return on;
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

    pathFlagOn,

    PATH_TICKS,

};
