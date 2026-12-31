'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PATH_MOVE_FILE = path.resolve(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js');

function assert(cond, msg) {
    if (!cond) throw new Error('FAIL: ' + msg);
}

function toArray(list) {
    if (!list) return [];
    if (Array.isArray(list)) return list;
    return Object.keys(list).map((k) => list[k]);
}

const lodashStub = {
    forEach: (list, fn) => toArray(list).forEach(fn),
    filter: (list, fn) => toArray(list).filter(fn || Boolean),
    map: (list, fn) => toArray(list).map(fn),
    some: (list, fn) => toArray(list).some(fn || Boolean),
    any: (list, fn) => toArray(list).some(fn || Boolean),
    contains: (list, v) => toArray(list).indexOf(v) !== -1,
    includes: (list, v) => toArray(list).indexOf(v) !== -1,
    find: (list, fn) => toArray(list).find(fn),
    sum: (list, fn) => toArray(list).reduce((a, b) => a + (fn ? fn(b) : b), 0),
    uniq: (list) => Array.from(new Set(toArray(list))),
    size: (list) => toArray(list).length,
    values: (obj) => toArray(obj),
    keys: (obj) => (obj ? Object.keys(obj) : []),
    clone: (v) => (Array.isArray(v) ? v.slice() : Object.assign({}, v)),
};

function noop() {}

function stubModule(overrides) {
    const target = Object.assign({}, overrides || {});
    return new Proxy(target, {
        get(t, prop) {
            if (prop === Symbol.toPrimitive) return () => '';
            if (prop in t) return t[prop];
            return noop;
        },
        has() {
            return true;
        },
    });
}

class RoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }

    getRangeTo(other) {
        const p = other && other.pos ? other.pos : other;
        if (!p || p.roomName !== this.roomName) return Infinity;
        return Math.max(Math.abs(this.x - p.x), Math.abs(this.y - p.y));
    }

    isNearTo(other) {
        return this.getRangeTo(other) <= 1;
    }

    inRangeTo(other, range) {
        return this.getRangeTo(other) <= range;
    }

    isEqualTo(other) {
        const p = other && other.pos ? other.pos : other;
        return !!(p && p.x === this.x && p.y === this.y && p.roomName === this.roomName);
    }

    lookFor() {
        return [];
    }
}

function dirBetween(from, to) {
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    if (dx === 0 && dy < 0) return 1;
    if (dx > 0 && dy < 0) return 2;
    if (dx > 0 && dy === 0) return 3;
    if (dx > 0 && dy > 0) return 4;
    if (dx === 0 && dy > 0) return 5;
    if (dx < 0 && dy > 0) return 6;
    if (dx < 0 && dy === 0) return 7;
    if (dx < 0 && dy < 0) return 8;
    return 0;
}

function serializePath(startPos, steps) {
    let out = '';
    let prev = startPos;
    for (let i = 0; i < steps.length; i++) {
        const step = steps[i];
        if (step.roomName === prev.roomName) {
            const d = dirBetween(prev, step);
            if (d) out += String(d);
        }
        prev = step;
    }
    return out;
}

