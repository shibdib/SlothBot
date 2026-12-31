'use strict';
/*
 * In-room economy dump/delivery must not raise a caller maxOps cap to
 * MAZE_MAXOPS. A maze retry still raises. Same-tick dumpers on an already
 * found dest path reuse it.
 * Run: node -r ./test/screeps-resolve.js -r ./test/screeps-globals.js test/shibpath-dump-cap-harness.js
 */
require('./screeps-globals');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const PATH_MOVE_FILE = path.resolve(__dirname, '..', 'default', 'modules', 'pathFinder', 'pathMove.js');

let failed = 0;
function assert(cond, msg) {
    if (!cond) {
        failed++;
        console.error('FAIL ' + msg);
    }
}

assert(Array.isArray(RESOURCES_ALL) && RESOURCES_ALL.length > 50, 'full Screeps constants are preloaded');

function stubModule(overrides) {
    const target = Object.assign({}, overrides || {});
    return new Proxy(target, {
        get(t, prop) {
            if (prop === Symbol.toPrimitive) return () => '';
            if (prop in t) return t[prop];
            return function () {};
        },
        has() { return true; },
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
    isNearTo(other) { return this.getRangeTo(other) <= 1; }
    isEqualTo(other) {
        const p = other && other.pos ? other.pos : other;
        return !!(p && p.x === this.x && p.y === this.y && p.roomName === this.roomName);
    }
}

function load() {
    const mazeRooms = {W1N1: true};
    const searches = [];
    const heapMoves = Object.create(null);
    class CostMatrix {
        set() {}
        get() { return 0; }
        clone() { return new CostMatrix(); }
    }
    const Game = {
        time: 500,
        creeps: {},
        rooms: {},
        cpu: {getUsed: () => 0, limit: 20, tickLimit: 500, bucket: 10000},
        map: {
            getRoomLinearDistance: (a, b) => (a === b ? 0 : 1),
            getRoomTerrain: () => ({get: () => 0}),
            findRoute: () => [],
            describeExits: () => ({}),
        },
    };
    const PathFinder = {
        CostMatrix,
        search(origin, goals, opts) {
            searches.push({origin, goals, maxOps: opts && opts.maxOps});
            const goal = Array.isArray(goals) ? goals[0] : goals;
            const targetPos = goal && goal.pos ? goal.pos : goal;
            const path = [];
            let x = origin.x;
            let y = origin.y;
            while (targetPos && (x !== targetPos.x || y !== targetPos.y) && path.length < 20) {
                if (x < targetPos.x) x++;
                else if (x > targetPos.x) x--;
                if (y < targetPos.y) y++;
                else if (y > targetPos.y) y--;
                path.push(new RoomPosition(x, y, origin.roomName));
            }
            return {path, ops: opts && opts.maxOps || 0, incomplete: false, cost: path.length};
        },
    };
    const modules = {
        'tools.profiler': {registerFN: (fn) => fn, registerObject() {}, registerClass() {}},
        pathState: stubModule({
            DEFAULT_MAXOPS: 1500,
            MAZE_MAXOPS: 12000,
            STATE_REPATH: 2,
            notePath() {},
            pathFlagOn: () => false,
        }),
        pathUtils: stubModule({
            normalizePos: (obj) => {
                if (!obj) return null;
                const p = obj.pos ? obj.pos : obj;
                return new RoomPosition(p.x, p.y, p.roomName);
            },
            getShibMove: (creep) => heapMoves[creep.name],
            setShibMove: (creep, state) => { heapMoves[creep.name] = state; return state; },
            ensureShibMove: (creep) => heapMoves[creep.name] || (heapMoves[creep.name] = {}),
            clearShibMove: (creep) => { delete heapMoves[creep.name]; },
            roomNeedsMazeOps: (roomName) => !!mazeRooms[roomName],
            getMoveWeight: () => 1,
            inRangeSameRoom: (a, b, range) => !!(
                a && b && a.roomName === b.roomName
                && Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) <= (range == null ? 1 : range)
            ),
        }),
        pathTow: stubModule({needsTow: (creep) => !!(creep && creep.memory && creep.memory._tow), requestTow: () => false}),
        pathRoute: stubModule({
            findRoute: () => null,
            exitHopTarget: () => null,
            SAME_ROOM_DETOUR_OPS: 2000,
            allowSameRoomDetour: () => false,
            sameRoomDetourRooms: () => [],
            sameRoomSearchNeedsDetour: () => false,
            applySameRoomDetour: (o, t, result) => result,
            filterAvoidedRooms: (rooms) => rooms,
        }),
        pathFormation: stubModule({
            isSquadCreep: (creep) => !!(creep && creep.memory && creep.memory.squadMembers),
            onExitTile: () => false,
        }),
        pathPathCache: stubModule({
            getPath: () => null,
            cachePath() {},
            serializePath: () => '333',
        }),
        pathTraffic: stubModule({
            findOccupyingCreep: () => null,
            isHomeRoomYieldingSquad: () => false,
        }),
    };
    const fallback = stubModule({
        roomAllowCallback: (rooms, cb) => cb,
        searchHeuristic: () => 1.2,
        getMatrix: () => new CostMatrix(),
        liveMatrixKey: (roomName, creep, options) => {
            const ignore = options && options.ignoreCreeps ? 1 : 0;
            const avoidH = options && options.avoidHostiles ? 1 : 0;
            const off = options && options.offRoad ? 1 : 0;
            const tunnel = options && options.tunnel ? 1 : 0;
            const roads = options && options.ignoreRoads ? 1 : 0;
            const armed = creep && creep.memory && creep.memory.military ? 1 : 0;
            return [roomName, ignore, avoidH, off, tunnel, roads, armed].join('_');
        },
        isSquadCreep: (creep) => !!(creep && creep.memory && creep.memory.squadMembers),
    });
    const mod = {exports: {}};
    const sandbox = {
        module: mod,
        exports: mod.exports,
        require: (name) => (name in modules ? modules[name] : fallback),
        console,
        log: {e() {}, d() {}, a() {}, w() {}, i() {}},
        Game,
        Memory: {creeps: {}, rooms: {}},
        INTEL: {W1N1: {obstacles: 1}},
        MY_ROOMS: ['W1N1'],
        FRIENDLIES: [],
        COMBAT_ROLES: ['longbow', 'attacker'],
        RoomPosition,
        PathFinder,
        pfSearch: (origin, goals, opts) => PathFinder.search(origin, goals, opts),
        OK: 0,
        ERR_TIRED: -11,
        global: null,
    };
    sandbox.global = sandbox;
    vm.runInNewContext(fs.readFileSync(PATH_MOVE_FILE, 'utf8'), sandbox, {filename: PATH_MOVE_FILE});
    return {api: mod.exports, Game, RoomPosition, searches, mazeRooms, sandbox};
}

function makeCreep(name, x, y, roomName, RoomPosition, memory) {
    const room = {name: roomName, controller: {my: true}, find: () => [], lookForAt: () => []};
    return {
        id: 'id_' + name,
        name,
        my: true,
        spawning: false,
        fatigue: 0,
        pos: new RoomPosition(x, y, roomName),
        room,
        memory: memory || {role: 'hauler'},
        body: [{type: 'move', hits: 100}],
        getActiveBodyparts: (t) => (t === 'move' ? 1 : 0),
        hasActiveBodyparts: (t) => t === 'move',
        move: () => 0,
        idleFor() {},
    };
}

const loaded = load();
const api = loaded.api;
const Game = loaded.Game;
const sandbox = loaded.sandbox;
assert(typeof api.shouldRaiseMazeOps === 'function', 'shouldRaiseMazeOps is exported');

const origin = new RoomPosition(10, 10, 'W1N1');
const target = new RoomPosition(20, 20, 'W1N1');
const hauler = makeCreep('h1', 10, 10, 'W1N1', RoomPosition, {role: 'remoteHauler'});
const longbow = makeCreep('lb', 10, 10, 'W1N1', RoomPosition, {role: 'longbow', military: true});

assert(api.shouldRaiseMazeOps(hauler, origin, target, {maxOps: 800, maxRooms: 1, honorMaxOps: true}) === false,
    'in-room dump honorMaxOps is not maze-raised');
assert(api.shouldRaiseMazeOps(hauler, origin, target, {maxOps: 800, maxRooms: 1}) === true,
    'other in-room economy still maze-raises so a cheap miss does not detour');
assert(api.shouldRaiseMazeOps(longbow, origin, target, {maxOps: 800}) === true,
    'military still maze-raises in an obstacle room');
hauler.memory._mazeOpsRetry = Game.time;
assert(api.shouldRaiseMazeOps(hauler, origin, target, {maxOps: 800, maxRooms: 1, honorMaxOps: true}) === true,
    'incomplete maze retry still raises');
delete hauler.memory._mazeOpsRetry;
const hopTarget = new RoomPosition(49, 20, 'W1N1');
assert(api.shouldRaiseMazeOps(hauler, origin, hopTarget, {hopGoals: [{}], maxOps: 800}) === true,
    'hop searches keep the maze raise');
const far = new RoomPosition(25, 25, 'W2N2');
assert(api.shouldRaiseMazeOps(hauler, origin, far, {maxOps: 1500, honorMaxOps: true}) === true,
    'cross-room dump still maze-raises when the room is flagged');

const dest = new RoomPosition(25, 25, 'W1N1');
const destPath = [
    new RoomPosition(11, 10, 'W1N1'),
    new RoomPosition(12, 10, 'W1N1'),
    new RoomPosition(13, 10, 'W1N1'),
];
sandbox.Game.time = 900;
api.rememberDestSearch(hauler, origin, dest, {range: 1}, {path: destPath, incomplete: false});
const onPath = makeCreep('h2', 12, 10, 'W1N1', RoomPosition, {role: 'remoteHauler'});
const reused = api.reuseDestSearch(onPath, onPath.pos, dest, {range: 1});
assert(reused && reused.path && reused.path.length === 1, 'a later dumper on the dest path reuses the suffix');
const offPath = makeCreep('h3', 5, 5, 'W1N1', RoomPosition, {role: 'remoteHauler'});
assert(api.reuseDestSearch(offPath, offPath.pos, dest, {range: 1}) == null,
    'an off-path dumper still searches');
const squad = makeCreep('sq', 12, 10, 'W1N1', RoomPosition, {role: 'longbow', squadMembers: ['a']});
assert(api.reuseDestSearch(squad, squad.pos, dest, {range: 1}) == null,
    'squads do not take the economy dest memo');

const lastTile = makeCreep('hLast', 13, 10, 'W1N1', RoomPosition, {role: 'remoteHauler'});
assert(api.reuseDestSearch(lastTile, lastTile.pos, dest, {range: 1}) == null,
    'empty dest-path suffix searches instead of returning complete');
assert(api.reuseDestSearch(onPath, onPath.pos, dest, {range: 1, _forcedRepath: true}) == null,
    'forced repath does not reuse dest memo');
assert(api.reuseDestSearch(onPath, onPath.pos, dest, {range: 1, useCache: false}) == null,
    'useCache false does not reuse dest memo');
assert(api.reuseDestSearch(onPath, onPath.pos, dest, {range: 0}) == null,
    'range 0 does not share the range 1 dest memo');
assert(api.reuseDestSearch(onPath, onPath.pos, dest, {range: 1, ignoreCreeps: true}) == null,
    'ignoreCreeps paths do not share a dest memo with painted paths');
assert(api.reuseDestSearch(onPath, onPath.pos, dest, {range: 1, avoidHostiles: true}) == null,
    'avoidHostiles paths do not share a dest memo with ordinary dump paths');
onPath.memory._tow = true;
assert(api.reuseDestSearch(onPath, onPath.pos, dest, {range: 1}) == null,
    'tow pairs skip dest memo');
delete onPath.memory._tow;

const haulerSrc = fs.readFileSync(path.resolve(__dirname, '..', 'default', 'roles', 'role.remoteHauler.js'), 'utf8');
assert(haulerSrc.indexOf('maxOps: 800, honorMaxOps: true') !== -1, 'dumpTo still caps in-room transfer searches at 800');
const protoSrc = fs.readFileSync(path.resolve(__dirname, '..', 'default', 'prototypes', 'prototype.creep.js'), 'utf8');
assert(protoSrc.indexOf('this.shibMove(storageItem, {range: 1, maxRooms: 1, maxOps: 800, honorMaxOps: true})') !== -1,
    'haulerDelivery caps in-room dump the same way as dumpTo');

if (failed) {
    console.error('shibpath-dump-cap-harness: ' + failed + ' failed');
    process.exit(1);
}
console.log('shibpath-dump-cap-harness: PASS');
process.exit(0);
