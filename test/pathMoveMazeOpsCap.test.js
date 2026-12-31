'use strict';
// Regression: an economy hauler in an INTEL.obstacles room must not run a
// PathFinder search with MAZE_MAXOPS for a one-room exit hop or the main search.
const assert = require('assert');
const Module = require('module');
const path = require('path');

const PATH_DIR = path.join(__dirname, '..', 'default', 'modules', 'pathFinder');
const searchedMaxOps = [];
let hopCalls = 0;

// Full standard Screeps constants (no-op when already preloaded with -r).
require('./screeps-globals.js');

// Any export this test does not care about: destructuring works, calls return undefined.
const anyStub = new Proxy({}, {get: () => () => undefined});

// Explicit overrides win; every other export is a no-op function.
function withDefaults(overrides) {
    return new Proxy(overrides, {
        get: (target, prop) => (prop in target ? target[prop] : () => undefined),
    });
}

const STUBS = {
    // shibPath is wrapped with registerFN, so it must return the function it is given.
    'tools.profiler': {registerFN: (fn) => fn},
    pathState: {
        DEFAULT_MAXOPS: 2000,
        MAZE_MAXOPS: 12000,
        STATE_REPATH: 3,
        notePath() {},
        pathFlagOn() { return false; },
    },
    pathRoute: withDefaults({
        findRoute: (from, to) => (from === to ? [from] : ['W1N1', 'W2N1', 'W3N1']),
        exitHopTarget: (originRoom) => ({
            pos: (hopCalls++, new RoomPosition(49, 25, originRoom)),
            goals: {pos: new RoomPosition(49, 25, originRoom), range: 0},
            exitDir: 3,
        }),
        considerPortalShortcut: () => null,
        filterAvoidedRooms: (rooms) => rooms,
        allowSameRoomDetour: () => false,
        sameRoomSearchNeedsDetour: () => false,
        sameRoomDetourRooms: () => [],
    }),
    pathFormation: {
        isSquadCreep: () => false,
        wouldEnterDest: () => false,
        posAfterMove: () => null,
        stepInlandOffExit: () => false,
        onExitTile: () => false,
    },
    pathTow: {requestTow: () => false, needsTow: () => false},
    pathTraffic: anyStub,
    pathPathCache: withDefaults({
        getPath: () => null,
        cachePath() {},
        serializePath: () => '',
    }),
    pathMatrix: withDefaults({
        getMatrix: () => null,
        roomIsSkName: () => false,
    }),
    pathField: anyStub,
    remoteMining: anyStub,
    dojoDebug: anyStub,
};

const originalLoad = Module._load;
Module._load = function (request, parent, isMain) {
    if (Object.prototype.hasOwnProperty.call(STUBS, request)) return STUBS[request];
    if (request === 'pathUtils' || request === 'pathMove') {
        return originalLoad.call(this, path.join(PATH_DIR, request + '.js'), parent, isMain);
    }
    return originalLoad.apply(this, arguments);
};

class FakeRoomPosition {
    constructor(x, y, roomName) {
        this.x = x;
        this.y = y;
        this.roomName = roomName;
    }
    getRangeTo(other) {
        return Math.max(Math.abs(this.x - other.x), Math.abs(this.y - other.y));
    }
    isNearTo(other) {
        return this.getRangeTo(other) <= 1;
    }
}

global.RoomPosition = FakeRoomPosition;
global.Creep = class Creep {};
global.COMBAT_ROLES = [];
global.FRIENDLIES = [];
global.INTEL = {W1N1: {obstacles: true}};
global.Memory = {creeps: {}, targetRooms: {}, auxiliaryTargets: {}};
global.Game = {
    time: 1000,
    creeps: {},
    powerCreeps: {},
    rooms: {},
    map: {
        getRoomLinearDistance: (a, b) => (a === b ? 0 : 2),
        describeExits: () => ({}),
    },
    getObjectById: () => null,
};
global.PathFinder = {
    search(origin, goals, opts) {
        searchedMaxOps.push(opts.maxOps);
        return {path: [], incomplete: true, ops: 0, cost: 0};
    },
};
// shibPath searches through the pfSearch global; route it to the recording stub.
if (typeof global.pfSearch !== 'function') {
    global.pfSearch = (...args) => global.PathFinder.search(...args);
}

const {shibMove} = require(path.join(PATH_DIR, 'pathMove.js'));

