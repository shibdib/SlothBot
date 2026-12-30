'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

let failures = 0;
function assert(cond, msg) {
    if (cond) {
        console.log('PASS ' + msg);
    } else {
        failures++;
        console.error('FAIL ' + msg);
    }
}

class FakeRoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    isNearTo(other) {
        const o = other && other.pos ? other.pos : other;
        if (!o) return false;
        return o.roomName === this.roomName && Math.max(Math.abs(o.x - this.x), Math.abs(o.y - this.y)) <= 1;
    }
    isEqualTo(other) {
        const o = other && other.pos ? other.pos : other;
        return !!o && o.x === this.x && o.y === this.y && o.roomName === this.roomName;
    }
    getRangeTo(other) {
        const o = other && other.pos ? other.pos : other;
        if (!o) return 999;
        return Math.max(Math.abs(o.x - this.x), Math.abs(o.y - this.y));
    }
    getDirectionTo(other) {
        const o = other && other.pos ? other.pos : other;
        if (!o) return null;
        const dx = Math.sign(o.x - this.x);
        const dy = Math.sign(o.y - this.y);
        const map = {'0,-1': 1, '1,-1': 2, '1,0': 3, '1,1': 4, '0,1': 5, '-1,1': 6, '-1,0': 7, '-1,-1': 8};
        const d = map[dx + ',' + dy];
        return d === undefined ? null : d;
    }
    isAtEdge() {
        return this.x === 0 || this.x === 49 || this.y === 0 || this.y === 49;
    }
    checkForBarrierStructure() { return null; }
    findInRange() { return []; }
    findClosestByRange() { return null; }
    lookFor() { return []; }
    getAdjacentPositions() { return []; }
}
function FakeCreep() {}

function toArray(list) {
    if (!list) return [];
    if (Array.isArray(list)) return list;
    return Object.keys(list).map(function (k) { return list[k]; });
}
const lodashStub = {
    forEach: function (list, fn) { toArray(list).forEach(fn); },
    filter: function (list, fn) { return toArray(list).filter(fn || Boolean); },
    map: function (list, fn) { return toArray(list).map(fn); },
    some: function (list, fn) { return toArray(list).some(fn || Boolean); },
    any: function (list, fn) { return toArray(list).some(fn || Boolean); },
    contains: function (list, v) { return toArray(list).indexOf(v) !== -1; },
    includes: function (list, v) { return toArray(list).indexOf(v) !== -1; },
    find: function (list, fn) { return toArray(list).find(fn); },
    sum: function (list, fn) { return toArray(list).reduce(function (a, b) { return a + (fn ? fn(b) : b); }, 0); },
    size: function (list) { return list ? toArray(list).length : 0; },
    min: function (list) { const a = toArray(list); return a.length ? Math.min.apply(null, a) : undefined; },
    max: function (list, fn) {
        const a = toArray(list);
        if (!a.length) return undefined;
        let best = a[0];
        for (let i = 1; i < a.length; i++) {
            const av = fn ? fn(a[i]) : a[i];
            const bv = fn ? fn(best) : best;
            if (av > bv) best = a[i];
        }
        return best;
    },
    cloneDeep: function (v) { return v; },
    assign: function (t) { return Object.assign.apply(null, arguments); },
    extend: function (t) { return Object.assign.apply(null, arguments); },
    keys: function (o) { return Object.keys(o || {}); },
    values: function (o) { return Object.values(o || {}); },
};

function noop() { return undefined; }
function stubModule(overrides) {
    const target = Object.assign({}, overrides || {});
    return new Proxy(target, {
        get: function (t, prop) {
            if (prop === Symbol.toPrimitive) return function () { return ''; };
            if (prop in t) return t[prop];
            return noop;
        },
        has: function () { return true; },
    });
}

const counters = {getMoveWeight: 0, findRoute: 0, considerPortalShortcut: 0, exitHopTarget: 0, pfSearch: 0};
const captured = {registered: null};

