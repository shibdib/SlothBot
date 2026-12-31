'use strict';
/*
 * Regression: a cross-room mover on a live heap path replays its plan record
 * on the next tick (no hop, portal or weight recompute, same path). First tick,
 * room change, destination change and pathPosTime >= 2 still recompute.
 * Run: node test/shibmove-plan-record-harness.js
 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Full standard Screeps constants (no hand-written partial list). This also
// fills the vm context created in loadPathMove.
require(path.join(__dirname, 'screeps-globals.js'));

// Real pathUtils (no top-level requires), so new exports are never missing
// from the mock. Only the counting/behavior overrides below replace it.
const realPathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

const SRC_PATH = path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js');
const SRC = fs.readFileSync(SRC_PATH, 'utf8');

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    checkForBarrierStructure() { return null; }
}

class Creep {}

const TRAFFIC_NOOPS = ['creepWinsTraffic', 'findYieldDirection', 'yieldOccupant', 'isBumperCandidate',
    'isHomeRoomYieldingSquad', 'isIdleWaiting', 'markMoveBlocked', 'tryTrafficSwap', 'tryIdleSwap',
    'tryStepAround', 'occupantIsLeaving', 'occupantWantsPos', 'vacatePos', 'isVacateProtected', 'workAnchor'];

function freshCounters() {
    return {findRoute: 0, portal: 0, hop: 0, weight: 0, search: 0};
}

function resetCounters(c) {
    c.findRoute = 0;
    c.portal = 0;
    c.hop = 0;
    c.weight = 0;
    c.search = 0;
}

function makeStubs(counters) {
    const traffic = {findOccupyingCreep: () => null};
    for (const name of TRAFFIC_NOOPS) traffic[name] = () => null;
    return {
        'tools.profiler': {registerFN: (fn) => fn, registerClass() {}},
        pathState: {
            DEFAULT_MAXOPS: 2000,
            MAZE_MAXOPS: 12000,
            STATE_REPATH: 3,
            notePath() {},
            pathFlagOn: () => false,
        },
        pathUtils: {
            ...realPathUtils,
            normalizePos: (p) => {
                const s = p && p.pos ? p.pos : p;
                return s ? {x: s.x, y: s.y, roomName: s.roomName} : null;
            },
            clearTrailerTowState() {},
            tryPullSwapThrough: () => false,
            isPullSwapBlocker: () => false,
            isImmobileBlocker: () => false,
            isParkedWorkTile: () => false,
            getShibMove: (c) => c.memory._shibState,
            setShibMove: (c, s) => (c.memory._shibState = s),
            ensureShibMove: (c) => c.memory._shibState || (c.memory._shibState = {}),
            clearShibMove: (c) => { delete c.memory._shibState; },
            roomNeedsMazeOps: () => false,
            mazeOpsCapForSearch: (opts, base) => base,
            getMoveWeight: () => { counters.weight++; },
            inRangeSameRoom: (a, b, r) => a.roomName === b.roomName
                && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (r == null ? 1 : r),
        },
        pathRoute: {
            findRoute: (from, to) => { counters.findRoute++; return [from, to]; },
            findSectorCenterRoute: () => [],
            greedyExitRooms: () => [],
            deleteRoute() {},
            estimateClaimRouteTicks: () => 0,
            exitHopTarget: () => { counters.hop++; return null; },
            onExitToward: () => false,
            attachStagingAvoid() {},
            attachRemoteDenialAvoid() {},
            filterAvoidedRooms: (rooms) => rooms,
            applySameRoomDetour: (o, t, result) => result,
            allowSameRoomDetour: () => false,
            sameRoomDetourRooms: () => [],
            sameRoomSearchNeedsDetour: () => false,
            SAME_ROOM_DETOUR_OPS: 4000,
            considerPortalShortcut: () => { counters.portal++; return null; },
        },
        pathFormation: {
            isSquadCreep: () => false,
            wouldEnterDest: () => false,
            posAfterMove: () => null,
            stepInlandOffExit: () => false,
            onExitTile: (p) => !!p && (p.x === 0 || p.x === 49 || p.y === 0 || p.y === 49),
        },
        pathTow: {requestTow: () => false, needsTow: () => false},
        pathPathCache: {
            getPath: () => undefined,
            cachePath() {},
            serializePath: () => '3',
        },
        pathMatrix: {
            getMatrix: () => null,
            skAdviseStep: () => null,
            skStepOut() {},
            roomIsSkName: () => false,
        },
        pathTraffic: traffic,
    };
}

function loadPathMove(counters) {
    const stubs = makeStubs(counters);
    // The stub must expose every real pathUtils export (including
    // mazeOpsCapForSearch), so exports added later are never missing.
    check(stubs.pathUtils.mazeOpsCapForSearch === realPathUtils.mazeOpsCapForSearch,
        'pathUtils stub uses the real mazeOpsCapForSearch');
    check(typeof stubs.pathUtils.mazeOpsCapForSearch === 'function',
        'pathUtils stub exposes mazeOpsCapForSearch as a function');
    check(stubs.pathUtils.HOP_MAXOPS === realPathUtils.HOP_MAXOPS
        && stubs.pathUtils.ECON_MAZE_MAXOPS === realPathUtils.ECON_MAZE_MAXOPS,
        'pathUtils stub uses the real HOP_MAXOPS and ECON_MAZE_MAXOPS');
    const missingExports = Object.keys(realPathUtils).filter((k) => !(k in stubs.pathUtils));
    check(missingExports.length === 0,
        'pathUtils stub has every real export' + (missingExports.length ? ' (missing ' + missingExports.join(', ') + ')' : ''));
    const sandbox = {
        console,
        module: {exports: {}},
        exports: {},
        Game: {
            time: 100,
            creeps: {},
            rooms: {},
            map: {getRoomLinearDistance: (a, b) => (a === b ? 0 : 1)},
        },
        Memory: {},
        INTEL: {},
        COMBAT_ROLES: [],
        MY_ROOMS: [],
        RoomPosition,
        Creep,
        log: {d() {}, a() {}},
        // Screeps constants are filled in by the screeps-globals preload
        // (it patches vm.createContext) when the context is created below.
        pfSearch: () => {
            counters.search++;
            return {path: [{x: 26, y: 25}], incomplete: false, ops: 1, cost: 1};
        },
        require: (name) => {
            if (!(name in stubs)) throw new Error('unexpected require: ' + name);
            return stubs[name];
        },
    };
    sandbox.global = sandbox;
    vm.createContext(sandbox);
    check(sandbox.MOVE === 'move' && sandbox.ERR_TIRED === -11 && sandbox.RIGHT === 3,
        'sandbox has the full Screeps constants');
    vm.runInContext(SRC, sandbox, {filename: SRC_PATH});
    return {sandbox, api: sandbox.module.exports};
}

function newCreep(memory, roomName, x, y) {
    const creep = new Creep();
    creep.name = 'hauler1';
    creep.id = 'hauler1';
    creep.pos = new RoomPosition(x, y, roomName);
    creep.room = {name: roomName, portals: [], hostileCreeps: []};
    creep.memory = memory;
    creep.fatigue = 0;
    creep.spawning = false;
    creep.ticksToLive = 1000;
    creep.getActiveBodyparts = () => [];
    creep.hasActiveBodyparts = () => false;
    creep.move = () => 0;
    return creep;
}

function tick(env, time, creep, target) {
    env.sandbox.Game.time = time;
    return env.api.shibMove(creep, target, {range: 1});
}

const dest = () => new RoomPosition(25, 25, 'W2N1');

// Tick 1 computes and leaves a live path behind. Counters are reset after it.
function primeLivePath() {
    const counters = freshCounters();
    const env = loadPathMove(counters);
    const memory = {};
    const creep = newCreep(memory, 'W1N1', 25, 25);
    tick(env, 100, creep, dest());
    resetCounters(counters);
    return {counters, env, memory, creep};
}

function scenarioFirstTickRecomputes() {
    const counters = freshCounters();
    const env = loadPathMove(counters);
    const memory = {};
    const creep = newCreep(memory, 'W1N1', 25, 25);
    tick(env, 100, creep, dest());
    check(counters.findRoute > 0, 'first tick runs hop logic');
    check(!!(memory._shibState && memory._shibState.path && memory._shibState.path.length),
        'first tick leaves a live heap path');
}

function scenarioSecondTickReplays() {
    const {counters, env, memory, creep} = primeLivePath();
    const firstPath = memory._shibState.path;
    tick(env, 101, creep, dest());
    check(counters.findRoute === 0, 'second tick: no findRoute call');
    check(counters.portal === 0, 'second tick: no portal shortcut call');
    check(counters.hop === 0, 'second tick: no exit hop recompute');
    check(counters.weight === 0, 'second tick: no move weight recompute');
    check(counters.search === 0, 'second tick: no PathFinder search');
    check(memory._shibState.path === firstPath, 'second tick keeps the same path');
}

function scenarioRoomChangeRecomputes() {
    const {counters, env, memory} = primeLivePath();
    const moved = newCreep(memory, 'W1N2', 25, 25);
    tick(env, 101, moved, dest());
    check(counters.findRoute > 0, 'room change recomputes hop logic');
}

function scenarioDestinationChangeRecomputes() {
    const {counters, env, creep} = primeLivePath();
    tick(env, 101, creep, new RoomPosition(20, 20, 'W2N1'));
    check(counters.findRoute > 0, 'destination change recomputes hop logic');
}

function scenarioStuckRecomputes() {
    const {counters, env, memory, creep} = primeLivePath();
    memory._shibState.pathPosTime = 2;
    tick(env, 101, creep, dest());
    check(counters.findRoute > 0, 'pathPosTime >= 2 recomputes hop logic');
}

scenarioFirstTickRecomputes();
scenarioSecondTickReplays();
scenarioRoomChangeRecomputes();
scenarioDestinationChangeRecomputes();
scenarioStuckRecomputes();

if (failed) {
    console.error(`${failed} plan-record check(s) failed`);
    process.exitCode = 1;
} else {
    console.log('All plan-record checks passed');
}