function loadHarness() {
    const heapMoves = Object.create(null);
    const counts = {
        getMoveWeight: 0,
        findRoute: 0,
        exitHopTarget: 0,
        considerPortalShortcut: 0,
        isSquadCreep: 0,
        pathFinderSearch: 0,
    };

    function Creep() {}

    class CostMatrix {
        set() {}
        get() { return 0; }
        clone() { return new CostMatrix(); }
    }

    const Game = {
        time: 100,
        creeps: {},
        rooms: {},
        cpu: { getUsed: () => 0, limit: 20, bucket: 10000 },
        map: {
            getRoomLinearDistance: (a, b) => (a === b ? 0 : 1),
            getRoomTerrain: () => ({ get: () => 0 }),
            findRoute: () => [],
            describeExits: () => ({}),
        },
    };

    const PathFinder = {
        CostMatrix,
        search(origin, goals) {
            counts.pathFinderSearch++;
            const goal = Array.isArray(goals) ? goals[0] : goals;
            const targetPos = goal && goal.pos ? goal.pos : goal;
            const range = (goal && goal.range != null) ? goal.range : 1;
            const steps = [];
            let cx = origin.x;
            let cy = origin.y;
            while (Math.max(Math.abs(cx - targetPos.x), Math.abs(cy - targetPos.y)) > range && steps.length < 50) {
                if (cx < targetPos.x) cx++;
                else if (cx > targetPos.x) cx--;
                if (cy < targetPos.y) cy++;
                else if (cy > targetPos.y) cy--;
                steps.push(new RoomPosition(cx, cy, origin.roomName));
            }
            return { path: steps, ops: steps.length * 2, cost: steps.length, incomplete: false };
        },
    };

    const normalizePos = (obj) => {
        if (!obj) return null;
        const p = obj.pos ? obj.pos : obj;
        if (typeof p.x !== 'number' || typeof p.y !== 'number' || !p.roomName) return null;
        return new RoomPosition(p.x, p.y, p.roomName);
    };

    const modules = {
        'tools.profiler': {
            registerFN: (fn) => fn,
            registerObject() {},
            registerClass() {},
        },
        pathState: stubModule({
            DEFAULT_MAXOPS: 2000,
            MAZE_MAXOPS: 6000,
            STATE_REPATH: 3,
            notePath() {},
            pathFlagOn: () => false,
        }),
        pathUtils: stubModule({
            normalizePos,
            clearTrailerTowState() {},
            tryPullSwapThrough: () => false,
            isPullSwapBlocker: () => false,
            isImmobileBlocker: () => false,
            isParkedWorkTile: () => false,
            getShibMove: (creep) => heapMoves[creep.name],
            setShibMove: (creep, state) => {
                heapMoves[creep.name] = state;
                return state;
            },
            ensureShibMove: (creep) => {
                if (!heapMoves[creep.name]) heapMoves[creep.name] = {};
                return heapMoves[creep.name];
            },
            clearShibMove: (creep) => {
                delete heapMoves[creep.name];
            },
            roomNeedsMazeOps: () => false,
            getMoveWeight: () => {
                counts.getMoveWeight++;
                return 1;
            },
            inRangeSameRoom: (a, b, range) => !!(
                a && b && a.roomName === b.roomName
                && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (range == null ? 1 : range)
            ),
        }),
        pathTow: stubModule({
            needsTow: () => false,
            requestTow: () => false,
        }),
        pathRoute: stubModule({
            findRoute: () => {
                counts.findRoute++;
                return null;
            },
            findSectorCenterRoute: () => {
                counts.findRoute++;
                return null;
            },
            exitHopTarget: () => {
                counts.exitHopTarget++;
                return null;
            },
            onExitToward: () => false,
            attachStagingAvoid() {},
            attachRemoteDenialAvoid() {},
            filterAvoidedRooms: (rooms) => rooms,
            applySameRoomDetour: (origin, target, result) => result,
            allowSameRoomDetour: () => false,
            sameRoomDetourRooms: () => [],
            sameRoomSearchNeedsDetour: () => false,
            SAME_ROOM_DETOUR_OPS: 2000,
            considerPortalShortcut: () => {
                counts.considerPortalShortcut++;
                return null;
            },
        }),
        pathFormation: stubModule({
            isSquadCreep: () => {
                counts.isSquadCreep++;
                return false;
            },
            wouldEnterDest: () => false,
            posAfterMove: () => null,
            stepInlandOffExit: () => false,
            onExitTile: (pos) => !!(pos && (pos.x === 0 || pos.x === 49 || pos.y === 0 || pos.y === 49)),
        }),
        pathPathCache: stubModule({
            getPath: () => null,
            cachePath() {},
            serializePath,
        }),
        pathTraffic: stubModule({
            findOccupyingCreep: () => null,
            isHomeRoomYieldingSquad: () => false,
            markMoveBlocked() {},
        }),
    };

    const fallbackMod = stubModule({
        roomAllowCallback: (rooms, cb) => cb,
        searchHeuristic: () => 1.2,
        getMatrix: () => new CostMatrix(),
    });

    const mod = { exports: {} };
    const sandbox = {
        module: mod,
        exports: mod.exports,
        require: (name) => (name in modules ? modules[name] : fallbackMod),
        console: { log() {}, error() {}, warn() {} },
        log: { e() {}, d() {}, a() {}, w() {}, i() {} },
        _: lodashStub,
        Game,
        Memory: { creeps: {}, rooms: {} },
        INTEL: {},
        MY_ROOMS: ['W1N1'],
        FRIENDLIES: [],
        FRIENDLIES_SET: new Set(),
        COMBAT_ROLES: [],
        RoomPosition,
        Creep,
        PathFinder,
        pfSearch: (origin, goals, opts) => PathFinder.search(origin, goals, opts),
        OK: 0,
        ERR_BUSY: -4,
        ERR_TIRED: -11,
        ERR_NO_BODYPART: -12,
        TOP: 1,
        TOP_RIGHT: 2,
        RIGHT: 3,
        BOTTOM_RIGHT: 4,
        BOTTOM: 5,
        BOTTOM_LEFT: 6,
        LEFT: 7,
        TOP_LEFT: 8,
        MOVE: 'move',
        WORK: 'work',
        CARRY: 'carry',
        ATTACK: 'attack',
        RANGED_ATTACK: 'ranged_attack',
        HEAL: 'heal',
        CLAIM: 'claim',
        TOUGH: 'tough',
        TERRAIN_MASK_WALL: 1,
        TERRAIN_MASK_SWAMP: 2,
    };
    sandbox.global = sandbox;

    const code = fs.readFileSync(PATH_MOVE_FILE, 'utf8');
    vm.runInNewContext(code, sandbox, { filename: PATH_MOVE_FILE });

    const shibMove = typeof mod.exports === 'function' ? mod.exports : mod.exports.shibMove;
    assert(typeof shibMove === 'function', 'pathMove.js should export shibMove');

    return { shibMove, Game, RoomPosition, heapMoves, counts };
}