let creepSeq = 0;
function makeHauler(memory = {role: 'hauler'}, roomName = 'W1N1') {
    creepSeq++;
    const creep = {
        name: 'hauler' + creepSeq,
        my: true,
        className: undefined,
        spawning: false,
        fatigue: 0,
        memory,
        room: {name: roomName, controller: undefined, myCreeps: []},
        pos: new FakeRoomPosition(25, 25, roomName),
        store: {getUsedCapacity: () => 0},
        body: [{type: MOVE, hits: 100}],
        hasActiveBodyparts: () => true,
        getActiveBodyparts: () => 1,
        move: () => 0,
    };
    Game.creeps[creep.name] = creep;
    return creep;
}

// Run one shibMove tick for a fresh economy hauler in the obstacles room W1N1
// and return every maxOps handed to PathFinder.search.
function searchMaxOpsFor(dest, memory, roomName, noHop) {
    Game.time += 10;
    searchedMaxOps.length = 0;
    hopCalls = 0;
    const options = {range: 1};
    if (noHop) options.noHop = true;
    shibMove(makeHauler(memory, roomName), dest, options);
    return searchedMaxOps.slice();
}

// pathMove.js loads the real pathUtils; the scope-aware cap helper must be present.
const realPathUtils = require(path.join(PATH_DIR, 'pathUtils.js'));
assert.strictEqual(typeof realPathUtils.mazeOpsCapForSearch, 'function',
    'real pathUtils must export mazeOpsCapForSearch');

function checkHopSearch() {
    // The destination is two rooms away, so the creep searches to the exit tile.
    const ops = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W3N1'));
    assert.ok(hopCalls > 0, 'cross-room move must use the exit hop');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search for the hop');
    for (const maxOps of ops) {
        assert.ok(maxOps <= realPathUtils.ECON_MAZE_MAXOPS,
            `economy hauler hop search used maxOps ${maxOps}, expected <= ${realPathUtils.ECON_MAZE_MAXOPS}`);
    }
    return ops;
}

function checkMainSearch() {
    // A same-room destination in the obstacles room, no exit hop.
    const ops = searchMaxOpsFor(new FakeRoomPosition(40, 40, 'W1N1'));
    assert.strictEqual(hopCalls, 0, 'same-room move must not use the exit hop');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search for the main search');
    for (const maxOps of ops) {
        assert.ok(maxOps <= realPathUtils.ECON_MAZE_MAXOPS,
            `economy hauler main search used maxOps ${maxOps}, expected <= ${realPathUtils.ECON_MAZE_MAXOPS}`);
    }
    return ops;
}

function checkCombatMainSearch() {
    // A military creep in the obstacles room keeps the full maze budget.
    const ops = searchMaxOpsFor(new FakeRoomPosition(40, 40, 'W1N1'), {role: 'attacker', military: true}, 'W1N1');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search for the combat search');
    for (const maxOps of ops) {
        assert.strictEqual(maxOps, STUBS.pathState.MAZE_MAXOPS,
            `combat search used maxOps ${maxOps}, expected full ${STUBS.pathState.MAZE_MAXOPS}`);
    }
    return ops;
}

function checkCombatHopSearch() {
    // A military creep in the obstacles room keeps the full maze budget
    // on its exit hop too (no HOP_MAXOPS / 2500 economy clamp).
    const ops = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W3N1'), {role: 'attacker', military: true}, 'W1N1');
    assert.ok(hopCalls > 0, 'cross-room combat move must use the exit hop');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search for the combat hop');
    for (const maxOps of ops) {
        assert.strictEqual(maxOps, STUBS.pathState.MAZE_MAXOPS,
            `combat hop search used maxOps ${maxOps}, expected full ${STUBS.pathState.MAZE_MAXOPS}`);
    }
    return ops;
}

function checkPlainRoomHopSearch() {
    // Rooms without obstacles: neither mover is capped, so a hop keeps the
    // distance-scaled budget (DEFAULT_MAXOPS * (distance + 2), distance 2 here).
    const expected = STUBS.pathState.DEFAULT_MAXOPS * (2 + 2);
    const combat = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W3N1'), {role: 'attacker', military: true}, 'W4N1');
    assert.ok(hopCalls > 0, 'cross-room combat move in plain rooms must use the exit hop');
    assert.ok(combat.length > 0, 'expected a PathFinder search for the plain-room combat hop');
    for (const maxOps of combat) {
        assert.strictEqual(maxOps, expected,
            `plain-room combat hop used maxOps ${maxOps}, expected distance-scaled ${expected}`);
    }
    const economy = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W3N1'), {role: 'hauler'}, 'W4N1');
    assert.ok(hopCalls > 0, 'cross-room economy move in plain rooms must use the exit hop');
    assert.ok(economy.length > 0, 'expected a PathFinder search for the plain-room economy hop');
    for (const maxOps of economy) {
        assert.strictEqual(maxOps, expected,
            `plain-room economy hop used maxOps ${maxOps}, expected uncapped ${expected}`);
    }
    return {combat, economy};
}

