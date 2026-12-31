'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Full standard Screeps constants (no hand-written partial list). This also
// fills the vm context created below.
require(path.join(__dirname, 'screeps-globals.js'));

// Real pathUtils (no top-level requires), so new exports are never missing
// from the mock. Only the counting/behavior overrides below replace it.
const realPathUtils = require(path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathUtils.js'));

let failures = 0;
function check(name, actual, expected) {
    if (actual !== expected) { failures++; console.log('FAIL ' + name + ': expected ' + expected + ', got ' + actual); }
    else console.log('ok ' + name);
}
function checkTrue(name, cond) { check(name, !!cond, true); }
const DIR_DX = [0, 0, 1, 1, 1, 0, -1, -1, -1];
const DIR_DY = [0, -1, -1, 0, 1, 1, 1, 0, -1];
function dirTo(from, to) {
    const dx = Math.sign(to.x - from.x), dy = Math.sign(to.y - from.y);
    for (let d = 1; d <= 8; d++) if (DIR_DX[d] === dx && DIR_DY[d] === dy) return d;
    return 0;
}
class RoomPosition {
    constructor(x, y, roomName) {
        if (typeof x !== 'number' || typeof y !== 'number' || x < 0 || x > 49 || y < 0 || y > 49 || !roomName || typeof roomName !== 'string') {
            throw new TypeError('Invalid RoomPosition ' + x + ',' + y + ',' + roomName);
        }
        this.x = x; this.y = y; this.roomName = roomName;
    }
    isNearTo(o) { const p = o && o.pos ? o.pos : o; return !!p && this.roomName === p.roomName && Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y)) <= 1; }
    getRangeTo(o) { const p = o && o.pos ? o.pos : o; return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y)); }
    getDirectionTo(o) { const p = o && o.pos ? o.pos : o; return dirTo(this, p); }
}
function stepPos(pos, dir) {
    let x = pos.x + DIR_DX[dir], y = pos.y + DIR_DY[dir], roomName = pos.roomName;
    if (x > 49) { x = 0; roomName = 'W2N1'; }
    if (x < 0) { x = 49; roomName = 'W1N1'; }
    if (y > 49) y = 0;
    if (y < 0) y = 49;
    return new RoomPosition(x, y, roomName);
}
class Creep {
    constructor(name, x, y, roomName) {
        this.name = name; this.id = name + '_id';
        this.pos = new RoomPosition(x, y, roomName);
        this.room = {name: roomName};
        this.memory = {}; this.fatigue = 0; this.spawning = false;
        this.body = [{type: 'move', hits: 100}, {type: 'carry', hits: 100}, {type: 'work', hits: 100}];
        this.ticksToLive = 1000; this._moves = [];
    }
    getActiveBodyparts(type) { return this.body.filter(p => p.type === type && p.hits > 0).length; }
    hasActiveBodyparts(type) { return this.getActiveBodyparts(type) > 0; }
    move(dir) {
        this._moves.push(dir);
        if (dir >= 1 && dir <= 8) { const np = stepPos(this.pos, dir); this.pos = np; this.room = {name: np.roomName}; }
        return 0;
    }
    idleFor(n) { this._idle = n; }
    say() {}
    attack() { return 0; }
    dismantle() { return 0; }
    rangedAttack() { return 0; }
    suicide() { return 0; }
}
const calls = {weight: 0, findRoute: 0, exitHopTarget: 0, portal: 0, pfSearch: 0, getMatrix: 0};
let exitHopNull = false;
let routeOverride = null;
const Game = {
    time: 100, creeps: {}, rooms: {},
    map: {
        getRoomLinearDistance(a, b) {
            if (a === b) return 0;
            const m = {'W1N1>W3N1': 2, 'W3N1>W1N1': 2, 'W1N1>W2N1': 1, 'W2N1>W3N1': 1, 'W2N1>W1N1': 1, 'W3N1>W2N1': 1};
            return m[a + '>' + b] || 1;
        },
        getRoomTerrain() { return {get: () => 0}; }
    }
};
function pfSearch(origin, goals, opts) {
    calls.pfSearch++;
    const goalPos = Array.isArray(goals) ? (goals[0].pos || goals[0]) : goals.pos;
    const range = Array.isArray(goals) ? (goals[0].range || 0) : (goals.range || 0);
    const pathArr = [];
    let cur = {x: origin.x, y: origin.y, roomName: origin.roomName};
    for (let i = 0; i < 3; i++) {
        const dx = Math.sign(goalPos.x - cur.x), dy = Math.sign(goalPos.y - cur.y);
        if (dx === 0 && dy === 0) break;
        cur = {x: Math.max(0, Math.min(49, cur.x + dx)), y: Math.max(0, Math.min(49, cur.y + dy)), roomName: cur.roomName};
        pathArr.push(new RoomPosition(cur.x, cur.y, cur.roomName));
        if (Math.max(Math.abs(cur.x - goalPos.x), Math.abs(cur.y - goalPos.y)) <= range) break;
    }
    if (!pathArr.length) pathArr.push(new RoomPosition(origin.x, origin.y, origin.roomName));
    return {incomplete: false, path: pathArr, ops: 10, cost: 5};
}
function mockRequire(name) {
    if (name === 'tools.profiler') return {registerFN: (fn) => fn};
    if (name === 'pathState') return {DEFAULT_MAXOPS: 2000, MAZE_MAXOPS: 12000, STATE_REPATH: 2, notePath: () => {}, pathFlagOn: () => false};
    if (name === 'pathUtils') return {
        ...realPathUtils,
        normalizePos(obj) {
            if (!obj) return null;
            const p = obj.pos || obj;
            if (!p || typeof p.x !== 'number' || typeof p.y !== 'number') return null;
            return {x: p.x, y: p.y, roomName: p.roomName || obj.roomName || 'W3N1'};
        },
        clearTrailerTowState: () => {},
        tryPullSwapThrough: () => false,
        isPullSwapBlocker: () => false,
        isImmobileBlocker: () => false,
        isParkedWorkTile: () => false,
        getShibMove: (creep) => creep._shibState || null,
        setShibMove: (creep, state) => { creep._shibState = state; return state; },
        ensureShibMove: (creep) => creep._shibState || (creep._shibState = {}),
        clearShibMove: (creep) => { delete creep._shibState; },
        roomNeedsMazeOps: () => false,
        getMoveWeight: (creep, options) => { calls.weight++; options.weight = 7; options._moveWeight = 7; },
        inRangeSameRoom(a, b, range) {
            if (!a || !b || a.roomName !== b.roomName) return false;
            const r = range == null ? 1 : range;
            return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= r;
        }
    };
    if (name === 'pathTow') return {requestTow: () => false, needsTow: () => false};
    if (name === 'pathRoute') return {
        findRoute(from, to) {
            calls.findRoute++;
            if (routeOverride) return routeOverride.slice();
            if (from === 'W1N1' && to === 'W3N1') return ['W1N1', 'W2N1', 'W3N1'];
            if (from === 'W2N1' && to === 'W3N1') return ['W2N1', 'W3N1'];
            return [from, to];
        },
        findSectorCenterRoute: () => null,
        greedyExitRooms: (from, to) => [from, to],
        deleteRoute: () => {},
        estimateClaimRouteTicks: (hops) => hops * 50,
        exitHopTarget(roomName) {
            calls.exitHopTarget++;
            if (exitHopNull) return null;
            const pos = new RoomPosition(49, 25, roomName);
            return {pos, goals: [{pos, range: 0}], exitDir: 3};
        },
        onExitToward(origin, dir) { return (origin.x === 49 && dir === 3) || (origin.x === 0 && dir === 5) || (origin.y === 49 && dir === 6) || (origin.y === 0 && dir === 2); },
        attachStagingAvoid: () => {},
        attachRemoteDenialAvoid: () => {},
        filterAvoidedRooms: (rooms) => rooms,
        applySameRoomDetour: (origin, target, result) => result,
        allowSameRoomDetour: () => false,
        sameRoomDetourRooms: () => [],
        sameRoomSearchNeedsDetour: () => false,
        SAME_ROOM_DETOUR_OPS: 4000,
        considerPortalShortcut: () => { calls.portal++; return null; }
    };
    if (name === 'pathFormation') return {
        isSquadCreep: () => false,
        wouldEnterDest: () => false,
        posAfterMove: (pos, dir) => stepPos(pos, dir),
        stepInlandOffExit(creep) {
            if (creep.pos.x === 49) { creep.pos = new RoomPosition(48, creep.pos.y, creep.pos.roomName); return true; }
            if (creep.pos.x === 0) { creep.pos = new RoomPosition(1, creep.pos.y, creep.pos.roomName); return true; }
            return false;
        },
        onExitTile: (pos) => pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49
    };
    if (name === 'pathPathCache') return {
        getPath: () => null,
        cachePath: () => {},
        serializePath(pos, pathArr) {
            if (!pathArr || !pathArr.length) return '';
            return pathArr.map((p, i) => dirTo(i === 0 ? pos : pathArr[i - 1], p)).join('');
        }
    };
    if (name === 'pathMatrix') return {
        getMatrix: () => { calls.getMatrix++; return {}; },
        skAdviseStep: () => null,
        skStepOut: () => {},
        roomIsSkName: () => false
    };
    if (name === 'pathTraffic') return {
        creepWinsTraffic: () => false,
        findOccupyingCreep: () => null,
        findYieldDirection: () => 0,
        yieldOccupant: () => false,
        isBumperCandidate: () => false,
        isHomeRoomYieldingSquad: () => false,
        isIdleWaiting: () => false,
        markMoveBlocked: (creep) => { creep.memory.moveBlocked = Game.time; },
        tryTrafficSwap: () => false,
        tryIdleSwap: () => false,
        tryStepAround: () => false,
        occupantIsLeaving: () => false,
        occupantWantsPos: () => false,
        vacatePos: () => false,
        isVacateProtected: () => false,
        workAnchor: () => null
    };
    if (name === 'pathField') return {tryFieldEcon: () => false};
    throw new Error('unexpected require: ' + name);
}
const sandbox = {
    module: {exports: {}}, exports: {}, require: mockRequire, console,
    Game, Memory: {}, INTEL: {}, RoomPosition, Creep,
    // Screeps constants are filled in by the screeps-globals preload
    // (it patches vm.createContext) when the context is created below.
    MY_USERNAME: 'me', COMBAT_ROLES: [], FRIENDLIES: [], FRIENDLIES_SET: new Set(), ICONS: {},
    log: {d: () => {}, a: () => {}}, roomLink: (r) => r,
    pfSearch, setTimeout, clearTimeout
};
sandbox.global = sandbox;
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
checkTrue('sandbox has the full Screeps constants',
    sandbox.MOVE === 'move' && sandbox.ERR_NOT_IN_RANGE === -9 && sandbox.TERRAIN_MASK_SWAMP === 2 && sandbox.RIGHT === 3);
