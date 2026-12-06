/*
 * Node checks for the generic path counters (notePath) and counter plumbing.
 * No Screeps VM.
 * Run: node test/path-counters-harness.js
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..');
const PATH_STATE = path.join(ROOT, 'default/modules/pathFinder/pathState.js');
const PATH_MOVE = path.join(ROOT, 'default/modules/pathFinder/pathMove.js');
const CPU_WATCH = path.join(ROOT, 'default/modules/module.cpuWatch.js');
const GRAFANA = path.join(ROOT, 'default/modules/module.grafana.js');

global.Game = {time: 100};

function loadModule(file) {
    const module = {exports: {}};
    const src = fs.readFileSync(file, 'utf8');
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: file}
    );
    wrapper(module.exports, require, module, file, path.dirname(file));
    return module.exports;
}

let failed = 0;
function check(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failed++;
        console.error('FAIL ' + msg);
    }
}

const pathState = loadModule(PATH_STATE);
const notePath = pathState.notePath;
const PATH_TICKS = pathState.PATH_TICKS;

notePath('cacheHits');
notePath('cacheHits');
check(PATH_TICKS.cacheHits === 2, 'notePath counts repeated calls on the same tick, got ' + PATH_TICKS.cacheHits);

notePath('brandNewCounter', 5);
check(PATH_TICKS.brandNewCounter === 5, 'an unknown field is created and n is honored, got ' + PATH_TICKS.brandNewCounter);

global.Game.time = 101;
notePath('cacheMisses');
check(PATH_TICKS.cacheHits === 0, 'a new tick resets cacheHits, got ' + PATH_TICKS.cacheHits);
check(PATH_TICKS.brandNewCounter === 0, 'a new tick resets unknown counters, got ' + PATH_TICKS.brandNewCounter);
check(PATH_TICKS.cacheMisses === 1, 'the new tick counts the first call, got ' + PATH_TICKS.cacheMisses);

const pathMoveSrc = fs.readFileSync(PATH_MOVE, 'utf8');
check(pathMoveSrc.includes("notePath('cacheLookupSkipped')"), 'pathMove.js counts skipped cache lookups');
check(pathMoveSrc.includes('if (options.ignoreCreeps) cached = getPath('),
    'pathMove.js only looks up the cache when ignoreCreeps is set');

const PATH_MATRIX = path.join(ROOT, 'default/modules/pathFinder/pathMatrix.js');
const pathMatrixSrc = fs.readFileSync(PATH_MATRIX, 'utf8');
check(pathMatrixSrc.includes("notePath('matrixBuilds')"), 'pathMatrix.js counts live matrix builds');
check(pathMatrixSrc.includes("notePath('matrixReuses')"), 'pathMatrix.js counts live matrix reuses');
check(pathMoveSrc.includes("notePath('forcedRepaths')"), 'pathMove.js counts forced repaths');
check(pathMoveSrc.includes("notePath('repathBackoffSkips')"), 'pathMove.js counts backoff skips');

const cpuWatchSrc = fs.readFileSync(CPU_WATCH, 'utf8');
check(cpuWatchSrc.includes('extra: extra ? extraCounts(extra)'), 'cpuWatch snapshot exposes extra counters');
check(cpuWatchSrc.includes('matrixBuilds: extra ? extra.matrixBuilds : 0'), 'cpuWatch snapshot exposes matrixBuilds');
check(cpuWatchSrc.includes('forcedRepaths: extra ? extra.forcedRepaths : 0'), 'cpuWatch snapshot exposes forcedRepaths');

const grafanaSrc = fs.readFileSync(GRAFANA, 'utf8');
check(grafanaSrc.includes('p.x[k] = (p.x[k] || 0)'), 'grafana accumulates extra counters');
check(grafanaSrc.includes('out[k] = avg(p.x[k])'), 'grafana emits extra counters as averages');
check(grafanaSrc.includes('matrixBuilds: avg(p.matrixBuilds)'), 'grafana emits matrixBuilds');
check(grafanaSrc.includes('repathBackoffSkips: avg(p.repathBackoffSkips)'), 'grafana emits repathBackoffSkips');

// ---------------------------------------------------------------------------
// Behavioral checks for pathMove.js: pathPosTime once-per-tick and the
// same-tick shibMove double-call guard. Driven through the real module with
// stubbed dependencies; source-text checks above are extras only.
// ---------------------------------------------------------------------------

const TOP_CONST = 1;
const RIGHT_CONST = 3;
const DIR_STEP = {1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1]};

function PosStub(x, y, roomName) {
    this.x = x;
    this.y = y;
    this.roomName = roomName;
}
PosStub.prototype.isNearTo = function (o) {
    return Math.max(Math.abs(this.x - o.x), Math.abs(this.y - o.y)) <= 1;
};
PosStub.prototype.checkForBarrierStructure = function () {
    return null;
};
PosStub.prototype.getDirectionTo = function (o) {
    const dx = Math.sign(o.x - this.x);
    const dy = Math.sign(o.y - this.y);
    for (const d of Object.keys(DIR_STEP)) {
        if (DIR_STEP[d][0] === dx && DIR_STEP[d][1] === dy) return +d;
    }
    return 0;
};

const moveStubs = {
    'tools.profiler': {
        registerFN: (fn) => fn,
        registerClass() {},
    },
    pathState: pathState,
    pathUtils: {
        normalizePos: (p) => (p && p.pos ? p.pos : p),
        clearTrailerTowState() {},
        tryPullSwapThrough: () => false,
        isPullSwapBlocker: () => false,
        isImmobileBlocker: () => false,
        isParkedWorkTile: () => false,
        getShibMove: (c) => c._shib,
        setShibMove: (c, s) => { c._shib = s; return s; },
        ensureShibMove: (c) => { if (!c._shib) c._shib = {}; return c._shib; },
        clearShibMove: (c) => { c._shib = undefined; },
        roomNeedsMazeOps: () => false,
        getMoveWeight: () => ({}),
        inRangeSameRoom: (a, b, r) => {
            if (!a || !b || a.roomName !== b.roomName) return false;
            return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (r == null ? 1 : r);
        },
    },
    pathTow: {requestTow: () => false, needsTow: () => false},
    pathRoute: {
        findRoute: () => [],
        findSectorCenterRoute: () => [],
        greedyExitRooms: () => [],
        deleteRoute() {},
        estimateClaimRouteTicks: () => 0,
        exitHopTarget: () => null,
        onExitToward: () => false,
        attachStagingAvoid() {},
        attachRemoteDenialAvoid() {},
        filterAvoidedRooms: (r) => r,
        applySameRoomDetour: (o, t, r) => r,
        allowSameRoomDetour: () => false,
        sameRoomDetourRooms: () => [],
        sameRoomSearchNeedsDetour: () => false,
        SAME_ROOM_DETOUR_OPS: 4000,
        considerPortalShortcut: () => null,
    },
    pathFormation: {
        isSquadCreep: () => false,
        wouldEnterDest: () => false,
        posAfterMove: () => null,
        stepInlandOffExit: () => false,
        onExitTile: () => false,
    },
    pathMatrix: {
        getMatrix: () => null,
        skAdviseStep: () => null,
        skStepOut() {},
        roomIsSkName: () => false,
    },
    pathTraffic: {
        creepWinsTraffic: () => false,
        findOccupyingCreep: () => null,
        findYieldDirection: () => null,
        yieldOccupant() {},
        isBumperCandidate: () => false,
        isHomeRoomYieldingSquad: () => false,
        isIdleWaiting: () => false,
        markMoveBlocked(c) { if (c && c.memory) c.memory.moveBlocked = Game.time; },
        tryTrafficSwap: () => false,
        tryIdleSwap: () => false,
        tryStepAround: () => false,
        occupantIsLeaving: () => false,
        occupantWantsPos: () => false,
        vacatePos: () => false,
        isVacateProtected: () => false,
        workAnchor: () => null,
    },
    pathPathCache: {
        getPath: () => undefined,
        cachePath() {},
        serializePath: () => [],
    },
    'pathField': {tryFieldEcon: () => false},
    'pathCapacity': {},
};

function loadMoveModule() {
    const module = {exports: {}};
    const src = fs.readFileSync(PATH_MOVE, 'utf8');
    const sandboxRequire = (name) => {
        if (Object.prototype.hasOwnProperty.call(moveStubs, name)) return moveStubs[name];
        if (name === 'dojoDebug') return {dbg() {}};
        throw new Error('unstubbed module ' + name);
    };
    const wrapper = vm.runInThisContext(
        '(function (exports, require, module, __filename, __dirname) {\n' + src + '\n})',
        {filename: PATH_MOVE}
    );
    wrapper(module.exports, sandboxRequire, module, PATH_MOVE, path.dirname(PATH_MOVE));
    return module.exports;
}

global.Creep = function Creep() {};
global.RoomPosition = PosStub;
// Screeps runtime globals used by pathMove.js when a search is needed.
global.pfSearch = function () { return {path: [], incomplete: true, ops: 0, cost: 0}; };
global.notePathFinderSearch = function () {};
global.MOVE = 'move';
global.CLAIM = 'claim';
global.ATTACK = 'attack';
global.WORK = 'work';
global.RANGED_ATTACK = 'ranged_attack';
global.OK = 0;
global.ERR_TIRED = -11;
global.ERR_BUSY = -4;
global.COMBAT_ROLES = ['attacker', 'defender', 'longbow'];
global.INTEL = {};
global.Game.map = {getRoomLinearDistance: () => 0};

const move = loadMoveModule();

function stubCreep(name, x, y, roomName) {
    const creep = {
        name: name,
        id: name,
        pos: new PosStub(x, y, roomName),
        room: {name: roomName, hostileCreeps: [], portals: []},
        memory: {role: 'hauler'},
        fatigue: 0,
        spawning: false,
        moves: [],
        move(dir) {
            this.moves.push(dir);
            return 0;
        },
        idleFor() {},
        hasActiveBodyparts() { return false; },
    };
    return creep;
}

function resetPathTicks(tick) {
    global.Game.time = tick;
    pathState.PATH_TICKS.tick = -1;
    for (const k in pathState.PATH_TICKS) if (k !== 'tick') pathState.PATH_TICKS[k] = 0;
}

// Owned path tile: pathPos is set to the creep's own tile, path has one step.
function pathedCreep(name, tile) {
    const c = stubCreep(name, tile.x, tile.y, 'W1N1');
    c._shib = {path: '3333', pathPos: undefined, pathPosTime: 0, target: {x: 40, y: 40, roomName: 'W1N1'}};
    return c;
}

// pathPosTime: two same-tile calls in one tick increment once, next tick increments again.
{
    resetPathTicks(500);
    const c = pathedCreep('pp1', {x: 10, y: 10});
    // Distant heading so executePath does not treat the creep as already in range.
    const far = new PosStub(40, 40, 'W1N1');
    c._shib.pathPos = '10.10.W1N1';
    c._shib.pathPosTime = 0;
    move.executePath(c, c._shib, {}, c.pos, far, far);
    const afterFirst = c._shib.pathPosTime;
    check(afterFirst === 1, 'first same-tile executePath bumps pathPosTime to 1, got ' + afterFirst);
    move.executePath(c, c._shib, {}, c.pos, far, far);
    check(c._shib.pathPosTime === afterFirst,
        'a second same-tile executePath in the same tick leaves pathPosTime unchanged, got ' + c._shib.pathPosTime);
    global.Game.time = 501;
    move.executePath(c, c._shib, {}, c.pos, far, far);
    check(c._shib.pathPosTime === afterFirst + 1,
        'the same tile on the next tick increments pathPosTime once, got ' + c._shib.pathPosTime);
}

// Double-call guard: second non-pathOnly shibMove in one tick returns true with no second move.
{
    resetPathTicks(600);
    const c = stubCreep('dc1', 10, 10, 'W1N1');
    const target = new PosStub(12, 10, 'W1N1');
    const before = pathState.PATH_TICKS.shibDoubleCalls || 0;
    // Use the stored-path fast path: a path with one step east, pathPos unset.
    c._shib = {path: String(RIGHT_CONST), target: {x: 12, y: 10, roomName: 'W1N1'}, targetRoom: 'W1N1',
        pathPos: undefined, pathPosTime: 0, pathOptions: {range: 1}};
    const first = move.shibMove(c, target, {range: 1});
    const movesAfterFirst = c.moves.length;
    check(first === true, 'first shibMove on a tick moves and returns true, got ' + first);
    check(movesAfterFirst === 1, 'first shibMove issues exactly one move(), got ' + movesAfterFirst);
    check(c._shibMovedTick === 600, 'a move-intent shibMove stamps _shibMovedTick, got ' + c._shibMovedTick);

    const second = move.shibMove(c, target, {range: 1});
    check(second === true, 'a second non-pathOnly shibMove in the same tick returns true, got ' + second);
    check(c.moves.length === movesAfterFirst, 'the second same-tick shibMove does not call move() again, moves=' + c.moves.length);
    check((pathState.PATH_TICKS.shibDoubleCalls || 0) === before + 1,
        'shibDoubleCalls increments by exactly one, got ' + (pathState.PATH_TICKS.shibDoubleCalls || 0));
}

// pathOnly calls neither set _shibMovedTick nor honor the early return.
{
    resetPathTicks(700);
    const c = stubCreep('po1', 10, 10, 'W1N1');
    c._shibMovedTick = 700;
    const target = new PosStub(12, 10, 'W1N1');
    const r = move.shibMove(c, target, {range: 1}, true);
    check(r !== true || c.moves.length === 0,
        'pathOnly does not take the same-tick double-call early return');
    check(c.moves.length === 0, 'pathOnly never issues move(), got ' + c.moves.length);
    const probe = stubCreep('po2', 10, 10, 'W1N1');
    move.shibMove(probe, target, {range: 1}, true);
    check(probe._shibMovedTick === undefined, 'pathOnly does not stamp _shibMovedTick');
}

// A fresh tick: the guard does not block the first move of the new tick.
{
    resetPathTicks(800);
    const c = stubCreep('nt1', 10, 10, 'W1N1');
    c._shibMovedTick = 799;
    c._shib = {path: String(RIGHT_CONST), target: {x: 12, y: 10, roomName: 'W1N1'}, targetRoom: 'W1N1',
        pathPos: undefined, pathPosTime: 0, pathOptions: {range: 1}};
    move.shibMove(c, new PosStub(12, 10, 'W1N1'), {range: 1});
    check(c.moves.length === 1, 'the first call of a new tick still moves, got ' + c.moves.length);
}

// executePath issues the move and stamps the tick so a second shibMove returns early.
{
    resetPathTicks(900);
    const c = pathedCreep('em1', {x: 10, y: 10});
    c._shib.pathPos = undefined;
    const far = new PosStub(40, 40, 'W1N1');
    const ok = move.executePath(c, c._shib, {}, c.pos, far, far);
    check(ok === true, 'executePath returns true after issuing a move, got ' + ok);
    check(c.moves.length === 1 && c.moves[0] === RIGHT_CONST,
        'executePath moves along the stored path step, moves=' + JSON.stringify(c.moves));
    check(c._shibMovedTick === 900, 'executePath stamps _shibMovedTick, got ' + c._shibMovedTick);
}

// No unresolved merge conflict markers may ship in source or tests.
{
    const MARKER = /^(<{7} |={7}$|>{7} )/m;
    const dirs = [path.join(ROOT, 'default'), path.join(ROOT, 'test')];
    const bad = [];
    const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, {withFileTypes: true})) {
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(p);
            else if (ent.name.endsWith('.js') && MARKER.test(fs.readFileSync(p, 'utf8'))) bad.push(p);
        }
    };
    for (const d of dirs) if (fs.existsSync(d)) walk(d);
    check(bad.length === 0, 'no merge conflict markers in default/ or test/: ' + bad.join(', '));
}

// Military creeps get the same one-move-per-tick guard: the first call moves,
// the second same-tick call returns early without a second move().
{
    resetPathTicks(1000);
    const c = stubCreep('ml1', 10, 10, 'W1N1');
    c.memory.military = true;
    c._shib = {path: String(RIGHT_CONST), target: {x: 12, y: 10, roomName: 'W1N1'}, targetRoom: 'W1N1',
        pathPos: undefined, pathPosTime: 0, pathOptions: {range: 1}};
    const target = new PosStub(12, 10, 'W1N1');
    const first = move.shibMove(c, target, {range: 1});
    check(first === true && c.moves.length === 1,
        'a military creep moves once on its first shibMove of the tick, got ' + c.moves.length);
    const second = move.shibMove(c, target, {range: 1});
    check(second === true && c.moves.length === 1,
        'a military creep does not issue a second move() in the same tick, moves=' + c.moves.length);
}

// Adjacent same-room target (shibPath early branch): the move stamps the tick,
// and a second same-tick shibMove returns early without another move().
{
    resetPathTicks(1100);
    const c = stubCreep('adj1', 10, 10, 'W1N1');
    const target = new PosStub(11, 10, 'W1N1');
    const first = move.shibMove(c, target, {range: 0});
    check(c.moves.length === 1 && c.moves[0] === RIGHT_CONST,
        'an adjacent target moves one step toward it, moves=' + JSON.stringify(c.moves));
    check(c._shibMovedTick === 1100, 'the adjacent move stamps _shibMovedTick, got ' + c._shibMovedTick);
    const second = move.shibMove(c, target, {range: 0});
    check(second === true && c.moves.length === 1,
        'a second same-tick adjacent shibMove issues no extra move(), moves=' + c.moves.length);
}

// Same-tick double call on a stored path tile: pathPosTime bumps at most once.
{
    resetPathTicks(1200);
    const c = stubCreep('pp2', 10, 10, 'W1N1');
    c._shib = {path: '3333', target: {x: 40, y: 40, roomName: 'W1N1'}, targetRoom: 'W1N1',
        pathPos: '10.10.W1N1', pathPosTime: 0, pathOptions: {range: 1}};
    const far = new PosStub(40, 40, 'W1N1');
    move.shibMove(c, far, {range: 1});
    const afterFirst = c._shib ? c._shib.pathPosTime : undefined;
    check(afterFirst === 1, 'first same-tile shibMove bumps pathPosTime to 1, got ' + afterFirst);
    move.shibMove(c, far, {range: 1});
    check(c._shib ? c._shib.pathPosTime === afterFirst : false,
        'a second same-tick shibMove does not bump pathPosTime again, got ' + (c._shib && c._shib.pathPosTime));
    check(c.moves.length === 1, 'a second same-tick shibMove does not move again, moves=' + c.moves.length);
}

// Silence the unused-constant lint for the top-direction constant kept for readability.
void TOP_CONST;

if (failed) {
    console.error(failed + ' failed');
    process.exit(1);
}
console.log('path-counters-harness ok');