function checkEscalatedEconomyHopSearch() {
    // One bounded escalation, driven the way live runs it: shibMove clears
    // _mazeOpsRetry for a creep with no path state for the destination, so the
    // retry must follow a real first miss on the same creep.
    // Tick 1: the hop search runs at the hop budget, misses, and arms the retry.
    // Tick 2: _mazeOpsRetry raises the economy hop to the full maze budget
    // instead of re-capping it at HOP_MAXOPS.
    Game.time += 10;
    searchedMaxOps.length = 0;
    hopCalls = 0;
    const creep = makeHauler({role: 'hauler'}, 'W1N1');
    const dest = new FakeRoomPosition(25, 25, 'W3N1');

    shibMove(creep, dest, {range: 1});
    assert.ok(hopCalls > 0, 'cross-room economy move must use the exit hop');
    assert.ok(searchedMaxOps.length > 0, 'expected a PathFinder search for the first economy hop');
    for (const maxOps of searchedMaxOps) {
        assert.ok(maxOps <= realPathUtils.ECON_MAZE_MAXOPS,
            `first economy hop used maxOps ${maxOps}, expected <= ${realPathUtils.ECON_MAZE_MAXOPS}`);
    }
    assert.ok(creep.memory._mazeOpsRetry,
        'an incomplete economy hop must arm exactly one _mazeOpsRetry escalation');

    searchedMaxOps.length = 0;
    Game.time += 1;
    shibMove(creep, dest, {range: 1});
    assert.ok(searchedMaxOps.length > 0, 'expected a PathFinder search for the escalated economy hop');
    for (const maxOps of searchedMaxOps) {
        assert.strictEqual(maxOps, STUBS.pathState.MAZE_MAXOPS,
            `escalated economy hop used maxOps ${maxOps}, expected ${STUBS.pathState.MAZE_MAXOPS}`);
    }
    return searchedMaxOps.slice();
}

function checkMultiRoomMainSearchScope() {
    // Multi-room main search (no exit hop). Economy mover touching an obstacles
    // room is capped at ECON_MAZE_MAXOPS; the same mover in plain rooms is not.
    const capped = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W3N1'), undefined, 'W1N1', true);
    assert.strictEqual(hopCalls, 0, 'noHop move must not use the exit hop');
    assert.ok(capped.length > 0, 'expected a main search in the obstacles room');
    for (const maxOps of capped) {
        assert.ok(maxOps <= realPathUtils.ECON_MAZE_MAXOPS,
            `economy multi-room main search used maxOps ${maxOps}, expected <= ${realPathUtils.ECON_MAZE_MAXOPS}`);
    }

    const plain = searchMaxOpsFor(new FakeRoomPosition(25, 25, 'W5N1'), undefined, 'W4N1', true);
    assert.ok(plain.length > 0, 'expected a main search in the plain rooms');
    for (const maxOps of plain) {
        assert.ok(maxOps > realPathUtils.ECON_MAZE_MAXOPS,
            `economy search without obstacle rooms was capped at ${maxOps}`);
    }
    return {capped, plain};
}

function checkNonObstacleEconomySearch() {
    // Same economy mover in a room with no obstacles: the obstacle cap does not apply.
    const ops = searchMaxOpsFor(new FakeRoomPosition(40, 40, 'W4N1'), undefined, 'W4N1');
    assert.ok(ops.length > 0, 'expected at least one PathFinder search in the plain room');
    for (const maxOps of ops) {
        assert.strictEqual(maxOps, STUBS.pathState.DEFAULT_MAXOPS,
            `plain-room economy search used maxOps ${maxOps}, expected ${STUBS.pathState.DEFAULT_MAXOPS}`);
    }
    return ops;
}

const hopOps = checkHopSearch();
const mainOps = checkMainSearch();
const combatOps = checkCombatMainSearch();
const combatHopOps = checkCombatHopSearch();
const plainHopOps = checkPlainRoomHopSearch();
const escalatedHopOps = checkEscalatedEconomyHopSearch();
const plainOps = checkNonObstacleEconomySearch();
const scopeOps = checkMultiRoomMainSearchScope();

console.log('pathMoveMazeOpsCap: ok', {hop: hopOps, main: mainOps, combat: combatOps, combatHop: combatHopOps, plainHop: plainHopOps, escalatedHop: escalatedHopOps, plain: plainOps, scope: scopeOps});