const code = fs.readFileSync(path.join(__dirname, '../default/modules/pathFinder/pathMove.js'), 'utf8');
vm.runInContext(code, sandbox, {filename: 'pathMove.js'});
const mod = sandbox.module.exports;
checkTrue('module loads shibMove', typeof mod.shibMove === 'function');
{
    // The stub must expose every real pathUtils export (including
    // mazeOpsCapForSearch), so exports added later are never missing.
    const stubUtils = mockRequire('pathUtils');
    check('pathUtils stub uses the real mazeOpsCapForSearch',
        stubUtils.mazeOpsCapForSearch === realPathUtils.mazeOpsCapForSearch, true);
    check('pathUtils stub exposes mazeOpsCapForSearch as a function',
        typeof stubUtils.mazeOpsCapForSearch, 'function');
    check('pathUtils stub uses the real HOP_MAXOPS and ECON_MAZE_MAXOPS',
        stubUtils.HOP_MAXOPS === realPathUtils.HOP_MAXOPS
            && stubUtils.ECON_MAZE_MAXOPS === realPathUtils.ECON_MAZE_MAXOPS, true);
    const missingExports = Object.keys(realPathUtils).filter((k) => !(k in stubUtils));
    check('pathUtils stub has every real export', missingExports.join(','), '');
}