function makeCreep(name, x, y, roomName, RoomPosition) {
    const moves = [];
    const idles = [];
    const room = {
        name: roomName,
        controller: { my: true },
        find: () => [],
        lookForAt: () => [],
        getTerrain: () => ({ get: () => 0 }),
    };
    const creep = {
        id: 'id_' + name,
        name,
        my: true,
        spawning: false,
        fatigue: 0,
        pos: new RoomPosition(x, y, roomName),
        room,
        memory: {},
        body: [{ type: 'move', hits: 100 }, { type: 'carry', hits: 100 }],
        getActiveBodyparts: (t) => (t === 'move' || t === 'carry' ? 1 : 0),
        hasActiveBodyparts: (t) => t === 'move' || t === 'carry',
        idleFor: (n) => { idles.push(n); },
        move: (dir) => {
            moves.push(dir);
            return creep.fatigue > 0 ? -11 : 0;
        },
        _moves: moves,
        _idles: idles,
    };
    return creep;
}

function testTwoUnchangedTicksAndTargetChange() {
    const { shibMove, Game, RoomPosition, heapMoves, counts } = loadHarness();
    const creep = makeCreep('hauler1', 11, 10, 'W1N1', RoomPosition);
    Game.creeps[creep.name] = creep;
    Game.rooms.W1N1 = creep.room;

    const target = new RoomPosition(20, 10, 'W1N1');
    heapMoves[creep.name] = {
        path: '333333333',
        target: { x: 20, y: 10, roomName: 'W1N1' },
        targetRoom: 'W1N1',
        pathOptions: { range: 1 },
        pathPos: '10.10.W1N1',
        pathPosTime: 0,
        pathPosTick: 100,
    };

    // Unchanged tick 1: creep stepped from (10,10) to (11,10).
    Game.time = 101;
    const res1 = shibMove(creep, target, { range: 1 });
    assert(res1 === true, 'tick 1 fast path should return true');
    assert(creep._moves.length === 1 && creep._moves[0] === 3, 'tick 1 should move RIGHT (3)');
    assert(counts.getMoveWeight === 0, 'tick 1 fast path must skip getMoveWeight');
    assert(counts.findRoute === 0 && counts.exitHopTarget === 0, 'tick 1 fast path must skip long-distance hop');
    assert(counts.considerPortalShortcut === 0, 'tick 1 fast path must skip portal shortcut');
    assert(counts.isSquadCreep === 0, 'tick 1 fast path must run before planEligible/isSquadCreep');

    // Unchanged tick 2: creep stepped to (12,10).
    Game.time = 102;
    creep.pos = new RoomPosition(12, 10, 'W1N1');
    const res2 = shibMove(creep, target, { range: 1 });
    assert(res2 === true, 'tick 2 fast path should return true');
    assert(creep._moves.length === 2 && creep._moves[1] === 3, 'tick 2 should move RIGHT (3)');
    assert(counts.getMoveWeight === 0, 'tick 2 fast path must skip getMoveWeight');
    assert(counts.findRoute === 0 && counts.exitHopTarget === 0, 'tick 2 fast path must skip long-distance hop');
    assert(counts.considerPortalShortcut === 0, 'tick 2 fast path must skip portal shortcut');
    assert(counts.isSquadCreep === 0, 'tick 2 fast path must run before planEligible/isSquadCreep');

    // Tick 3: target changes to (13,20) -> must fall through and repath.
    Game.time = 103;
    creep.pos = new RoomPosition(13, 10, 'W1N1');
    const newTarget = new RoomPosition(13, 20, 'W1N1');
    const res3 = shibMove(creep, newTarget, { range: 1 });
    assert(res3 === true, 'target-change tick should move along repathed route');
    assert(counts.getMoveWeight === 1, 'target-change tick must run full path including getMoveWeight');
    assert(counts.pathFinderSearch === 1, 'target-change tick must invoke PathFinder.search');
    assert(creep._moves.length === 3 && creep._moves[2] === 5, 'target-change tick should move BOTTOM (5)');
    assert(
        heapMoves[creep.name] && heapMoves[creep.name].target
        && heapMoves[creep.name].target.x === 13 && heapMoves[creep.name].target.y === 20,
        'target-change tick must update heap target coordinates'
    );
}