function normalizePos(p) {
    if (!p) return null;
    const src = p.pos && typeof p.pos.x === 'number' ? p.pos : p;
    if (typeof src.x !== 'number' || typeof src.y !== 'number') return null;
    return new FakeRoomPosition(src.x, src.y, src.roomName || src.room || 'W1N1');
}
function inRangeSameRoom(a, b, range) {
    const pa = a && a.pos ? a.pos : a;
    const pb = b && b.pos ? b.pos : b;
    if (!pa || !pb) return false;
    return pa.roomName === pb.roomName && Math.max(Math.abs(pa.x - pb.x), Math.abs(pa.y - pb.y)) <= (range || 0);
}
function onExitTile(p) {
    const q = p && p.pos ? p.pos : p;
    return !!q && (q.x === 0 || q.x === 49 || q.y === 0 || q.y === 49);
}
function posAfterMove(pos, dir) {
    const offsets = {1: [0, -1], 2: [1, -1], 3: [1, 0], 4: [1, 1], 5: [0, 1], 6: [-1, 1], 7: [-1, 0], 8: [-1, -1]};
    const o = offsets[dir];
    if (!o) return null;
    const p = pos && pos.pos ? pos.pos : pos;
    return new FakeRoomPosition(p.x + o[0], p.y + o[1], p.roomName);
}

function makeRequire() {
    const profilerStub = stubModule({
        registerFN: function (fn) { return fn; },
        registerObject: function (obj) { captured.registered = obj; },
        registerClass: function () {},
    });
    const modules = {
        'tools.profiler': profilerStub,
        'profiler': profilerStub,
        'pathState': stubModule({
            DEFAULT_MAXOPS: 10000,
            MAZE_MAXOPS: 20000,
            STATE_REPATH: 2,
            notePath: function () {},
            pathFlagOn: function () { return false; },
        }),
        'pathUtils': stubModule({
            normalizePos: normalizePos,
            clearTrailerTowState: noop,
            tryPullSwapThrough: function () { return false; },
            isPullSwapBlocker: function () { return false; },
            isImmobileBlocker: function () { return false; },
            isParkedWorkTile: function () { return false; },
            getShibMove: function (creep) { return creep._testPathState || null; },
            setShibMove: function (creep, state) { creep._testPathState = state || {}; return creep._testPathState; },
            ensureShibMove: function (creep) { if (!creep._testPathState) creep._testPathState = {}; return creep._testPathState; },
            clearShibMove: function (creep) { creep._testPathState = null; },
            roomNeedsMazeOps: function () { return false; },
            getMoveWeight: function (creep, options) {
                counters.getMoveWeight++;
                if (options) { options.weight = 1; options.moveWeight = 1; }
                return 1;
            },
            inRangeSameRoom: inRangeSameRoom,
        }),
        'pathTow': stubModule({
            needsTow: function () { return false; },
            requestTow: function () { return false; },
        }),
        'pathRoute': stubModule({
            findRoute: function () { counters.findRoute++; return null; },
            findSectorCenterRoute: function () { counters.findRoute++; return null; },
            greedyExitRooms: function () { return null; },
            deleteRoute: noop,
            estimateClaimRouteTicks: function () { return 0; },
            exitHopTarget: function () { counters.exitHopTarget++; return null; },
            onExitToward: function () { return false; },
            attachStagingAvoid: noop,
            attachRemoteDenialAvoid: noop,
            filterAvoidedRooms: function (rooms) { return rooms; },
            applySameRoomDetour: function (origin, target, result) { return result; },
            allowSameRoomDetour: function () { return false; },
            sameRoomDetourRooms: function () { return null; },
            sameRoomSearchNeedsDetour: function () { return false; },
            SAME_ROOM_DETOUR_OPS: 2000,
            considerPortalShortcut: function () { counters.considerPortalShortcut++; return null; },
        }),
        'pathFormation': stubModule({
            isSquadCreep: function () { return false; },
            wouldEnterDest: function () { return false; },
            posAfterMove: posAfterMove,
            stepInlandOffExit: function () { return false; },
            onExitTile: onExitTile,
        }),
        'pathPathCache': stubModule({
            getPath: function () { return null; },
            cachePath: noop,
            serializePath: function (p) { return (!p || !p.length) ? [] : ['7']; },
        }),
        'pathTraffic': stubModule({
            findOccupyingCreep: function () { return null; },
            tryStepAround: function () { return false; },
            tryTrafficSwap: function () { return false; },
            tryIdleSwap: function () { return false; },
            isHomeRoomYieldingSquad: function () { return false; },
            isIdleWaiting: function () { return false; },
            markMoveBlocked: noop,
            occupantIsLeaving: function () { return false; },
            occupantWantsPos: function () { return false; },
            vacatePos: function () { return false; },
            isVacateProtected: function () { return false; },
            workAnchor: function () { return null; },
            creepWinsTraffic: function () { return false; },
            findYieldDirection: function () { return null; },
            yieldOccupant: function () { return false; },
            isBumperCandidate: function () { return false; },
        }),
        'pathField': stubModule({
            tryFieldEcon: function () { return false; },
        }),
    };
    return function (name) {
        if (modules[name]) return modules[name];
        const base = String(name).replace(/\\/g, '/').split('/').pop();
        if (modules[base]) return modules[base];
        return stubModule({});
    };
}