function scenarioMain() {
    const creep = new Creep('haulerA', 40, 25, 'W1N1');
    Game.creeps[creep.name] = creep;
    const target = new RoomPosition(25, 25, 'W3N1');
    Game.time = 100;
    mod.shibMove(creep, target, {range: 1});
    checkTrue('A first tick moves', creep._moves.length >= 1);
    const w1 = calls.weight, f1 = calls.findRoute, e1 = calls.exitHopTarget, p1 = calls.portal;
    checkTrue('A first tick weight', w1 >= 1);
    checkTrue('A first tick findRoute', f1 >= 1);
    Game.time = 101;
    const opts2 = {range: 1};
    const beforeMoves = creep._moves.length;
    let threw = false;
    try { mod.shibMove(creep, target, opts2); } catch (e) { threw = true; console.log('A second tick threw', e); }
    check('A second tick no throw', threw, false);
    check('A second tick skips weight', calls.weight, w1);
    check('A second tick skips findRoute', calls.findRoute, f1);
    check('A second tick skips exitHop', calls.exitHopTarget, e1);
    check('A second tick skips portal', calls.portal, p1);
    check('A second tick preserves weight option', opts2.weight, 7);
    checkTrue('A second tick preserves claimRoute', Array.isArray(opts2.claimRoute) && opts2.claimRoute[0] === 'W1N1');
    checkTrue('A second tick still moves', creep._moves.length > beforeMoves);
    creep.pos = new RoomPosition(0, 25, 'W2N1'); creep.room = {name: 'W2N1'};
    if (creep._shibState) { creep._shibState.pathPosTime = 0; if (!creep._shibState.path) creep._shibState.path = '3'; }
    Game.time = 102;
    const w2 = calls.weight;
    mod.shibMove(creep, target, {range: 1});
    checkTrue('A room change recomputes weight', calls.weight > w2);
    const target2 = new RoomPosition(10, 10, 'W3N1');
    const w3 = calls.weight;
    Game.time = 103;
    if (creep._shibState && !creep._shibState.path) creep._shibState.path = '3';
    if (creep._shibState) creep._shibState.pathPosTime = 0;
    mod.shibMove(creep, target2, {range: 1});
    checkTrue('A dest change recomputes weight', calls.weight > w3);
    const w4 = calls.weight;
    Game.time = 104;
    if (creep._shibState) { creep._shibState.path = '333'; creep._shibState.pathPosTime = 2; }
    mod.shibMove(creep, target2, {range: 1});
    checkTrue('A stuck recomputes weight', calls.weight > w4);
}
function scenarioExit() {
    const creep = new Creep('haulerB', 48, 25, 'W1N1');
    Game.creeps[creep.name] = creep;
    const target = new RoomPosition(25, 25, 'W3N1');
    Game.time = 200;
    mod.shibMove(creep, target, {range: 1});
    check('B at exit', creep.pos.x, 49);
    const movesBefore = creep._moves.length;
    Game.time = 201;
    let threw = false;
    try { mod.shibMove(creep, target, {range: 1}); } catch (e) { threw = true; console.log('B threw', e); }
    check('B exit tick no throw', threw, false);
    checkTrue('B exit tick steps across', creep._moves.length > movesBefore && creep._moves[creep._moves.length - 1] === 3);
    check('B entered next room', creep.pos.roomName, 'W2N1');
}
function scenarioPlainHeading() {
    exitHopNull = true; routeOverride = ['W1N1', 'W3N1'];
    const creep = new Creep('haulerC', 40, 25, 'W1N1');
    Game.creeps[creep.name] = creep;
    const heading = {pos: {x: 25, y: 25}};
    Game.time = 300;
    let threw = false;
    try { mod.shibMove(creep, heading, {range: 1}); } catch (e) { threw = true; console.log('C1 threw', e); }
    check('C first tick no throw', threw, false);
    const w = calls.weight;
    Game.time = 301;
    const opts = {range: 1};
    threw = false;
    try { mod.shibMove(creep, heading, opts); } catch (e) { threw = true; console.log('C2 threw', e); }
    check('C second tick no throw (regression: RoomPosition with undefined room)', threw, false);
    check('C second tick skips weight', calls.weight, w);
    check('C second tick preserves weight', opts.weight, 7);
    exitHopNull = false; routeOverride = null;
}
try { scenarioMain(); } catch (e) { failures++; console.log('FAIL scenarioMain threw', e); }
try { scenarioExit(); } catch (e) { failures++; console.log('FAIL scenarioExit threw', e); }
try { scenarioPlainHeading(); } catch (e) { failures++; console.log('FAIL scenarioPlainHeading threw', e); }
console.log(failures ? ('FAILURES ' + failures) : 'ALL PASS');
process.exit(failures ? 1 : 0);