function testFatiguedCreepDoesNotCorruptFastPath() {
    const { shibMove, Game, RoomPosition, heapMoves, counts } = loadHarness();
    const creep = makeCreep('hauler2', 11, 10, 'W1N1', RoomPosition);
    Game.creeps[creep.name] = creep;
    Game.rooms.W1N1 = creep.room;

    const target = new RoomPosition(20, 10, 'W1N1');
    heapMoves[creep.name] = {
        path: '333333333',
        target: { x: 20, y: 10, roomName: 'W1N1' },
        targetRoom: 'W1N1',
        pathOptions: { range: 1 },
        pathPos: '10.10.W1N1',
        pathPosTime: 0,
        pathPosTick: 200,
    };

    // Two fatigued ticks: must idle and keep pathPosTime at 0 without calling move().
    creep.fatigue = 6;
    Game.time = 201;
    assert(shibMove(creep, target, { range: 1 }) === true, 'fatigued tick 1 should return true');
    assert(creep._moves.length === 0, 'fatigued tick 1 must not call creep.move');
    assert(creep._idles.length === 1 && creep._idles[0] === 1, 'fatigued non-military creep should idleFor(1)');
    assert(heapMoves[creep.name].pathPosTime === 0, 'fatigued tick 1 must not increment pathPosTime');
    assert(counts.getMoveWeight === 0 && counts.isSquadCreep === 0, 'fatigued tick 1 must skip plan/weight');
    assert(counts.pathFinderSearch === 0, 'fatigued tick 1 must not search');

    creep.fatigue = 4;
    Game.time = 202;
    assert(shibMove(creep, target, { range: 1 }) === true, 'fatigued tick 2 should return true');
    assert(creep._moves.length === 0, 'fatigued tick 2 must not call creep.move');
    assert(heapMoves[creep.name].pathPosTime === 0, 'fatigued tick 2 must not increment pathPosTime');

    // Fatigue cleared: resumes fast path cleanly without repathing.
    creep.fatigue = 0;
    Game.time = 203;
    assert(shibMove(creep, target, { range: 1 }) === true, 'recovered tick should move on fast path');
    assert(creep._moves.length === 1 && creep._moves[0] === 3, 'recovered tick should step RIGHT (3)');
    assert(counts.pathFinderSearch === 0, 'recovered tick should not repath');
    assert(counts.getMoveWeight === 0 && counts.isSquadCreep === 0, 'recovered tick should stay on fast path');
}

function testAvoidHostilesOptionChangeFallsThrough() {
    const { shibMove, Game, RoomPosition, heapMoves, counts } = loadHarness();
    const creep = makeCreep('hauler3', 11, 10, 'W1N1', RoomPosition);
    Game.creeps[creep.name] = creep;
    Game.rooms.W1N1 = creep.room;

    const target = new RoomPosition(20, 10, 'W1N1');
    heapMoves[creep.name] = {
        path: '333333333',
        target: { x: 20, y: 10, roomName: 'W1N1' },
        targetRoom: 'W1N1',
        pathOptions: { range: 1 },
        pathPos: '10.10.W1N1',
        pathPosTime: 0,
        pathPosTick: 300,
    };

    Game.time = 301;
    const res = shibMove(creep, target, { range: 1, avoidHostiles: true });
    assert(res === true, 'avoidHostiles tick should return true');
    assert(counts.pathFinderSearch === 1, 'enabling avoidHostiles must fall through and repath');
}

testTwoUnchangedTicksAndTargetChange();
testFatiguedCreepDoesNotCorruptFastPath();
testAvoidHostilesOptionChangeFallsThrough();
console.log('PASS pathmove-fastpath-before-plan-harness');