const Game = {
    time: 1001,
    creeps: {},
    rooms: {},
    map: {
        getRoomLinearDistance: function () { return 1; },
        findRoute: function () { return null; },
        isRoomAvailable: function () { return true; },
    },
    cpu: {getUsed: function () { return 0; }, limit: 20, bucket: 10000},
};
const Memory = {};

// Greedy straight-line search shared by PathFinder.search and the pfSearch global.
function searchStub(origin, goals) {
    counters.pfSearch++;
    const goal = Array.isArray(goals) ? goals[0] : goals;
    const targetPos = goal && goal.pos ? goal.pos : goal;
    const range = (goal && goal.range != null) ? goal.range : 1;
    const steps = [];
    let cx = origin.x;
    let cy = origin.y;
    while (Math.max(Math.abs(cx - targetPos.x), Math.abs(cy - targetPos.y)) > range && steps.length < 50) {
        cx += Math.sign(targetPos.x - cx);
        cy += Math.sign(targetPos.y - cy);
        steps.push(new FakeRoomPosition(cx, cy, origin.roomName));
    }
    return {path: steps, incomplete: false, ops: steps.length * 2, cost: steps.length};
}

function loadApi() {
    const candidates = [
        path.join(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js'),
        path.join(process.cwd(), 'default', 'modules', 'pathFinder', 'pathMove.js'),
    ];
    let file = null;
    for (let i = 0; i < candidates.length; i++) {
        if (fs.existsSync(candidates[i])) { file = candidates[i]; break; }
    }
    assert(!!file, 'pathMove.js found at default/modules/pathFinder/pathMove.js');
    if (!file) return null;
    const code = fs.readFileSync(file, 'utf8');
    const mod = {exports: {}};
    const sandbox = {
        module: mod,
        exports: mod.exports,
        require: makeRequire(),
        console: console,
        Game: Game,
        Memory: Memory,
        RoomPosition: FakeRoomPosition,
        Creep: FakeCreep,
        PathFinder: {
            search: searchStub,
        },
        pfSearch: searchStub,
        INTEL: {},
        FRIENDLIES: [],
        FRIENDLIES_SET: new Set(),
        MY_ROOMS: [],
        OK: 0,
        ERR_NOT_FOUND: -5,
        ERR_TIRED: -11,
        ERR_BUSY: -4,
        ERR_INVALID_TARGET: -7,
        MOVE: 'move',
        WORK: 'work',
        CARRY: 'carry',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        HEAL: 'heal',
        CLAIM: 'claim',
        TOUGH: 'tough',
        TOP: 1, TOP_RIGHT: 2, RIGHT: 3, BOTTOM_RIGHT: 4, BOTTOM: 5, BOTTOM_LEFT: 6, LEFT: 7, TOP_LEFT: 8,
        TERRAIN_MASK_WALL: 1,
        TERRAIN_MASK_SWAMP: 2,
        _: lodashStub,
        setTimeout: setTimeout,
        clearTimeout: clearTimeout,
        setInterval: setInterval,
        clearInterval: clearInterval,
    };
    sandbox.global = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(code, sandbox, {filename: file});
    let api = mod.exports;
    if (typeof api === 'function') api = {shibMove: api};
    if (!api || typeof api.shibMove !== 'function') {
        if (captured.registered && typeof captured.registered.shibMove === 'function') {
            api = captured.registered;
        } else if (typeof sandbox.shibMove === 'function') {
            api = {shibMove: sandbox.shibMove};
        } else if (api && api.default && typeof api.default.shibMove === 'function') {
            api = api.default;
        }
    }
    return api;
}

const api = loadApi();
assert(!!api && typeof (api && api.shibMove) === 'function', 'pathMove exports shibMove');
if (!api || typeof api.shibMove !== 'function') {
    console.error('pathMove exports: ' + JSON.stringify(api ? Object.keys(api) : api));
    process.exitCode = 1;
} else {
    const shibMove = api.shibMove;
    const creep = {
        name: 'fastpath1',
        id: 'creep1',
        pos: new FakeRoomPosition(10, 10, 'W1N1'),
        room: {name: 'W1N1', portals: [], controller: null},
        memory: {},
        fatigue: 0,
        spawning: false,
        moveCalls: [],
        move: function (dir) { this.moveCalls.push(dir); return 0; },
        getActiveBodyparts: function () { return 1; },
        hasActiveBodyparts: function () { return true; },
        idleFor: function () {},
    };
    Game.creeps[creep.name] = creep;
    const originalPathState = {
        path: ['3', '3', '3', '3'],
        pathPosTime: 0,
        target: {x: 20, y: 20, roomName: 'W1N1'},
        targetRoom: 'W1N1',
        pathOptions: {range: 1},
        route: ['W1N1'],
    };
    creep._testPathState = originalPathState;

    const baseWeight = counters.getMoveWeight;
    const baseRoute = counters.findRoute;
    const basePortal = counters.considerPortalShortcut;
    const basePf = counters.pfSearch;

    Game.time = 1001;
    const heading = new FakeRoomPosition(20, 20, 'W1N1');
    const r1 = shibMove(creep, heading, {range: 1});
    assert(r1 === true, 'unchanged tick 1 returns true (move issued)');
    assert(creep.moveCalls.length === 1 && creep.moveCalls[0] === 3, 'unchanged tick 1 creep.move called with next direction 3, got ' + JSON.stringify(creep.moveCalls));
    assert(counters.getMoveWeight === baseWeight, 'unchanged tick 1 does not call getMoveWeight');
    assert(counters.findRoute === baseRoute, 'unchanged tick 1 does not call findRoute/applyLongDistanceHop');
    assert(counters.considerPortalShortcut === basePortal, 'unchanged tick 1 does not call considerPortalShortcut/applyPortalShortcut');
    assert(counters.pfSearch === basePf, 'unchanged tick 1 does not run PathFinder.search');

    creep.pos = new FakeRoomPosition(11, 10, 'W1N1');
    Game.time = 1002;
    const r2 = shibMove(creep, new FakeRoomPosition(20, 20, 'W1N1'), {range: 1});
    assert(r2 === true, 'unchanged tick 2 returns true (move issued)');
    assert(creep.moveCalls.length === 2 && creep.moveCalls[1] === 3, 'unchanged tick 2 creep.move called with next direction 3, got ' + JSON.stringify(creep.moveCalls));
    assert(counters.getMoveWeight === baseWeight, 'unchanged tick 2 does not call getMoveWeight');
    assert(counters.findRoute === baseRoute, 'unchanged tick 2 does not call findRoute/applyLongDistanceHop');
    assert(counters.considerPortalShortcut === basePortal, 'unchanged tick 2 does not call considerPortalShortcut/applyPortalShortcut');
    assert(counters.pfSearch === basePf, 'unchanged tick 2 does not run PathFinder.search');

    creep.pos = new FakeRoomPosition(12, 10, 'W1N1');
    Game.time = 1003;
    const beforeWeight = counters.getMoveWeight;
    const beforePf = counters.pfSearch;
    shibMove(creep, new FakeRoomPosition(5, 10, 'W1N1'), {range: 1});
    assert(counters.getMoveWeight > beforeWeight, 'target-change tick bypasses fast path (getMoveWeight called)');
    assert(counters.pfSearch > beforePf, 'target-change tick repaths via pfSearch');
}

process.exitCode = failures ? 1 : 0;
if (failures) console.error(failures + ' failure(s)');
